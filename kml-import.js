'use strict';

/**
 * KML Import 오케스트레이터 (리팩토링)
 * - 각 모듈(kml-parser, map-renderer, manual-marker, manual-route)을 연결
 * - focusSite: 현장 포커스 (Firestore 데이터 로딩 → 렌더링)
 * - handleMapLongPress: 롱프레스 시 마커 생성 / 사진 촬영 플로우
 * - bind: 이벤트 리스너 총괄 바인딩
 */
(function (MWMAP) {
  var S; // MWMAP._state 참조

  // =============================================
  // 현장 실시간 구독 상태 관리 (방안 A: onSnapshot)
  // =============================================
  var _activeSiteId = null;
  var _siteDataCache = { kml: null, routes: null, photos: [] };
  var _siteUnsubscribers = [];
  var _renderDebounceTimer = null;
  var _markerRenderDebounceTimer = null;
  var _siteInitLoaded = { kml: false, routes: false, photos: false };
  var _sitePrimaryRendered = false;
  var _kmlWriteQueue = Promise.resolve();
  var _longPressReqId = 0;
  var _googleGeocoder = null;

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCoordsFallback(latVal, lngVal) {
    if (typeof latVal === 'number' && typeof lngVal === 'number' && isFinite(latVal) && isFinite(lngVal)) {
      return '좌표: ' + latVal.toFixed(6) + ', ' + lngVal.toFixed(6);
    }
    return '주소를 찾을 수 없습니다.';
  }

  function formatGoogleAddress(results) {
    if (!Array.isArray(results) || !results.length) return '';
    var chosen = null;
    for (var i = 0; i < results.length; i++) {
      var item = results[i];
      if (!item || !item.formatted_address) continue;
      var types = Array.isArray(item.types) ? item.types : [];
      if (types.indexOf('plus_code') === -1) {
        chosen = item.formatted_address;
        break;
      }
    }
    if (!chosen) {
      for (var j = 0; j < results.length; j++) {
        if (results[j] && results[j].formatted_address) {
          chosen = results[j].formatted_address;
          break;
        }
      }
    }
    if (!chosen) return '';
    var trimmed = String(chosen).replace(/^대한민국\s+/, '').trim();
    return trimmed || String(chosen).trim();
  }

  function enqueueKmlWrite(fn) {
    var next = _kmlWriteQueue.then(fn);
    _kmlWriteQueue = next.catch(function () {});
    return next;
  }

  function getState() {
    if (!S) S = MWMAP._state;
    return S;
  }

  function getSitesForSelection() {
    var list = document.getElementById('project-sites-list');
    if (!list) return [];
    var items = list.querySelectorAll('.site-item');
    var sites = [];
    items.forEach(function (el) {
      var id = el.getAttribute('data-site-id') || '';
      if (!id) return;
      sites.push({ id: id, title: el.textContent || '' });
    });
    return sites;
  }

  function closeSiteSelectModal() {
    var overlay = document.getElementById('kml-site-overlay');
    var crsRow = document.getElementById('kml-crs-row');
    if (overlay) overlay.classList.remove('show');
    if (crsRow) crsRow.classList.add('hide');
    if (MWMAP.manualRoute && typeof MWMAP.manualRoute.clearTempManualRoute === 'function') {
      MWMAP.manualRoute.clearTempManualRoute();
    }
    if (MWMAP.kmlParser && typeof MWMAP.kmlParser.clearKmlPreview === 'function') {
      MWMAP.kmlParser.clearKmlPreview();
    }
  }

  // =============================================
  // 롱프레스 핸들러
  // =============================================
  function handleMapLongPress(latLng) {
    var s = getState();
    var map = MWMAP.map;
    if (!map) return;
    if (s.isManualRouteMode || s.isMeasureMode) return;

    if (s.currentInfoWindow) {
      s.currentInfoWindow.close();
      s.currentInfoWindow = null;
    }
    if (s.longPressTempMarker && s.longPressTempMarker.setMap) {
      s.longPressTempMarker.setMap(null);
      s.longPressTempMarker = null;
    }
    if (s.mapClickCloseListener && typeof google !== 'undefined' && google.maps && google.maps.event) {
      google.maps.event.removeListener(s.mapClickCloseListener);
      s.mapClickCloseListener = null;
    }

    s.longPressTempMarker = new google.maps.Marker({
      position: latLng,
      map: map,
      zIndex: 1000,
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        scale: 5,
        fillColor: '#3b82f6',
        fillOpacity: 1,
        strokeColor: '#ffffff',
        strokeWeight: 2
      }
    });

    var reqId = ++_longPressReqId;
    var activeMarker = s.longPressTempMarker;
    var latVal = typeof latLng.lat === 'function' ? latLng.lat() : latLng.lat;
    var lngVal = typeof latLng.lng === 'function' ? latLng.lng() : latLng.lng;
    var currentAddrText = '주소 조회 중...';
    var activeAddrElId = '';

    function updateAddressText(newText) {
      if (reqId !== _longPressReqId || s.isManualRouteMode || s.isMeasureMode || s.longPressTempMarker !== activeMarker) {
        return;
      }
      currentAddrText = newText || formatCoordsFallback(latVal, lngVal);
      if (activeAddrElId) {
        var addrEl = document.getElementById(activeAddrElId);
        if (addrEl) {
          addrEl.textContent = currentAddrText;
        }
      }
    }

    function openInfo(addressText) {
      if (reqId !== _longPressReqId || s.isManualRouteMode || s.isMeasureMode || s.longPressTempMarker !== activeMarker) {
        return;
      }
      var lat = latVal;
      var lng = lngVal;
      var idSuffix = String(Date.now());
      activeAddrElId = 'longpress-addr-' + idSuffix;
      currentAddrText = addressText || formatCoordsFallback(latVal, lngVal);
      var isIOS = (MWMAP.localFs && typeof MWMAP.localFs.isIOS === 'function')
        ? MWMAP.localFs.isIOS()
        : (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
           (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
      var photoButtonsHtml = isIOS
        ? '<button id="longpress-photo-unified-' + idSuffix + '" ' +
          'style="width:100%;padding:8px 10px;border:none;border-radius:8px;background:#0284c7;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">사진 촬영 / 가져오기</button>' +
          '<input type="file" id="longpress-gallery-input-' + idSuffix + '" accept="image/*" style="display:none;" />'
        : '<button id="longpress-take-photo-' + idSuffix + '" ' +
          'style="width:100%;padding:8px 10px;border:none;border-radius:8px;background:#0284c7;color:#fff;font-size:13px;font-weight:600;cursor:pointer;margin-bottom:6px;">사진 촬영</button>' +
          '<button id="longpress-pick-photo-' + idSuffix + '" ' +
          'style="width:100%;padding:8px 10px;border:1px solid #334155;border-radius:8px;background:#1e293b;color:#f1f5f9;font-size:13px;font-weight:600;cursor:pointer;box-sizing:border-box;">사진 가져오기</button>' +
          '<input type="file" id="longpress-file-input-' + idSuffix + '" accept="image/*" capture="environment" style="display:none;" />' +
          '<input type="file" id="longpress-gallery-input-' + idSuffix + '" accept="image/*" style="display:none;" />';
      var html =
        '<div style="padding:12px;max-width:260px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f1f5f9;">' +
        '<div id="' + activeAddrElId + '" style="font-size:13px;color:#cbd5e1;margin-bottom:10px;line-height:1.4;">' + escapeHtml(currentAddrText) + '</div>' +
        '<button id="longpress-create-marker-' + idSuffix + '" ' +
        'style="width:100%;padding:8px 10px;border:none;border-radius:8px;background:#ef4444;color:#fff;font-size:13px;font-weight:600;cursor:pointer;margin-bottom:6px;">마커 생성</button>' +
        photoButtonsHtml +
        '</div>';

      if (s.currentInfoWindow) {
        s.currentInfoWindow.close();
      }
      s.currentInfoWindow = new google.maps.InfoWindow({
        content: html,
        position: latLng,
        maxWidth: 280,
        disableAutoPan: true
      });
      s.currentInfoWindow.open(map, s.longPressTempMarker);

      if (s.mapClickCloseListener && google && google.maps && google.maps.event) {
        google.maps.event.removeListener(s.mapClickCloseListener);
        s.mapClickCloseListener = null;
      }
      s.mapClickCloseListener = google.maps.event.addListener(map, 'click', function () {
        if (MWMAP._skipMapClickCloseOnce) {
          MWMAP._skipMapClickCloseOnce = false;
          return;
        }
        if (s.currentInfoWindow) {
          s.currentInfoWindow.close();
          s.currentInfoWindow = null;
        }
        if (s.longPressTempMarker) {
          s.longPressTempMarker.setMap(null);
          s.longPressTempMarker = null;
        }
        if (s.mapClickCloseListener && google && google.maps && google.maps.event) {
          google.maps.event.removeListener(s.mapClickCloseListener);
          s.mapClickCloseListener = null;
        }
      });

      if (google && google.maps && google.maps.event) {
        google.maps.event.addListenerOnce(s.currentInfoWindow, 'closeclick', function () {
          s.currentInfoWindow = null;
          if (s.longPressTempMarker) {
            s.longPressTempMarker.setMap(null);
            s.longPressTempMarker = null;
          }
          if (s.mapClickCloseListener) {
            google.maps.event.removeListener(s.mapClickCloseListener);
            s.mapClickCloseListener = null;
          }
        });
        google.maps.event.addListenerOnce(s.currentInfoWindow, 'domready', function () {
          var addrEl = document.getElementById(activeAddrElId);
          if (addrEl) {
            addrEl.textContent = currentAddrText;
          }
          var btn = document.getElementById('longpress-create-marker-' + idSuffix);
          var photoBtn = document.getElementById('longpress-take-photo-' + idSuffix);
          var pickPhotoBtn = document.getElementById('longpress-pick-photo-' + idSuffix);
          var unifiedPhotoBtn = document.getElementById('longpress-photo-unified-' + idSuffix);
          var fileInput = document.getElementById('longpress-file-input-' + idSuffix);
          var galleryInput = document.getElementById('longpress-gallery-input-' + idSuffix);

          if (btn) {
            btn.addEventListener('click', function () {
              if (s.currentInfoWindow) {
                s.currentInfoWindow.close();
                s.currentInfoWindow = null;
              }
              if (s.longPressTempMarker) {
                s.longPressTempMarker.setMap(null);
                s.longPressTempMarker = null;
              }
              if (s.mapClickCloseListener && google && google.maps && google.maps.event) {
                google.maps.event.removeListener(s.mapClickCloseListener);
                s.mapClickCloseListener = null;
              }
              var markers = [{
                lat: lat,
                lng: lng,
                title: '',
                description: '',
                createdAt: new Date().toISOString()
              }];
              if (s.selectedSiteId) {
                MWMAP.manualMarker.saveManualMarkersForSite(s.selectedSiteId, markers);
              } else {
                MWMAP.manualMarker.openSiteSelectModalForManualMarkers(markers);
              }
            });
          }

          function triggerPhotoInput(targetInput) {
            if (!targetInput) return;
            var isInternalMode = (MWMAP.localFs && MWMAP.localFs.getStorageMode() === 'internal');
            if (isInternalMode) {
              if (!s.selectedSiteId) {
                alert('사진을 저장할 현장을 먼저 선택해 주세요.\n(프로젝트 패널에서 현장을 선택하거나 추가해 주세요)');
                return;
              }
              if (typeof MWMAP.localFs.ensureDirectoryReady === 'function') {
                MWMAP.localFs.ensureDirectoryReady().then(function (ready) {
                  if (ready) {
                    targetInput.value = '';
                    targetInput.click();
                  }
                });
                return;
              }
            }
            targetInput.value = '';
            targetInput.click();
          }

          function handlePhotoFileChange(e) {
            var file = e.target.files[0];
            if (!file) return;

            var objectUrl = URL.createObjectURL(file);
            var img = new Image();

            function processLoadedImage() {
              try {
                var canvas = document.createElement('canvas');
                var ctx = canvas.getContext('2d');
                
                // 최대 크기 1000px로 조정 (스마트폰/PC 확인에 최적화)
                var MAX_SIZE = 1000;
                var width = img.width;
                var height = img.height;
                
                if (width > height) {
                  if (width > MAX_SIZE) {
                    height *= MAX_SIZE / width;
                    width = MAX_SIZE;
                  }
                } else {
                  if (height > MAX_SIZE) {
                    width *= MAX_SIZE / height;
                    height = MAX_SIZE;
                  }
                }
                
                canvas.width = width;
                canvas.height = height;
                ctx.drawImage(img, 0, 0, width, height);

                // 내부메모리 저장 모드 여부 확인
                var isInternalMode = (MWMAP.localFs && MWMAP.localFs.getStorageMode() === 'internal');

                function cleanupLongPressUi() {
                  if (s.currentInfoWindow) {
                    s.currentInfoWindow.close();
                    s.currentInfoWindow = null;
                  }
                  if (s.longPressTempMarker) {
                    s.longPressTempMarker.setMap(null);
                    s.longPressTempMarker = null;
                  }
                  if (s.mapClickCloseListener && google && google.maps && google.maps.event) {
                    google.maps.event.removeListener(s.mapClickCloseListener);
                    s.mapClickCloseListener = null;
                  }
                }

                if (isInternalMode) {
                  var activeSiteId = s.selectedSiteId;
                  if (!activeSiteId) {
                    alert('사진을 저장할 현장을 먼저 선택해 주세요.\n(프로젝트 패널에서 현장을 선택하거나 추가해 주세요)');
                    return;
                  }
                  cleanupLongPressUi();
                  var siteName = (MWMAP.sites && typeof MWMAP.sites.getSiteTitle === 'function')
                    ? MWMAP.sites.getSiteTitle(activeSiteId)
                    : activeSiteId;

                  if (typeof canvas.toBlob === 'function') {
                    canvas.toBlob(function (blob) {
                      if (!blob) {
                        alert('사진 변환에 실패했습니다.');
                        return;
                      }
                      MWMAP.localFs.savePhotoToInternalStorage(activeSiteId, siteName, {
                        lat: lat,
                        lng: lng,
                        blob: blob,
                        memo: ''
                      }).then(function () {
                        if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                          MWMAP.sites.showSyncSuccessBadge();
                        }
                        if (MWMAP.manualMarker && typeof MWMAP.manualMarker.renderLocalMarkers === 'function') {
                          MWMAP.manualMarker.renderLocalMarkers(activeSiteId);
                        }
                      }).catch(function (err) {
                        console.error('[kml-import] 내부메모리 사진 저장 실패:', err);
                        alert('내부메모리 사진 저장 실패: ' + (err.message || err));
                      });
                    }, 'image/jpeg', 0.7);
                    return;
                  }

                  var fallbackBase64 = canvas.toDataURL('image/jpeg', 0.7);
                  MWMAP.localFs.savePhotoToInternalStorage(activeSiteId, siteName, {
                    lat: lat,
                    lng: lng,
                    base64Data: fallbackBase64,
                    memo: ''
                  }).then(function () {
                    if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                      MWMAP.sites.showSyncSuccessBadge();
                    }
                    if (MWMAP.manualMarker && typeof MWMAP.manualMarker.renderLocalMarkers === 'function') {
                      MWMAP.manualMarker.renderLocalMarkers(activeSiteId);
                    }
                  }).catch(function (err) {
                    console.error('[kml-import] 내부메모리 사진 저장 실패:', err);
                    alert('내부메모리 사진 저장 실패: ' + (err.message || err));
                  });
                } else {
                  // 품질 0.7 (70%) 적용 (용량 초과 방지 및 선명한 화질 유지)
                  var base64Data = canvas.toDataURL('image/jpeg', 0.7);
                  // 1MB Firestore 안전 크기 확인 (파이어베이스 모드일 때만 적용)
                  if (base64Data.length > 850000) {
                    alert('사진 용량이 너무 큽니다. Firestore 한도 방지를 위해 더 작은 사진을 선택해 주세요.');
                    return;
                  }
                  cleanupLongPressUi();
                  var markers = [{
                    lat: lat,
                    lng: lng,
                    title: '사진 메모',
                    description: '',
                    isPhoto: true,
                    base64Data: base64Data,
                    createdAt: new Date().toISOString()
                  }];
                  if (s.selectedSiteId) {
                    MWMAP.manualMarker.saveManualMarkersForSite(s.selectedSiteId, markers);
                  } else {
                    MWMAP.manualMarker.openSiteSelectModalForManualMarkers(markers);
                  }
                }
              } finally {
                URL.revokeObjectURL(objectUrl);
              }
            }

            img.onload = function () {
              if (typeof img.decode === 'function') {
                img.decode().then(processLoadedImage).catch(processLoadedImage);
              } else {
                processLoadedImage();
              }
            };
            img.onerror = function () {
              URL.revokeObjectURL(objectUrl);
              alert('사진을 불러올 수 없습니다. 지원되는 이미지 파일(JPG, PNG 등)을 선택해 주세요.');
            };
            img.src = objectUrl;
          }

          if (photoBtn && fileInput) {
            photoBtn.addEventListener('click', function () {
              triggerPhotoInput(fileInput);
            });
          }

          if (pickPhotoBtn && galleryInput) {
            pickPhotoBtn.addEventListener('click', function () {
              triggerPhotoInput(galleryInput);
            });
          }

          if (unifiedPhotoBtn && galleryInput) {
            unifiedPhotoBtn.addEventListener('click', function () {
              triggerPhotoInput(galleryInput);
            });
          }

          if (fileInput) {
            fileInput.addEventListener('change', handlePhotoFileChange);
          }

          if (galleryInput) {
            galleryInput.addEventListener('change', handlePhotoFileChange);
          }
        });
      }
    }

    openInfo('주소 조회 중...');

    var hasValidCoords = typeof latVal === 'number' && typeof lngVal === 'number' && isFinite(latVal) && isFinite(lngVal);

    if (hasValidCoords && typeof google !== 'undefined' && google.maps && typeof google.maps.Geocoder === 'function') {
      _googleGeocoder = _googleGeocoder || new google.maps.Geocoder();
      var settled = false;
      var geoTimer = setTimeout(function () {
        if (settled) return;
        settled = true;
        console.warn('[Google Geocoder] 주소 조회 시간 초과');
        updateAddressText(formatCoordsFallback(latVal, lngVal));
      }, 8000);

      try {
        _googleGeocoder.geocode(
          { location: { lat: latVal, lng: lngVal }, language: 'ko' },
          function (results, status) {
            if (settled) return;
            settled = true;
            clearTimeout(geoTimer);
            if (status === 'OK' && Array.isArray(results) && results.length > 0) {
              var formatted = formatGoogleAddress(results);
              updateAddressText(formatted || formatCoordsFallback(latVal, lngVal));
            } else {
              console.warn('[Google Geocoder] 좌표→주소 조회 실패:', status);
              updateAddressText(formatCoordsFallback(latVal, lngVal));
            }
          }
        );
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(geoTimer);
          console.warn('[Google Geocoder] 호출 예외:', err);
          updateAddressText(formatCoordsFallback(latVal, lngVal));
        }
      }
    } else {
      updateAddressText(formatCoordsFallback(latVal, lngVal));
    }
  }

  // =============================================
  // 실시간 구독 헬퍼 함수들
  // =============================================

  /** 현장 레벨 onSnapshot 리스너를 모두 해제 */
  function unsubscribeSiteListeners() {
    if (_renderDebounceTimer) {
      clearTimeout(_renderDebounceTimer);
      _renderDebounceTimer = null;
    }
    if (_markerRenderDebounceTimer) {
      clearTimeout(_markerRenderDebounceTimer);
      _markerRenderDebounceTimer = null;
    }
    _siteUnsubscribers.forEach(function (unsub) {
      if (typeof unsub === 'function') { try { unsub(); } catch (e) {} }
    });
    _siteUnsubscribers = [];
  }

  /** 캐시된 3가지 데이터를 renderFromFirestoreData 형식으로 조합 */
  function buildMergedData() {
    var s = getState();
    var siteId = _activeSiteId;
    var mergedData = {
      customSchedules: s.sitesMeta,
      kmlBySite: {},
      manualMarkersBySite: {},
      manualRoutesBySite: {}
    };
    if (_siteDataCache.kml) {
      mergedData.kmlBySite[siteId] = _siteDataCache.kml;
    }
    if (_siteDataCache.routes) {
      mergedData.manualRoutesBySite[siteId] = {
        routes: _siteDataCache.routes.routes || []
      };
    }
    if (_siteDataCache.photos.length) {
      mergedData.manualMarkersBySite[siteId] = {
        markers: _siteDataCache.photos
      };
    }
    return mergedData;
  }

  /** 합쳐진 데이터에서 경계를 계산해 지도에 맞춤 (초기 로딩 시 1회만 호출) */
  function fitBoundsFromData(mergedData, siteId) {
    var map = MWMAP.map;
    if (!map || !google || !google.maps) return;
    var bounds = new google.maps.LatLngBounds();
    var hasAny = false;

    var kmlPayload = mergedData.kmlBySite && mergedData.kmlBySite[siteId];
    if (kmlPayload && kmlPayload.shapes) {
      var shapes = kmlPayload.shapes;
      (shapes.points || []).forEach(function (pt) {
        if (typeof pt.lat === 'number' && typeof pt.lng === 'number') {
          bounds.extend(new google.maps.LatLng(pt.lat, pt.lng)); hasAny = true;
        }
      });
      (shapes.lines || []).forEach(function (ln) {
        (ln.path || []).forEach(function (p) {
          if (typeof p.lat === 'number' && typeof p.lng === 'number') {
            bounds.extend(new google.maps.LatLng(p.lat, p.lng)); hasAny = true;
          }
        });
      });
      (shapes.polygons || []).forEach(function (pg) {
        (pg.path || []).forEach(function (p) {
          if (typeof p.lat === 'number' && typeof p.lng === 'number') {
            bounds.extend(new google.maps.LatLng(p.lat, p.lng)); hasAny = true;
          }
        });
      });
    }
    _siteDataCache.photos.forEach(function (mm) {
      if (typeof mm.lat === 'number' && typeof mm.lng === 'number') {
        bounds.extend(new google.maps.LatLng(mm.lat, mm.lng)); hasAny = true;
      }
    });
    var routesList = mergedData.manualRoutesBySite && mergedData.manualRoutesBySite[siteId];
    if (routesList && Array.isArray(routesList.routes)) {
      routesList.routes.forEach(function (rt) {
        (rt.path || []).forEach(function (p) {
          if (typeof p.lat === 'number' && typeof p.lng === 'number') {
            bounds.extend(new google.maps.LatLng(p.lat, p.lng)); hasAny = true;
          }
        });
      });
    }
    if (hasAny) map.fitBounds(bounds);
  }

  /** Firebase 일일 할당량 초과 시 사용자에게 안내 */
  function showQuotaExceededAlert() {
    var badge = document.getElementById('sync-badge');
    if (!badge) return;
    badge.textContent = 'Firebase 일일 사용 한도 초과 — 자정 이후 자동 복구됩니다';
    badge.classList.remove('hide', 'success', 'error');
    badge.classList.add('error');
  }

  /** 팀원 변경 이벤트를 80ms 디바운스로 묶어 불필요한 재렌더링 방지 */
  function scheduleReRender() {
    if (_renderDebounceTimer) clearTimeout(_renderDebounceTimer);
    _renderDebounceTimer = setTimeout(function () {
      _renderDebounceTimer = null;
      if (!_activeSiteId) return;
      var s = getState();
      var mergedData = buildMergedData();
      s.latestData = mergedData;
      MWMAP.mapRenderer.renderFromFirestoreData(mergedData);
    }, 80);
  }

  /** 사진/마커 변경 시 KML 도면과 경로는 유지하고 마커만 초고속 부분 갱신 */
  function scheduleMarkersOnlyReRender() {
    if (_markerRenderDebounceTimer) clearTimeout(_markerRenderDebounceTimer);
    _markerRenderDebounceTimer = setTimeout(function () {
      _markerRenderDebounceTimer = null;
      if (!_activeSiteId) return;
      var s = getState();
      var mergedData = buildMergedData();
      s.latestData = mergedData;
      if (MWMAP.manualMarker && typeof MWMAP.manualMarker.refreshManualMarkersOnly === 'function') {
        MWMAP.manualMarker.refreshManualMarkersOnly(mergedData, _activeSiteId);
      } else {
        MWMAP.mapRenderer.renderFromFirestoreData(mergedData);
      }
    }, 50);
  }

  // =============================================
  // 현장 활성화 해제
  // =============================================
  function clearActiveSite() {
    unsubscribeSiteListeners();          // 실시간 리스너 해제
    _activeSiteId = null;
    _siteDataCache = { kml: null, routes: null, photos: [] };

    var s = getState();
    MWMAP.mapRenderer.clearRenderedFromFirestore();
    s.selectedSiteId = null;
    s.latestData = null;
    // 초록색 요약 마커 다시 모두 보이기
    s.renderedSiteSummaryMarkers.forEach(function (m) {
      if (m && m.setMap) m.setMap(MWMAP.map);
    });

    var versionLabel = document.getElementById('version-label');
    if (versionLabel) versionLabel.textContent = '';
  }

  // =============================================
  // focusSite: 현장 포커스 (실시간 구독 방식 — 방안 A)
  // =============================================
  function focusSite(siteId, options) {
    var s = getState();
    if (!siteId) return;
    var keepZoom = options && options.keepZoom;
    var map = MWMAP && MWMAP.map;
    if (!map) return;
    var fs = window.firestore;
    if (!fs || !window.db) return;

    // 이전 현장의 실시간 리스너 해제 및 상태 초기화
    unsubscribeSiteListeners();
    _activeSiteId = siteId;
    _siteDataCache = { kml: null, routes: null, photos: [] };
    _siteInitLoaded = { kml: false, routes: false, photos: false };
    _sitePrimaryRendered = false;

    s.selectedSiteId = siteId;

    // 초록색 요약 마커 상태 업데이트
    var siteTitle = '';
    s.renderedSiteSummaryMarkers.forEach(function (m) {
      if (m && m.__siteId === siteId) {
        m.setMap(null);
        siteTitle = m.title ? m.title.replace(' (현장)', '') : '';
      } else if (m && m.setMap) {
        m.setMap(map);
      }
    });

    var versionLabel = document.getElementById('version-label');
    if (versionLabel) versionLabel.textContent = siteTitle;

    // 기존 세부 렌더링 제거
    MWMAP.mapRenderer.clearRenderedFromFirestore();

    var kmlRef = fs.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'data', 'kml_doc');
    var routesRef = fs.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'data', 'routes_doc');
    var photosColRef = fs.collection(window.db, 'users', 'currentUser', 'schedules', siteId, 'photos');

    /** KML·경로가 도착하는 즉시 도면을 먼저 렌더링하고, 사진은 도착 즉시 마커만 덧그려 체감 로딩 극대화 */
    function checkAllInitialLoaded() {
      if (!_sitePrimaryRendered && _siteInitLoaded.kml && _siteInitLoaded.routes) {
        _sitePrimaryRendered = true;
        var mergedData = buildMergedData();
        s.latestData = mergedData;
        MWMAP.mapRenderer.renderFromFirestoreData(mergedData);
        if (!keepZoom) {
          fitBoundsFromData(mergedData, siteId);
        }
        return;
      }
      if (_sitePrimaryRendered && _siteInitLoaded.photos) {
        var updatedData = buildMergedData();
        s.latestData = updatedData;
        if (MWMAP.manualMarker && typeof MWMAP.manualMarker.refreshManualMarkersOnly === 'function') {
          MWMAP.manualMarker.refreshManualMarkersOnly(updatedData, siteId);
        } else {
          MWMAP.mapRenderer.renderFromFirestoreData(updatedData);
        }
        var hasKmlOrRoutes = (_siteDataCache.kml && _siteDataCache.kml.shapes) ||
          (_siteDataCache.routes && Array.isArray(_siteDataCache.routes.routes) && _siteDataCache.routes.routes.length > 0);
        if (!keepZoom && !hasKmlOrRoutes && _siteDataCache.photos.length > 0) {
          fitBoundsFromData(updatedData, siteId);
        }
      }
    }

    /** 구독 오류 공통 처리 (할당량 초과 시 안내) */
    function handleSnapshotError(err) {
      if (err && err.code === 'resource-exhausted') {
        showQuotaExceededAlert();
      } else {
        console.warn('현장 데이터 실시간 구독 실패:', err);
      }
    }

    // KML 도면 실시간 구독 (단일 문서 및 대용량 분할 청크 자동 병합 지원)
    var unsubKml = fs.onSnapshot(kmlRef,
      function (snap) {
        var rawKml = (snap && snap.exists && snap.exists()) ? snap.data() : null;
        if (rawKml && rawKml.isChunked && typeof rawKml.chunkCount === 'number' && rawKml.chunkCount > 0) {
          var chunkPromises = [];
          for (var cIdx = 0; cIdx < rawKml.chunkCount; cIdx++) {
            var cRef = fs.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'data', 'kml_chunk_' + cIdx);
            chunkPromises.push(fs.getDoc(cRef));
          }
          Promise.all(chunkPromises).then(function (chunkSnaps) {
            if (_activeSiteId !== siteId) return;
            var mergedShapes = { points: [], lines: [], polygons: [] };
            chunkSnaps.forEach(function (cSnap) {
              if (cSnap && cSnap.exists && cSnap.exists()) {
                var cd = cSnap.data() || {};
                var cs = cd.shapes || {};
                if (Array.isArray(cs.points)) mergedShapes.points = mergedShapes.points.concat(cs.points);
                if (Array.isArray(cs.lines)) mergedShapes.lines = mergedShapes.lines.concat(cs.lines);
                if (Array.isArray(cs.polygons)) mergedShapes.polygons = mergedShapes.polygons.concat(cs.polygons);
              }
            });
            rawKml.shapes = mergedShapes;
            _siteDataCache.kml = rawKml;
            if (!_siteInitLoaded.kml) {
              _siteInitLoaded.kml = true;
              checkAllInitialLoaded();
            } else {
              scheduleReRender();
            }
          }).catch(handleSnapshotError);
        } else {
          _siteDataCache.kml = rawKml;
          if (!_siteInitLoaded.kml) {
            _siteInitLoaded.kml = true;
            checkAllInitialLoaded();
          } else {
            scheduleReRender(); // 팀원 변경 사항 → 80ms 후 자동 갱신
          }
        }
      },
      handleSnapshotError
    );

    // 수동 경로 실시간 구독
    var unsubRoutes = fs.onSnapshot(routesRef,
      function (snap) {
        _siteDataCache.routes = (snap && snap.exists && snap.exists()) ? snap.data() : null;
        if (!_siteInitLoaded.routes) {
          _siteInitLoaded.routes = true;
          checkAllInitialLoaded();
        } else {
          scheduleReRender();
        }
      },
      handleSnapshotError
    );

    // 사진 / 수동 마커 실시간 구독
    var unsubPhotos = fs.onSnapshot(photosColRef,
      function (snap) {
        var photoMarkers = [];
        if (snap && snap.forEach) {
          snap.forEach(function (docSnap) {
            var d = docSnap.data();
            if (d) {
              d.__photoDocId = docSnap.id;
              photoMarkers.push(d);
            }
          });
        }
        _siteDataCache.photos = photoMarkers;
        // 현재 열려있는 사진 모달의 사진이 다른 기기에서 삭제되었거나 메모가 변경된 경우 실시간 반영
        if (s.activePhotoSiteId === siteId && s.activePhotoDocId && (!s.activePhotoData || !s.activePhotoData.isLocalFs)) {
          var updatedActivePhoto = photoMarkers.find(function (pm) { return pm.__photoDocId === s.activePhotoDocId; });
          if (!updatedActivePhoto) {
            if (MWMAP.mapRenderer && typeof MWMAP.mapRenderer.closePhotoModal === 'function') {
              MWMAP.mapRenderer.closePhotoModal();
            }
          } else {
            s.activePhotoData = updatedActivePhoto;
            var memoEl = document.getElementById('photo-modal-memo');
            if (memoEl && document.activeElement !== memoEl) {
              memoEl.value = updatedActivePhoto.description || '';
            }
          }
        }
        if (!_siteInitLoaded.photos) {
          _siteInitLoaded.photos = true;
          checkAllInitialLoaded();
        } else {
          scheduleMarkersOnlyReRender();
        }
      },
      handleSnapshotError
    );

    // 세 리스너를 배열에 등록 — clearActiveSite / 현장 전환 시 일괄 해제
    _siteUnsubscribers = [unsubKml, unsubRoutes, unsubPhotos];
  }

  // =============================================
  // KML 저장 (단일 문서 및 700KB 초과 대용량 자동 분할 저장 지원)
  // =============================================
  var KML_SINGLE_DOC_LIMIT_BYTES = 700000; // 약 700KB 이하는 단일 문서로 저장
  var KML_CHUNK_MAX_BYTES = 580000;        // 분할 시 조각당 최대 약 580KB

  function getUtf8ByteSize(obj) {
    var str = typeof obj === 'string' ? obj : JSON.stringify(obj);
    if (window.TextEncoder) {
      return new TextEncoder().encode(str).length;
    }
    return str.length * 2;
  }

  function splitShapesIntoChunks(shapes) {
    var chunks = [];
    var currentChunk = { points: [], lines: [], polygons: [] };
    var currentBytes = 100;

    function pushItem(type, item) {
      var itemBytes = getUtf8ByteSize(item) + 4;
      if (
        currentBytes + itemBytes > KML_CHUNK_MAX_BYTES &&
        (currentChunk.points.length + currentChunk.lines.length + currentChunk.polygons.length > 0)
      ) {
        chunks.push(currentChunk);
        currentChunk = { points: [], lines: [], polygons: [] };
        currentBytes = 100;
      }
      currentChunk[type].push(item);
      currentBytes += itemBytes;
    }

    ((shapes && shapes.points) || []).forEach(function (pt) { pushItem('points', pt); });
    ((shapes && shapes.lines) || []).forEach(function (ln) { pushItem('lines', ln); });
    ((shapes && shapes.polygons) || []).forEach(function (pg) { pushItem('polygons', pg); });

    if ( currentChunk.points.length + currentChunk.lines.length + currentChunk.polygons.length > 0 || !chunks.length) {
      chunks.push(currentChunk);
    }
    return chunks;
  }

  /** 도면 덮어쓰기 시 더 이상 쓰이지 않는 이전 KML 조각 문서(kml_chunk_*) 자동 삭제 */
  function cleanupOldKmlChunks(siteId, keepChunkCount) {
    var firestore = window.firestore;
    if (!firestore || !window.db || !siteId) return Promise.resolve();
    var dataColRef = firestore.collection(window.db, 'users', 'currentUser', 'schedules', siteId, 'data');
    return firestore.getDocs(dataColRef).then(function (snap) {
      var dels = [];
      if (snap && snap.forEach) {
        snap.forEach(function (docSnap) {
          var docId = docSnap.id || '';
          if (docId.indexOf('kml_chunk_') === 0) {
            var idx = parseInt(docId.replace('kml_chunk_', ''), 10);
            if (isNaN(idx) || idx >= keepChunkCount) {
              dels.push(firestore.deleteDoc(docSnap.ref));
            }
          }
        });
      }
      return dels.length ? Promise.all(dels) : Promise.resolve();
    }).catch(function (err) {
      console.warn('[kml-import] 이전 KML 조각 문서 정리 실패 (무시 가능):', err);
    });
  }

  function writeKmlPayloadWithChunks(siteId, payload) {
    return enqueueKmlWrite(function () {
      return _writeKmlPayloadWithChunksImpl(siteId, payload);
    });
  }

  function _writeKmlPayloadWithChunksImpl(siteId, payload) {
    var firestore = window.firestore;
    var kmlDocRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'data', 'kml_doc');
    var shapes = payload.shapes || { points: [], lines: [], polygons: [] };

    var resolvedCrs = payload.crs || (_siteDataCache.kml && _siteDataCache.kml.crs) || '';
    var cleanDoc = {
      fileName: payload.fileName || 'drawing.kml',
      crs: resolvedCrs,
      uploadedAt: payload.uploadedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      featureCount: (shapes.points ? shapes.points.length : 0) +
                    (shapes.lines ? shapes.lines.length : 0) +
                    (shapes.polygons ? shapes.polygons.length : 0),
      pointCount: shapes.points ? shapes.points.length : 0,
      lineCount: shapes.lines ? shapes.lines.length : 0,
      polygonCount: shapes.polygons ? shapes.polygons.length : 0,
      isChunked: false,
      chunkCount: 0,
      shapes: shapes
    };

    var totalBytes = getUtf8ByteSize(cleanDoc);
    if (totalBytes <= KML_SINGLE_DOC_LIMIT_BYTES) {
      return firestore.setDoc(kmlDocRef, cleanDoc).then(function () {
        return cleanupOldKmlChunks(siteId, 0);
      });
    }

    // 700KB 초과 시: 청크 문서들을 먼저 저장한 뒤 kml_doc 헤더 문서를 업데이트하고 남는 옛 청크 삭제
    var chunks = splitShapesIntoChunks(shapes);
    var chunkWrites = chunks.map(function (chunkShapes, idx) {
      var chunkRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'data', 'kml_chunk_' + idx);
      return firestore.setDoc(chunkRef, {
        chunkIndex: idx,
        shapes: chunkShapes,
        updatedAt: cleanDoc.updatedAt
      });
    });

    return Promise.all(chunkWrites).then(function () {
      var headerDoc = {
        fileName: cleanDoc.fileName,
        crs: cleanDoc.crs,
        uploadedAt: cleanDoc.uploadedAt,
        updatedAt: cleanDoc.updatedAt,
        featureCount: cleanDoc.featureCount,
        pointCount: cleanDoc.pointCount,
        lineCount: cleanDoc.lineCount,
        polygonCount: cleanDoc.polygonCount,
        isChunked: true,
        chunkCount: chunks.length,
        shapes: { points: [], lines: [], polygons: [] }
      };
      return firestore.setDoc(kmlDocRef, headerDoc);
    }).then(function () {
      return cleanupOldKmlChunks(siteId, chunks.length);
    });
  }

  function updateKmlPoint(siteId, pointIndex, newTitle, isDelete) {
    if (!siteId || !window.firestore || !window.db) return Promise.reject(new Error('Firebase 미연결'));
    var kmlData = _siteDataCache.kml;
    if (!kmlData || !kmlData.shapes || !Array.isArray(kmlData.shapes.points)) {
      return Promise.reject(new Error('KML 포인트 데이터를 찾을 수 없습니다.'));
    }
    if (pointIndex < 0 || pointIndex >= kmlData.shapes.points.length) {
      return Promise.reject(new Error('유효하지 않은 포인트 인덱스입니다.'));
    }
    if (isDelete) {
      kmlData.shapes.points.splice(pointIndex, 1);
    } else {
      kmlData.shapes.points[pointIndex].title = newTitle;
    }
    return writeKmlPayloadWithChunks(siteId, kmlData);
  }

  function updateKmlLineStyle(siteId, lineIndex, color, lineStyle) {
    if (!siteId || !window.firestore || !window.db) return Promise.reject(new Error('Firebase 미연결'));
    var kmlData = _siteDataCache.kml;
    if (!kmlData || !kmlData.shapes || !Array.isArray(kmlData.shapes.lines)) {
      return Promise.reject(new Error('KML 선 데이터를 찾을 수 없습니다.'));
    }
    if (lineIndex < 0 || lineIndex >= kmlData.shapes.lines.length) {
      return Promise.reject(new Error('유효하지 않은 선 인덱스입니다.'));
    }
    var targetLine = kmlData.shapes.lines[lineIndex];
    if (!targetLine.originalColor) {
      targetLine.originalColor = targetLine.color || '#3b82f6';
    }
    if (color) targetLine.color = color;
    if (lineStyle) targetLine.lineStyle = lineStyle;
    return writeKmlPayloadWithChunks(siteId, kmlData);
  }

  /**
   * KML 텍스트 및 도면 좌표(경도)로부터 한국 평면직각좌표계(EPSG:5185~5188) 자동 추천
   */
  function detectCrsFromKml(kmlText, payload) {
    if (typeof kmlText === 'string' && kmlText.length) {
      var epsgMatch = kmlText.match(/EPSG\s*:\s*(518[5-8])/i);
      if (epsgMatch) {
        return 'EPSG:' + epsgMatch[1];
      }
    }
    var sumLng = 0;
    var cnt = 0;
    if (payload) {
      var sh = payload.shapes || {};
      (sh.points || []).forEach(function (pt) {
        if (pt && typeof pt.lng === 'number') { sumLng += pt.lng; cnt++; }
      });
      (sh.lines || []).forEach(function (ln) {
        ((ln && ln.path) || []).forEach(function (p) {
          if (p && typeof p.lng === 'number') { sumLng += p.lng; cnt++; }
        });
      });
      (sh.polygons || []).forEach(function (pg) {
        ((pg && pg.path) || []).forEach(function (p) {
          if (p && typeof p.lng === 'number') { sumLng += p.lng; cnt++; }
        });
      });
      (payload.manualMarkersFromKml || []).forEach(function (mm) {
        if (mm && typeof mm.lng === 'number') { sumLng += mm.lng; cnt++; }
      });
      (payload.manualRoutesFromKml || []).forEach(function (rt) {
        ((rt && rt.path) || []).forEach(function (p) {
          if (p && typeof p.lng === 'number') { sumLng += p.lng; cnt++; }
        });
      });
    }
    if (cnt > 0) {
      var avgLng = sumLng / cnt;
      if (avgLng < 126.0) return 'EPSG:5185';
      if (avgLng < 128.0) return 'EPSG:5186';
      if (avgLng < 130.0) return 'EPSG:5187';
      return 'EPSG:5188';
    }
    return 'EPSG:5186';
  }

  function openSiteSelectModal(payload) {
    var overlay = document.getElementById('kml-site-overlay');
    var listEl = document.getElementById('kml-site-list');
    var crsRow = document.getElementById('kml-crs-row');
    var crsSelect = document.getElementById('kml-crs-select');
    var titleEl = document.getElementById('kml-site-dialog-title');
    if (!overlay || !listEl) return;

    var sites = getSitesForSelection();
    if (!sites.length) {
      alert('먼저 현장을 추가한 뒤 KML을 저장해 주세요.');
      return;
    }

    if (titleEl) titleEl.textContent = 'KML 저장 위치 선택';
    if (crsRow) crsRow.classList.remove('hide');
    if (crsSelect) {
      crsSelect.value = (payload && payload.crs) ? payload.crs : 'EPSG:5186';
    }

    listEl.innerHTML = '';
    sites.forEach(function (site) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kml-site-item-btn';
      btn.textContent = site.title || '(이름 없음)';
      btn.addEventListener('click', function () {
        if (payload && crsSelect && crsSelect.value) {
          payload.crs = crsSelect.value;
        }
        saveKmlForSite(site.id, payload);
      });
      listEl.appendChild(btn);
    });

    overlay.classList.add('show');
  }

  function saveKmlForSite(siteId, payload) {
    var s = getState();
    if (!siteId || !payload) return;
    if (!window.firestore || !window.db) {
      alert('Firebase 연결이 되지 않았습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
      return;
    }
    var firestore = window.firestore;
    var siteRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', siteId);

    writeKmlPayloadWithChunks(siteId, payload).then(function () {
      var avgLat = 0, avgLng = 0, count = 0;
      if (payload.shapes) {
        var shapes = payload.shapes;
        (shapes.points || []).forEach(function (pt) {
          if (typeof pt.lat === 'number' && typeof pt.lng === 'number') {
            avgLat += pt.lat; avgLng += pt.lng; count++;
          }
        });
        (shapes.lines || []).forEach(function (ln) {
          (ln.path || []).forEach(function (p) {
            if (typeof p.lat === 'number' && typeof p.lng === 'number') {
              avgLat += p.lat; avgLng += p.lng; count++;
            }
          });
        });
        (shapes.polygons || []).forEach(function (pg) {
          (pg.path || []).forEach(function (p) {
            if (typeof p.lat === 'number' && typeof p.lng === 'number') {
              avgLat += p.lat; avgLng += p.lng; count++;
            }
          });
        });
      }
      var siteUpdates = {
        lastUpdated: firestore.serverTimestamp()
      };
      if (payload.crs) {
        siteUpdates.crs = payload.crs;
      }
      if (count > 0) {
        siteUpdates.centerLat = avgLat / count;
        siteUpdates.centerLng = avgLng / count;
      }
      if (count > 0 || payload.crs) {
        return firestore.updateDoc(siteRef, siteUpdates);
      }
      return Promise.resolve();
    }).then(function () {
      if (payload.manualMarkersFromKml && payload.manualMarkersFromKml.length) {
        MWMAP.manualMarker.saveManualMarkersForSite(siteId, payload.manualMarkersFromKml, { skipFocus: true });
      }
      if (payload.manualRoutesFromKml && payload.manualRoutesFromKml.length) {
        MWMAP.manualRoute.saveManualRouteForSite(siteId, payload.manualRoutesFromKml, { skipFocus: true });
      }
      closeSiteSelectModal();
      if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
        MWMAP.sites.showSyncSuccessBadge();
      }
      if (MWMAP.map && MWMAP.map.data) {
        MWMAP.map.data.forEach(function (feature) {
          MWMAP.map.data.remove(feature);
        });
      }
      if (MWMAP.uiMapType && typeof MWMAP.uiMapType.closePanel === 'function') {
        MWMAP.uiMapType.closePanel();
      }
      s.selectedSiteId = siteId;
      focusSite(siteId);
    }).catch(function (err) {
      console.error('KML 저장 실패:', err);
      alert('KML 데이터를 저장하는 데 실패했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
    });
  }

  function handleKmlFile(file) {
    if (!file || !file.name) return;
    if (!MWMAP.kmlParser.ensureDeps()) return;

    MWMAP.kmlParser.loadKmlTextFromFile(file).then(function (kmlText) {
      var geoJson = MWMAP.kmlParser.parseKmlToGeoJson(kmlText);
      MWMAP.kmlParser.displayKmlOnMap(geoJson);
      var parsed = MWMAP.kmlParser.buildShapesFromGeoJson(geoJson);
      var shapes = parsed.shapes || { points: [], lines: [], polygons: [] };
      var manualMarkers = parsed.manualMarkers || [];
      var manualRoutes = parsed.manualRoutes || [];
      var total = shapes.points.length + shapes.lines.length + shapes.polygons.length;
      var totalAll = total + manualMarkers.length + manualRoutes.length;
      if (!totalAll) {
        alert('표시할 수 있는 객체가 없습니다.');
        return;
      }
      var payload = {
        fileName: file.name,
        uploadedAt: new Date().toISOString(),
        featureCount: total,
        pointCount: shapes.points.length,
        lineCount: shapes.lines.length,
        polygonCount: shapes.polygons.length,
        shapes: shapes,
        manualMarkersFromKml: manualMarkers,
        manualRoutesFromKml: manualRoutes
      };
      payload.crs = detectCrsFromKml(kmlText, payload);

      try {
        var previewObj = { shapes: shapes, manualMarkers: manualMarkers, manualRoutes: manualRoutes };
        var byteSize = getUtf8ByteSize(previewObj);
        var kb = byteSize / 1024;
        var chunkNotice = byteSize > KML_SINGLE_DOC_LIMIT_BYTES
          ? '(대용량 도면 자동 분할 업로드 적용됨)'
          : '(단일 문서 초고속 업로드)';
        var msg =
          '이 KML에서 추출된 도면 데이터의 크기: ' +
          kb.toFixed(1) + ' KB\n' +
          chunkNotice + '\n\n' +
          '계속해서 업로드를 진행합니다.';
        alert(msg);
      } catch (e) {
        console.warn('요약 데이터 크기 계산 실패(무시 가능):', e);
      }

      openSiteSelectModal(payload);
    }).catch(function (err) {
      console.error('KML/KMZ 처리 실패:', err);
      alert('KML/KMZ 파일을 처리하는 데 실패했습니다: ' + (err.message || err));
    });
  }

  // =============================================
  // bind: 이벤트 리스너 총괄
  // =============================================
  function bind() {
    var importBtn = document.getElementById('kml-import-btn');
    if (!importBtn) return;

    var fileInput = document.getElementById('kml-file-input');
    if (!fileInput) {
      fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.id = 'kml-file-input';
      fileInput.accept = '.kml,.kmz';
      fileInput.style.display = 'none';
      document.body.appendChild(fileInput);
    }

    importBtn.addEventListener('click', function () {
      MWMAP.kmlParser.openFilePicker(fileInput);
    });

    fileInput.addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (f) handleKmlFile(f);
    });

    // 경로추가 버튼 바인딩 (manual-route 모듈)
    if (MWMAP.manualRoute && typeof MWMAP.manualRoute.bindRouteButton === 'function') {
      MWMAP.manualRoute.bindRouteButton();
    }

    // 현장 선택 모달 닫기
    var siteOverlay = document.getElementById('kml-site-overlay');
    var siteDialog = document.getElementById('kml-site-dialog');
    if (siteOverlay) {
      siteOverlay.addEventListener('click', function (e) {
        if (e.target === siteOverlay) {
          closeSiteSelectModal();
        }
      });
    }
    if (siteDialog) {
      siteDialog.addEventListener('click', function (e) {
        e.stopPropagation();
      });
    }

    // 지도 롱프레스 이벤트 수신
    window.addEventListener('mwmappMapLongPress', function (e) {
      if (!e || !e.detail || !e.detail.latLng) return;
      handleMapLongPress(e.detail.latLng);
    });

    // 사진 모달 닫기 바인딩
    var photoOverlay = document.getElementById('photo-modal-overlay');
    var photoCloseBtn = document.getElementById('photo-modal-close');
    if (photoOverlay) {
      photoOverlay.addEventListener('click', function (e) {
        if (e.target === photoOverlay) MWMAP.mapRenderer.closePhotoModal();
      });
    }
    if (photoCloseBtn) {
      photoCloseBtn.addEventListener('click', MWMAP.mapRenderer.closePhotoModal);
    }

    // 사진 모달 메모 저장 바인딩
    var photoSaveBtn = document.getElementById('photo-modal-save-btn');
    if (photoSaveBtn) {
      photoSaveBtn.addEventListener('click', function () {
        var s = getState();
        var memoEl = document.getElementById('photo-modal-memo');
        var newMemo = memoEl ? memoEl.value.trim() : '';

        // 로컬 내부메모리 사진인 경우
        if (s.activePhotoData && s.activePhotoData.isLocalFs) {
          if (MWMAP.localFs && typeof MWMAP.localFs.updatePhotoMemo === 'function') {
            MWMAP.localFs.updatePhotoMemo(s.activePhotoSiteId, s.activePhotoData.id, newMemo).then(function () {
              if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                MWMAP.sites.showSyncSuccessBadge();
              }
              if (s.activePhotoData) s.activePhotoData.description = newMemo;
              MWMAP.mapRenderer.closePhotoModal();
            }).catch(function (err) {
              console.error('로컬 사진 메모 저장 실패:', err);
              alert('메모 저장에 실패했습니다.');
            });
          }
          return;
        }

        if (!s.activePhotoSiteId || !s.activePhotoDocId) {
          alert('수정할 사진 정보가 올바르지 않습니다.');
          return;
        }
        if (!window.firestore || !window.db) return;
        var firestore = window.firestore;
        var ref = firestore.doc(window.db, 'users', 'currentUser', 'schedules', s.activePhotoSiteId, 'photos', s.activePhotoDocId);
        
        firestore.updateDoc(ref, {
          description: newMemo
        }).then(function () {
          if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
            MWMAP.sites.showSyncSuccessBadge();
          }
          if (s.activePhotoData) s.activePhotoData.description = newMemo;
          // onSnapshot이 자동으로 음당을 갱신하므로 focusSite 불필요
          MWMAP.mapRenderer.closePhotoModal();
        }).catch(function (err) {
          console.error('사진 메모 저장 실패:', err);
          alert('메모 저장에 실패했습니다.');
        });
      });
    }

    // 사진 모달 삭제 바인딩
    var photoDeleteBtn = document.getElementById('photo-modal-delete-btn');
    if (photoDeleteBtn) {
      photoDeleteBtn.addEventListener('click', function () {
        var s = getState();

        // 로컬 내부메모리 사진인 경우
        if (s.activePhotoData && s.activePhotoData.isLocalFs) {
          if (!confirm('이 사진을 내부메모리에서 삭제하시겠습니까?')) return;
          if (MWMAP.localFs && typeof MWMAP.localFs.deletePhoto === 'function') {
            MWMAP.localFs.deletePhoto(s.activePhotoSiteId, s.activePhotoData.id).then(function () {
              if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                MWMAP.sites.showSyncSuccessBadge();
              }
              MWMAP.mapRenderer.closePhotoModal();
              if (s.selectedSiteId && MWMAP.manualMarker && typeof MWMAP.manualMarker.refreshManualMarkersOnly === 'function') {
                MWMAP.manualMarker.refreshManualMarkersOnly(s.latestData, s.selectedSiteId);
              }
            }).catch(function (err) {
              console.error('로컬 사진 삭제 실패:', err);
              alert('사진 삭제에 실패했습니다.');
            });
          }
          return;
        }

        if (!s.activePhotoSiteId || !s.activePhotoDocId) {
          alert('삭제할 사진 정보가 올바르지 않습니다.');
          return;
        }
        if (!window.firestore || !window.db) return;
        var firestore = window.firestore;
        var ref = firestore.doc(window.db, 'users', 'currentUser', 'schedules', s.activePhotoSiteId, 'photos', s.activePhotoDocId);

        firestore.deleteDoc(ref).then(function () {
          if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
            MWMAP.sites.showSyncSuccessBadge();
          }
          // 모달 닫기 — onSnapshot이 지도에서 자동으로 마커 제거
          MWMAP.mapRenderer.closePhotoModal();
        }).catch(function (err) {
          console.error('사진 삭제 실패:', err);
          alert('사진 삭제에 실패했습니다.');
        });
      });
    }
  }

  MWMAP.kmlImport = {
    bind: bind,
    renderFromFirestoreData: function (data) {
      return MWMAP.mapRenderer.renderFromFirestoreData(data);
    },
    renderSiteSummaryMarkers: function (sites) {
      return MWMAP.mapRenderer.renderSiteSummaryMarkers(sites);
    },
    focusSite: focusSite,
    clearActiveSite: clearActiveSite,
    updateKmlPoint: updateKmlPoint,
    updateKmlLineStyle: updateKmlLineStyle,
    getSelectedSiteId: function () { return getState().selectedSiteId; },
    getActiveSiteCrs: function () {
      if (_siteDataCache && _siteDataCache.kml && _siteDataCache.kml.crs) {
        return _siteDataCache.kml.crs;
      }
      var sid = getState().selectedSiteId;
      if (sid && MWMAP.sites && typeof MWMAP.sites.getSiteCrs === 'function') {
        return MWMAP.sites.getSiteCrs(sid);
      }
      return '';
    }
  };
})(window.MWMAP);
