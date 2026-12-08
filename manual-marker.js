'use strict';

/**
 * 수동 마커/사진 관리 모듈
 * - renderManualMarkers: 선택된 현장의 수동 마커 렌더링
 * - saveManualMarkersForSite: Firestore에 마커/사진 저장
 * - openSiteSelectModalForManualMarkers: 현장 선택 후 저장
 */
(function (MWMAP) {

  function getState() { return MWMAP._state; }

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
    if (overlay) overlay.classList.remove('show');
  }

  var CLUSTER_DISABLE_ZOOM = 18;
  var CLUSTER_GRID_PX = 52;

  var _markerIconCache = {};
  var _clusterIconCache = {};
  var _localItems = [];
  var _cloudItems = [];
  var _activeSiteId = null;
  var _activeManualMarkersBySite = null;
  var _clusterIdleListener = null;
  var _clusterRenderGen = 0;

  function getCachedDotIcon(kind) {
    if (_markerIconCache[kind]) return _markerIconCache[kind];
    var cfg = kind === 'localPhoto'
      ? { r: 5.0, fill: '#10b981', stroke: 1.5 }
      : (kind === 'cloudPhoto'
        ? { r: 4.8, fill: '#3b82f6', stroke: 1.2 }
        : { r: 4.8, fill: '#ef4444', stroke: 1.2 });

    var size = Math.ceil((cfg.r + cfg.stroke) * 2 + 2);
    try {
      var canvas = document.createElement('canvas');
      var dpr = 2;
      canvas.width = size * dpr;
      canvas.height = size * dpr;
      var ctx = canvas.getContext('2d');
      if (ctx && window.google && google.maps) {
        ctx.scale(dpr, dpr);
        var c = size / 2;
        ctx.beginPath();
        ctx.arc(c, c, cfg.r, 0, Math.PI * 2);
        ctx.fillStyle = cfg.fill;
        ctx.fill();
        ctx.lineWidth = cfg.stroke;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        var icon = {
          url: canvas.toDataURL('image/png'),
          scaledSize: new google.maps.Size(size, size),
          anchor: new google.maps.Point(c, c)
        };
        _markerIconCache[kind] = icon;
        return icon;
      }
    } catch (e) {}

    return {
      path: google.maps.SymbolPath.CIRCLE,
      scale: cfg.r,
      fillColor: cfg.fill,
      fillOpacity: 1,
      strokeColor: '#ffffff',
      strokeWeight: cfg.stroke
    };
  }

  function getCachedClusterIcon(count) {
    var label = count >= 1000 ? '999+' : String(count);
    if (_clusterIconCache[label]) return _clusterIconCache[label];

    var bgColor = count >= 50 ? '#0f172a' : (count >= 15 ? '#0369a1' : '#0284c7');
    var radius = count >= 50 ? 17 : (count >= 15 ? 15 : 13);
    var size = (radius + 3) * 2;

    try {
      var canvas = document.createElement('canvas');
      var dpr = 2;
      canvas.width = size * dpr;
      canvas.height = size * dpr;
      var ctx = canvas.getContext('2d');
      if (ctx && window.google && google.maps) {
        ctx.scale(dpr, dpr);
        var c = size / 2;

        // 반투명 외곽 링
        ctx.beginPath();
        ctx.arc(c, c, radius + 2, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(2, 132, 199, 0.28)';
        ctx.fill();

        // 메인 원
        ctx.beginPath();
        ctx.arc(c, c, radius, 0, Math.PI * 2);
        ctx.fillStyle = bgColor;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#f8fafc';
        ctx.stroke();

        // 숫자 텍스트
        ctx.fillStyle = '#ffffff';
        ctx.font = '700 ' + (count >= 100 ? 10 : 11) + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, c, c + 0.5);

        var icon = {
          url: canvas.toDataURL('image/png'),
          scaledSize: new google.maps.Size(size, size),
          anchor: new google.maps.Point(c, c)
        };
        _clusterIconCache[label] = icon;
        return icon;
      }
    } catch (e) {}

    return {
      path: google.maps.SymbolPath.CIRCLE,
      scale: 12,
      fillColor: bgColor,
      fillOpacity: 0.95,
      strokeColor: '#ffffff',
      strokeWeight: 2
    };
  }

  function clearRenderedMarkersOnly() {
    var s = getState();
    if (s && Array.isArray(s.renderedManualMarkers)) {
      s.renderedManualMarkers.forEach(function (m) {
        if (m && m.setMap) m.setMap(null);
      });
      s.renderedManualMarkers = [];
    }
  }

  function removeClusterIdleListener() {
    if (_clusterIdleListener && window.google && google.maps && google.maps.event) {
      google.maps.event.removeListener(_clusterIdleListener);
    }
    _clusterIdleListener = null;
  }

  function clearLocalMarkerCache() {
    _clusterRenderGen++;
    removeClusterIdleListener();
    clearRenderedMarkersOnly();
    _localItems = [];
    _cloudItems = [];
    _activeSiteId = null;
    _activeManualMarkersBySite = null;
  }

  function handleSingleItemClick(item, event) {
    var s = getState();
    var mPos = { lat: item.lat, lng: item.lng };
    if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
        MWMAP.manualRoute.handleOverlayClickDuringMode(event, mPos)) return;
    if (s.isManualRouteMode || s.isMeasureMode) return;
    if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
      window.MWMAP._skipOverlayClickOnce = false;
      return;
    }

    if (item.kind === 'localPhoto') {
      if (MWMAP.mapRenderer && typeof MWMAP.mapRenderer.openPhotoModal === 'function') {
        MWMAP.mapRenderer.openPhotoModal(item.raw);
      }
      return;
    }

    var meta = item.meta;
    if (!meta || !_activeManualMarkersBySite || !_activeManualMarkersBySite[meta.siteId]) return;
    var currentPayload = _activeManualMarkersBySite[meta.siteId];
    if (!currentPayload || !Array.isArray(currentPayload.markers)) return;
    if (meta.index < 0 || meta.index >= currentPayload.markers.length) return;
    var cur = currentPayload.markers[meta.index] || {};

    // 사진인 경우 전체화면 모달 호출
    if (cur.isPhoto) {
      if (MWMAP.mapRenderer && typeof MWMAP.mapRenderer.openPhotoModal === 'function') {
        MWMAP.mapRenderer.openPhotoModal(cur);
      }
      return;
    }

    var idSuffix = String(meta.siteId) + '_' + String(meta.index);
    var titleText = cur.title || '';
    var safeTitle = (MWMAP.mapRenderer && typeof MWMAP.mapRenderer.escapeHtml === 'function')
      ? MWMAP.mapRenderer.escapeHtml(titleText || '')
      : (titleText || '').replace(/"/g, '&quot;');
    var html =
      '<div style="padding:12px;max-width:260px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f1f5f9;">' +
      '<div style="margin-bottom:8px;">' +
      '<label style="display:block;font-size:12px;color:#94a3b8;margin-bottom:4px;">새 제목</label>' +
      '<input id="manual-marker-title-' + idSuffix + '" type="text" ' +
      'style="width:100%;box-sizing:border-box;padding:7px 9px;font-size:13px;background:#1e293b;color:#f1f5f9;border:1px solid #334155;border-radius:8px;" ' +
      'value="' + safeTitle + '">' +
      '</div>' +
      '<div style="display:flex;gap:6px;">' +
      '<button id="manual-marker-save-' + idSuffix + '" ' +
      'style="flex:1;padding:8px 10px;border:none;border-radius:8px;background:#0284c7;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">저장</button>' +
      '<button id="manual-marker-delete-' + idSuffix + '" ' +
      'style="flex:1;padding:8px 10px;border:none;border-radius:8px;background:#ef4444;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">삭제</button>' +
      '</div>' +
      '</div>';

    MWMAP.mapRenderer.openInfoWindowAt(mPos, html, function () {
      var saveBtn = document.getElementById('manual-marker-save-' + idSuffix);
      var deleteBtn = document.getElementById('manual-marker-delete-' + idSuffix);
      var titleInput = document.getElementById('manual-marker-title-' + idSuffix);

      if (saveBtn) {
        saveBtn.addEventListener('click', function () {
          var newTitle = titleInput ? titleInput.value.trim() : '';
          if (!window.firestore || !window.db) {
            alert('Firebase 연결이 되지 않았습니다. 잠시 후 다시 시도해 주세요.');
            return;
          }
          var firestore = window.firestore;
          var photoDocId = cur.__photoDocId;
          if (!photoDocId) {
            alert('이 마커는 개별 문서 ID가 없어 편집할 수 없습니다.');
            return;
          }
          var ref = firestore.doc(window.db, 'users', 'currentUser', 'schedules', meta.siteId, 'photos', photoDocId);
          firestore.updateDoc(ref, {
            title: newTitle
          }).then(function () {
            if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
              MWMAP.sites.showSyncSuccessBadge();
            }
            if (s.currentInfoWindow) {
              s.currentInfoWindow.close();
              s.currentInfoWindow = null;
            }
          }).catch(function (err) {
            console.error('수동 마커 정보 저장 실패:', err);
            alert('마커 정보를 저장하는 데 실패했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
          });
        });
      }

      if (deleteBtn) {
        deleteBtn.addEventListener('click', function () {
          if (!window.firestore || !window.db) {
            alert('Firebase 연결이 되지 않았습니다. 잠시 후 다시 시도해 주세요.');
            return;
          }
          var firestore = window.firestore;
          var photoDocId = cur.__photoDocId;
          if (!photoDocId) {
            alert('이 마커는 개별 문서 ID가 없어 삭제할 수 없습니다.');
            return;
          }
          var ref = firestore.doc(window.db, 'users', 'currentUser', 'schedules', meta.siteId, 'photos', photoDocId);
          firestore.deleteDoc(ref).then(function () {
            if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
              MWMAP.sites.showSyncSuccessBadge();
            }
            if (s.currentInfoWindow) {
              s.currentInfoWindow.close();
              s.currentInfoWindow = null;
            }
          }).catch(function (err) {
            console.error('수동 마커 삭제 실패:', err);
            alert('마커를 삭제하는 데 실패했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
          });
        });
      }
    });
  }

  function createSingleMarker(map, item) {
    var mPos = { lat: item.lat, lng: item.lng };
    var m = new google.maps.Marker({
      map: map,
      position: mPos,
      optimized: true,
      icon: getCachedDotIcon(item.kind),
      title: item.title || ''
    });
    if (item.meta) m.__manualMeta = item.meta;
    m.addListener('click', function (event) {
      handleSingleItemClick(item, event);
    });
    return m;
  }

  /**
   * 현재 줌·화면 영역에 맞춰 사진·메모 마커를 클러스터링 또는 개별 표시
   * - 줌 18 미만: 52px 격자 기준 자동 클러스터링 (숫자 배지)
   * - 줌 18 이상: 개별 마커 표시 + 화면 밖 자동 숨김(뷰포트 컬링)
   */
  function syncClusteredMarkers() {
    var s = getState();
    var map = MWMAP.map;
    if (!map || !window.google || !google.maps) return;

    clearRenderedMarkersOnly();

    var allItems = _localItems.concat(_cloudItems);
    if (!allItems.length) return;

    var zoom = map.getZoom();
    if (typeof zoom !== 'number') zoom = 15;
    var bounds = map.getBounds();

    // 화면 밖 마커 필터링 (약 25% 패딩)
    var visibleItems = allItems;
    if (bounds) {
      var sw = bounds.getSouthWest();
      var ne = bounds.getNorthEast();
      var latPad = (ne.lat() - sw.lat()) * 0.25;
      var lngPad = (ne.lng() - sw.lng()) * 0.25;
      var minLat = sw.lat() - latPad;
      var maxLat = ne.lat() + latPad;
      var minLng = sw.lng() - lngPad;
      var maxLng = ne.lng() + lngPad;

      visibleItems = [];
      for (var i = 0; i < allItems.length; i++) {
        var it = allItems[i];
        if (it.lat >= minLat && it.lat <= maxLat && it.lng >= minLng && it.lng <= maxLng) {
          visibleItems.push(it);
        }
      }
    }

    if (!visibleItems.length) return;

    // 줌 18 이상이거나 마커가 1개뿐이면 개별 표시
    if (zoom >= CLUSTER_DISABLE_ZOOM || visibleItems.length <= 1) {
      for (var j = 0; j < visibleItems.length; j++) {
        s.renderedManualMarkers.push(createSingleMarker(map, visibleItems[j]));
      }
      return;
    }

    // 줌 18 미만: Web Mercator 픽셀 격자(52px) 클러스터링
    var worldSize = 256 * Math.pow(2, zoom);
    var DEG2RAD = Math.PI / 180;
    var INV_4PI = 1 / (4 * Math.PI);
    var cells = {};
    var cellKeys = [];

    for (var k = 0; k < visibleItems.length; k++) {
      var item = visibleItems[k];
      var wx = (item.lng + 180) / 360 * worldSize;
      var sinLat = Math.sin(item.lat * DEG2RAD);
      if (sinLat > 0.9999) sinLat = 0.9999;
      else if (sinLat < -0.9999) sinLat = -0.9999;
      var wy = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) * INV_4PI) * worldSize;

      var gx = Math.floor(wx / CLUSTER_GRID_PX);
      var gy = Math.floor(wy / CLUSTER_GRID_PX);
      var key = gx + '_' + gy;
      if (!cells[key]) {
        cells[key] = { items: [], sumLat: 0, sumLng: 0 };
        cellKeys.push(key);
      }
      cells[key].items.push(item);
      cells[key].sumLat += item.lat;
      cells[key].sumLng += item.lng;
    }

    for (var c = 0; c < cellKeys.length; c++) {
      var cell = cells[cellKeys[c]];
      if (cell.items.length === 1) {
        s.renderedManualMarkers.push(createSingleMarker(map, cell.items[0]));
      } else {
        (function (clusterItems, avgLat, avgLng) {
          var centerPos = { lat: avgLat, lng: avgLng };
          var clusterMarker = new google.maps.Marker({
            map: map,
            position: centerPos,
            optimized: true,
            zIndex: 500,
            icon: getCachedClusterIcon(clusterItems.length),
            title: '사진·메모 ' + clusterItems.length + '개 (터치하여 확대)'
          });
          clusterMarker.addListener('click', function (event) {
            if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
                MWMAP.manualRoute.handleOverlayClickDuringMode(event, centerPos)) return;
            if (getState().isManualRouteMode || getState().isMeasureMode) return;
            if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
              window.MWMAP._skipOverlayClickOnce = false;
              return;
            }
            var b = new google.maps.LatLngBounds();
            for (var idx = 0; idx < clusterItems.length; idx++) {
              b.extend({ lat: clusterItems[idx].lat, lng: clusterItems[idx].lng });
            }
            var neB = b.getNorthEast();
            var swB = b.getSouthWest();
            var isSameSpot = Math.abs(neB.lat() - swB.lat()) < 0.00005 && Math.abs(neB.lng() - swB.lng()) < 0.00005;
            if (isSameSpot) {
              map.panTo(centerPos);
              var curZ = map.getZoom();
              map.setZoom(Math.max(typeof curZ === 'number' ? curZ + 2 : CLUSTER_DISABLE_ZOOM, CLUSTER_DISABLE_ZOOM));
            } else {
              map.fitBounds(b, 60);
            }
          });
          s.renderedManualMarkers.push(clusterMarker);
        })(cell.items, cell.sumLat / cell.items.length, cell.sumLng / cell.items.length);
      }
    }
  }

  function ensureClusterIdleListener(map) {
    removeClusterIdleListener();
    if (!map || !window.google || !google.maps || !google.maps.event) return;
    _clusterIdleListener = google.maps.event.addListener(map, 'idle', syncClusteredMarkers);
  }

  /**
   * 로컬 내부메모리에 저장된 사진 마커들을 불러와 클러스터 목록에 병합
   */
  function renderLocalMarkers(selectedSiteId) {
    var map = MWMAP.map;
    if (!map || !selectedSiteId || !MWMAP.localFs) return;
    var gen = _clusterRenderGen;
    _activeSiteId = selectedSiteId;

    MWMAP.localFs.getLocalMarkersForSite(selectedSiteId).then(function (localList) {
      if (_clusterRenderGen !== gen || _activeSiteId !== selectedSiteId) return;
      _localItems = [];
      if (Array.isArray(localList) && localList.length) {
        localList.forEach(function (mm) {
          if (!mm || typeof mm.lat !== 'number' || typeof mm.lng !== 'number') return;
          mm.__siteId = selectedSiteId;
          _localItems.push({
            kind: 'localPhoto',
            lat: mm.lat,
            lng: mm.lng,
            title: mm.title || (mm.fileName || '내부저장 사진'),
            raw: mm
          });
        });
      }
      ensureClusterIdleListener(map);
      syncClusteredMarkers();
    }).catch(function (err) {
      console.warn('[manualMarker] 로컬 마커 로드 실패:', err);
    });
  }

  /**
   * 선택된 현장의 수동 마커들을 지도에 렌더링 (줌 단계별 클러스터링 적용)
   * (map-renderer.js의 renderFromFirestoreData에서 호출됨)
   */
  function renderManualMarkers(data, selectedSiteId) {
    var map = MWMAP.map;
    if (!map || !selectedSiteId) return;

    _clusterRenderGen++;
    _activeSiteId = selectedSiteId;
    _localItems = [];
    _cloudItems = [];

    var manualMarkersBySite = (data && data.manualMarkersBySite && typeof data.manualMarkersBySite === 'object')
      ? data.manualMarkersBySite
      : null;
    _activeManualMarkersBySite = manualMarkersBySite;

    // 1) Firestore 사진/메모 마커 목록 구성
    if (manualMarkersBySite && manualMarkersBySite[selectedSiteId] && Array.isArray(manualMarkersBySite[selectedSiteId].markers)) {
      var manualList = manualMarkersBySite[selectedSiteId].markers;
      manualList.forEach(function (mm, idx) {
        if (!mm || typeof mm.lat !== 'number' || typeof mm.lng !== 'number') return;
        _cloudItems.push({
          kind: mm.isPhoto ? 'cloudPhoto' : 'memo',
          lat: mm.lat,
          lng: mm.lng,
          title: mm.title || '',
          meta: { siteId: selectedSiteId, index: idx }
        });
      });
    }

    ensureClusterIdleListener(map);
    syncClusteredMarkers();

    // 2) 내부메모리 사진 마커 비동기 병합
    renderLocalMarkers(selectedSiteId);
  }

  /**
   * KML 도면이나 경로는 그대로 유지하고 수동/사진 마커만 부분 갱신 (깜빡임 방지)
   */
  function refreshManualMarkersOnly(data, selectedSiteId) {
    var s = getState();
    var targetSiteId = selectedSiteId || s.selectedSiteId;
    if (!targetSiteId) return;

    clearLocalMarkerCache();
    renderManualMarkers(data || s.latestData, targetSiteId);
  }

  function saveManualMarkersForSite(siteId, markers, options) {
    var s = getState();
    if (!siteId || !markers || !markers.length) return;
    if (!window.firestore || !window.db) {
      alert('Firebase 연결이 되지 않았습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
      return;
    }
    var skipFocus = options && options.skipFocus;
    var firestore = window.firestore;
    var siteRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', siteId);

    var savePromises = markers.map(function (marker) {
      var photoId = 'photo_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
      var docRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'photos', photoId);
      return firestore.setDoc(docRef, marker);
    });

    Promise.all(savePromises).then(function () {
      return firestore.getDoc(siteRef);
    }).then(function (snap) {
      if (snap && snap.exists && snap.exists()) {
        var d = snap.data() || {};
        if (typeof d.centerLat !== 'number' || typeof d.centerLng !== 'number') {
          var firstMarker = markers[0];
          if (firstMarker && typeof firstMarker.lat === 'number' && typeof firstMarker.lng === 'number') {
            return firestore.updateDoc(siteRef, {
              centerLat: firstMarker.lat,
              centerLng: firstMarker.lng,
              lastUpdated: firestore.serverTimestamp()
            });
          }
        }
      }
      return Promise.resolve();
    }).then(function () {
      closeSiteSelectModal();
      if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
        MWMAP.sites.showSyncSuccessBadge();
      }
      if (!skipFocus && s.selectedSiteId !== siteId) {
        s.selectedSiteId = siteId;
        if (MWMAP.kmlImport && typeof MWMAP.kmlImport.focusSite === 'function') {
          MWMAP.kmlImport.focusSite(siteId, { keepZoom: true });
        }
      }
      // 이미 활성화된 현장이면 onSnapshot(photos)이 마커만 즉시 부분 갱신함
    }).catch(function (err) {
      console.error('수동 마커 저장 실패:', err);
      alert('마커 데이터를 저장하는 데 실패했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
    });
  }

  function openSiteSelectModalForManualMarkers(markers) {
    var overlay = document.getElementById('kml-site-overlay');
    var listEl = document.getElementById('kml-site-list');
    var crsRow = document.getElementById('kml-crs-row');
    var titleEl = document.getElementById('kml-site-dialog-title');
    if (!overlay || !listEl) return;
    if (!markers || !markers.length) return;
    if (crsRow) crsRow.classList.add('hide');
    if (titleEl) titleEl.textContent = '저장 위치 선택';

    var sites = getSitesForSelection();
    if (!sites.length) {
      alert('먼저 현장을 추가한 뒤 마커를 저장해 주세요.');
      return;
    }

    listEl.innerHTML = '';
    sites.forEach(function (site) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kml-site-item-btn';
      btn.textContent = site.title || '(이름 없음)';
      btn.addEventListener('click', function () {
        saveManualMarkersForSite(site.id, markers);
      });
      listEl.appendChild(btn);
    });

    overlay.classList.add('show');
  }

  MWMAP.manualMarker = {
    renderManualMarkers: renderManualMarkers,
    renderLocalMarkers: renderLocalMarkers,
    refreshManualMarkersOnly: refreshManualMarkersOnly,
    clearLocalMarkerCache: clearLocalMarkerCache,
    saveManualMarkersForSite: saveManualMarkersForSite,
    openSiteSelectModalForManualMarkers: openSiteSelectModalForManualMarkers
  };
})(window.MWMAP);
