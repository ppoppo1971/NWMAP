'use strict';

/**
 * 수동 경로 관리 모듈
 * - renderManualRoutes: 선택된 현장의 수동 경로 렌더링
 * - saveManualRouteForSite: Firestore에 경로 저장
 * - bindRouteButton: 경로추가 버튼 이벤트 바인딩
 * - computeRouteDistanceKm: 경로 거리 계산
 */
(function (MWMAP) {

  var _routeWriteQueue = Promise.resolve();

  function enqueueRouteWrite(fn) {
    var next = _routeWriteQueue.then(fn);
    _routeWriteQueue = next.catch(function () {});
    return next;
  }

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

  function clearTempManualRoute() {
    var s = getState();
    if (s.manualRouteTempLine && s.manualRouteTempLine.setMap) {
      s.manualRouteTempLine.setMap(null);
    }
    s.manualRouteTempLine = null;
    if (s.manualRouteFirstPointMarker && s.manualRouteFirstPointMarker.setMap) {
      s.manualRouteFirstPointMarker.setMap(null);
    }
    s.manualRouteFirstPointMarker = null;
    s.manualRoutePointsTemp = [];
  }

  function closeSiteSelectModal() {
    var overlay = document.getElementById('kml-site-overlay');
    if (overlay) overlay.classList.remove('show');
  }

  function computeRouteDistanceKm(path) {
    if (!Array.isArray(path) || path.length < 2) return 0;
    var R = 6371;
    var total = 0;
    for (var i = 1; i < path.length; i++) {
      var p1 = path[i - 1];
      var p2 = path[i];
      if (!p1 || !p2 || typeof p1.lat !== 'number' || typeof p1.lng !== 'number' ||
        typeof p2.lat !== 'number' || typeof p2.lng !== 'number') {
        continue;
      }
      var lat1 = p1.lat * Math.PI / 180;
      var lat2 = p2.lat * Math.PI / 180;
      var dLat = (p2.lat - p1.lat) * Math.PI / 180;
      var dLng = (p2.lng - p1.lng) * Math.PI / 180;
      var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1) * Math.cos(lat2) *
        Math.sin(dLng / 2) * Math.sin(dLng / 2);
      var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      total += R * c;
    }
    return total;
  }

  function buildDefaultRouteIcons(color) {
    return [{
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        fillColor: '#ffffff',
        fillOpacity: 1,
        strokeColor: color || '#f97316',
        strokeWeight: 1,
        scale: 2
      },
      offset: '0',
      repeat: '16px'
    }];
  }

  /**
   * 선택된 현장의 수동 경로를 지도에 렌더링
   * (map-renderer.js의 renderFromFirestoreData에서 호출됨)
   */
  function renderManualRoutes(data, selectedSiteId) {
    var s = getState();
    var map = MWMAP.map;
    if (!map) return;

    var manualRoutesBySite = (data && data.manualRoutesBySite && typeof data.manualRoutesBySite === 'object')
      ? data.manualRoutesBySite
      : null;
    if (!manualRoutesBySite || !manualRoutesBySite[selectedSiteId] || !Array.isArray(manualRoutesBySite[selectedSiteId].routes)) return;

    var routeList = manualRoutesBySite[selectedSiteId].routes;
    routeList.forEach(function (rt, rIdx) {
      if (!rt || !Array.isArray(rt.path) || rt.path.length < 2) return;
      var pathLatLng = rt.path.map(function (p) {
        if (!p || typeof p.lat !== 'number' || typeof p.lng !== 'number') return null;
        return { lat: p.lat, lng: p.lng };
      }).filter(function (p) { return !!p; });
      if (pathLatLng.length < 2) return;

      var routeColor = rt.color || '#f97316';
      var routeStyle = rt.lineStyle || '';
      var lineOpts = (MWMAP.mapRenderer && typeof MWMAP.mapRenderer.buildPolylineStyleOptions === 'function')
        ? MWMAP.mapRenderer.buildPolylineStyleOptions(routeColor, routeStyle, 5, '#f97316', buildDefaultRouteIcons)
        : {
            strokeColor: routeColor,
            strokeOpacity: 0.95,
            strokeWeight: 5,
            icons: buildDefaultRouteIcons(routeColor)
          };
      lineOpts.map = map;
      lineOpts.path = pathLatLng;
      lineOpts.zIndex = 20;

      var line = new google.maps.Polyline(lineOpts);

      line.__manualRouteMeta = { siteId: selectedSiteId, index: rIdx };

      line.addListener('click', function (event) {
        if (handleOverlayClickDuringMode(event, pathLatLng[0])) return;
        if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
          window.MWMAP._skipOverlayClickOnce = false;
          return;
        }
        var meta = line.__manualRouteMeta;
        if (!meta || !manualRoutesBySite[meta.siteId]) return;
        var payloadSite = manualRoutesBySite[meta.siteId];
        if (!payloadSite || !Array.isArray(payloadSite.routes)) return;
        if (meta.index < 0 || meta.index >= payloadSite.routes.length) return;
        var route = payloadSite.routes[meta.index];
        if (!route || !Array.isArray(route.path) || route.path.length < 2) return;

        var lengthKm = computeRouteDistanceKm(route.path);
        var pos = event && event.latLng ? event.latLng : new google.maps.LatLng(pathLatLng[0].lat, pathLatLng[0].lng);
        var idSuffix = String(meta.siteId) + '_' + String(meta.index);
        var curColor = route.color || '#f97316';
        var curStyle = route.lineStyle || 'dashed';

        var styleControlsHtml = (MWMAP.mapRenderer && typeof MWMAP.mapRenderer.createLineStyleControlsHtml === 'function')
          ? MWMAP.mapRenderer.createLineStyleControlsHtml('route_' + idSuffix, curColor, curStyle)
          : '';

        var html =
          '<div style="padding:12px;max-width:260px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f1f5f9;">' +
          '<div style="font-size:13px;font-weight:600;color:#f1f5f9;margin-bottom:4px;">경로 길이: ' + lengthKm.toFixed(2) + ' km</div>' +
          styleControlsHtml +
          '<button id="manual-route-delete-' + idSuffix + '" ' +
          'style="width:100%;margin-top:10px;padding:8px 10px;border:none;border-radius:8px;background:#ef4444;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">삭제</button>' +
          '</div>';

        MWMAP.mapRenderer.openInfoWindowAt(pos, html, function () {
          if (MWMAP.mapRenderer && typeof MWMAP.mapRenderer.bindLineStyleControls === 'function') {
            MWMAP.mapRenderer.bindLineStyleControls('route_' + idSuffix, curColor, curStyle, function (nextColor, nextStyle) {
              var liveLine = (s.renderedManualRoutes && s.renderedManualRoutes.find(function (item) {
                return item && item.__manualRouteMeta && item.__manualRouteMeta.index === meta.index;
              })) || line;
              if (liveLine && liveLine.setOptions && typeof MWMAP.mapRenderer.buildPolylineStyleOptions === 'function') {
                liveLine.setOptions(MWMAP.mapRenderer.buildPolylineStyleOptions(nextColor, nextStyle, 5, '#f97316', buildDefaultRouteIcons));
              }
              if (!window.firestore || !window.db) {
                alert('Firebase 연결이 되지 않았습니다. 잠시 후 다시 시도해 주세요.');
                return;
              }
              route.color = nextColor;
              route.lineStyle = nextStyle;
              var firestore = window.firestore;
              var routesDocRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', meta.siteId, 'data', 'routes_doc');
              enqueueRouteWrite(function () {
                var currentList = (payloadSite && Array.isArray(payloadSite.routes)) ? payloadSite.routes.slice() : null;
                var savePromise;
                if (currentList && meta.index >= 0 && meta.index < currentList.length) {
                  var updatedItem = Object.assign({}, currentList[meta.index], {
                    color: nextColor,
                    lineStyle: nextStyle
                  });
                  currentList[meta.index] = updatedItem;
                  savePromise = firestore.setDoc(routesDocRef, {
                    routes: currentList,
                    updatedAt: new Date().toISOString()
                  });
                } else {
                  savePromise = firestore.getDoc(routesDocRef).then(function (snap) {
                    if (!snap || !snap.exists || !snap.exists()) return;
                    var dataFull = snap.data() || {};
                    var existingRoutes = Array.isArray(dataFull.routes) ? dataFull.routes : [];
                    if (meta.index < 0 || meta.index >= existingRoutes.length) return;
                    var routesArr = existingRoutes.slice();
                    routesArr[meta.index] = Object.assign({}, routesArr[meta.index], {
                      color: nextColor,
                      lineStyle: nextStyle
                    });
                    return firestore.setDoc(routesDocRef, {
                      routes: routesArr,
                      updatedAt: new Date().toISOString()
                    });
                  });
                }
                return savePromise;
              }).then(function () {
                if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                  MWMAP.sites.showSyncSuccessBadge();
                }
              }).catch(function (err) {
                console.error('수동 경로 스타일 저장 실패:', err);
                alert('경로 스타일을 저장하는 데 실패했습니다. 네트워크를 확인해 주세요.');
              });
            });
          }

          var delBtn = document.getElementById('manual-route-delete-' + idSuffix);
          if (!delBtn) return;
          delBtn.addEventListener('click', function () {
            if (!window.firestore || !window.db) {
              alert('Firebase 연결이 되지 않았습니다. 잠시 후 다시 시도해 주세요.');
              return;
            }
            var firestore = window.firestore;
            var routesDocRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', meta.siteId, 'data', 'routes_doc');
            firestore.getDoc(routesDocRef).then(function (snap) {
              if (!snap || !snap.exists || !snap.exists()) return;
              var dataFull = snap.data() || {};
              var existingRoutes = Array.isArray(dataFull.routes) ? dataFull.routes : [];
              if (meta.index < 0 || meta.index >= existingRoutes.length) return;
              
              var routesArr = existingRoutes.slice();
              routesArr.splice(meta.index, 1);

              return firestore.setDoc(routesDocRef, {
                routes: routesArr,
                updatedAt: new Date().toISOString()
              });
            }).then(function () {
              if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                MWMAP.sites.showSyncSuccessBadge();
              }
              if (s.currentInfoWindow) {
                s.currentInfoWindow.close();
                s.currentInfoWindow = null;
              }
              // onSnapshot이 자동으로 제거 — focusSite 호출 불필요 (줄 유지됨)
            }).catch(function (err) {
              console.error('수동 경로 삭제 실패:', err);
              alert('경로를 삭제하는 데 실패했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
            });
          });
        }, { skipPanAndZoom: true });
      });

      s.renderedManualRoutes.push(line);
      // 통합된 단일 Polyline으로 대체되어 push 1회만 호출
    });
  }

  function saveManualRouteForSite(siteId, pathOrRoutes, options) {
    var s = getState();
    if (!siteId || !pathOrRoutes || !pathOrRoutes.length) return;
    if (!window.firestore || !window.db) {
      alert('Firebase 연결이 되지 않았습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
      return;
    }
    var skipFocus = options && options.skipFocus;
    var firestore = window.firestore;
    var routesDocRef = firestore.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'data', 'routes_doc');

    var routesToAdd = [];
    if (Array.isArray(pathOrRoutes) && pathOrRoutes.length && typeof pathOrRoutes[0].lat === 'number') {
      routesToAdd.push({
        path: pathOrRoutes.slice(),
        title: '',
        description: '',
        createdAt: new Date().toISOString()
      });
    } else if (Array.isArray(pathOrRoutes)) {
      routesToAdd = pathOrRoutes.slice();
    }
    if (!routesToAdd.length) return;

    firestore.getDoc(routesDocRef).then(function (snap) {
      var existingRoutes = [];
      if (snap && snap.exists && snap.exists()) {
        var d = snap.data() || {};
        existingRoutes = Array.isArray(d.routes) ? d.routes : [];
      }
      var merged = existingRoutes.concat(routesToAdd);
      return firestore.setDoc(routesDocRef, {
        routes: merged,
        updatedAt: new Date().toISOString()
      });
    }).then(function () {
      closeSiteSelectModal();
      if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
        MWMAP.sites.showSyncSuccessBadge();
      }
      clearTempManualRoute();
      s.isManualRouteMode = false;
      if (s.mapClickManualRouteListener && google && google.maps && google.maps.event) {
        google.maps.event.removeListener(s.mapClickManualRouteListener);
        s.mapClickManualRouteListener = null;
      }
      var routeBtn = document.getElementById('add-route-btn');
      if (routeBtn) {
        routeBtn.textContent = '경로추가';
        routeBtn.style.background = '';
        routeBtn.style.color = '';
      }
      updateRouteStatusBar(false);
      if (!skipFocus) {
        s.selectedSiteId = siteId;
        if (MWMAP.kmlImport && typeof MWMAP.kmlImport.focusSite === 'function') {
          MWMAP.kmlImport.focusSite(siteId, { keepZoom: true });
        }
      }
    }).catch(function (err) {
      console.error('수동 경로 저장 실패:', err);
      alert('경로 데이터를 저장하는 데 실패했습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.');
    });
  }

  function openSiteSelectModalForManualRoute(path) {
    var overlay = document.getElementById('kml-site-overlay');
    var listEl = document.getElementById('kml-site-list');
    var crsRow = document.getElementById('kml-crs-row');
    var titleEl = document.getElementById('kml-site-dialog-title');
    if (!overlay || !listEl) return;
    if (!path || !path.length) return;
    if (crsRow) crsRow.classList.add('hide');
    if (titleEl) titleEl.textContent = '저장 위치 선택';

    var sites = getSitesForSelection();
    if (!sites.length) {
      alert('먼저 현장을 추가한 뒤 경로를 저장해 주세요.');
      return;
    }

    listEl.innerHTML = '';
    sites.forEach(function (site) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kml-site-item-btn';
      btn.textContent = site.title || '(이름 없음)';
      btn.addEventListener('click', function () {
        saveManualRouteForSite(site.id, path);
      });
      listEl.appendChild(btn);
    });

    overlay.classList.add('show');
  }

  function updateRouteStatusBar(visible, pointCount) {
    var bar = document.getElementById('route-status-bar');
    var txt = document.getElementById('route-status-text');
    if (txt && typeof pointCount === 'number') {
      txt.textContent = '경로추가 중 (' + pointCount + '점)';
    }
    if (bar) {
      if (visible) bar.classList.remove('hide');
      else bar.classList.add('hide');
    }
  }

  function addManualRoutePoint(latLng) {
    var s = getState();
    var map = MWMAP.map;
    if (!s.isManualRouteMode || !map || !latLng) return;
    var lat = typeof latLng.lat === 'function' ? latLng.lat() : latLng.lat;
    var lng = typeof latLng.lng === 'function' ? latLng.lng() : latLng.lng;
    if (typeof lat !== 'number' || typeof lng !== 'number') return;

    s.manualRoutePointsTemp.push({ lat: lat, lng: lng });
    updateRouteStatusBar(true, s.manualRoutePointsTemp.length);

    if (s.manualRoutePointsTemp.length === 1) {
      if (s.manualRouteFirstPointMarker && s.manualRouteFirstPointMarker.setMap) {
        s.manualRouteFirstPointMarker.setMap(null);
      }
      s.manualRouteFirstPointMarker = new google.maps.Marker({
        map: map,
        position: { lat: lat, lng: lng },
        clickable: false,
        label: {
          text: '1',
          color: '#ffffff',
          fontWeight: 'bold',
          fontSize: '14px'
        },
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 12,
          fillColor: '#f97316',
          fillOpacity: 1,
          strokeColor: '#ffffff',
          strokeWeight: 2
        },
        zIndex: 999
      });
    } else if (s.manualRoutePointsTemp.length >= 2) {
      var nextPath = s.manualRoutePointsTemp.map(function (p) { return { lat: p.lat, lng: p.lng }; });
      if (s.manualRouteTempLine && typeof s.manualRouteTempLine.setPath === 'function') {
        s.manualRouteTempLine.setPath(nextPath);
      } else {
        s.manualRouteTempLine = new google.maps.Polyline({
          map: map,
          path: nextPath,
          clickable: false,
          strokeColor: '#f97316',
          strokeOpacity: 0.85,
          strokeWeight: 3
        });
      }
    }
  }

  function finishManualRouteMode() {
    var s = getState();
    var manualRouteBtn = document.getElementById('add-route-btn');
    s.isManualRouteMode = false;
    if (s.mapClickManualRouteListener && google && google.maps && google.maps.event) {
      google.maps.event.removeListener(s.mapClickManualRouteListener);
      s.mapClickManualRouteListener = null;
    }
    if (manualRouteBtn) {
      manualRouteBtn.textContent = '경로추가';
      manualRouteBtn.style.background = '';
      manualRouteBtn.style.color = '';
    }
    updateRouteStatusBar(false);

    if (s.manualRoutePointsTemp.length >= 2) {
      var pathToSave = s.manualRoutePointsTemp.slice();
      if (s.selectedSiteId) {
        saveManualRouteForSite(s.selectedSiteId, pathToSave);
      } else {
        openSiteSelectModalForManualRoute(pathToSave);
      }
    } else {
      clearTempManualRoute();
    }
  }

  /**
   * 경로추가 버튼 이벤트 바인딩
   */
  function bindRouteButton() {
    var s = getState();
    var manualRouteBtn = document.getElementById('add-route-btn');
    var routeStatusBar = document.getElementById('route-status-bar');
    if (!manualRouteBtn) return;

    if (routeStatusBar && !routeStatusBar._routeBound) {
      routeStatusBar._routeBound = true;
      routeStatusBar.addEventListener('click', function () {
        if (getState().isManualRouteMode) {
          finishManualRouteMode();
        }
      });
    }

    manualRouteBtn.addEventListener('click', function () {
      var map = MWMAP.map;
      if (!map || !google || !google.maps) return;

      if (s.isManualRouteMode) {
        finishManualRouteMode();
        return;
      }

      s.isManualRouteMode = true;
      if (s.isMeasureMode) {
        stopMeasureMode();
      }
      
      // 사이드 패널 자동 닫기 추가
      if (MWMAP.uiMapType && typeof MWMAP.uiMapType.closePanel === 'function') {
        MWMAP.uiMapType.closePanel();
      }
      if (MWMAP.uiPanel && typeof MWMAP.uiPanel.closePanel === 'function') {
        MWMAP.uiPanel.closePanel();
      }

      manualRouteBtn.textContent = '경로추가 중...';
      manualRouteBtn.style.background = 'linear-gradient(135deg,#10b981,#059669)';
      manualRouteBtn.style.color = '#ffffff';
      updateRouteStatusBar(true, 0);

      s.manualRoutePointsTemp = [];
      if (s.manualRouteTempLine && s.manualRouteTempLine.setMap) {
        s.manualRouteTempLine.setMap(null);
      }
      s.manualRouteTempLine = null;

      if (s.mapClickManualRouteListener && google.maps.event) {
        google.maps.event.removeListener(s.mapClickManualRouteListener);
        s.mapClickManualRouteListener = null;
      }
      s.mapClickManualRouteListener = google.maps.event.addListener(map, 'click', function (event) {
        if (!s.isManualRouteMode || !event || !event.latLng) return;
        addManualRoutePoint(event.latLng);
      });
    });

    bindMeasureButton();
  }

  // =============================================
  // CAD 스타일 거리 측정 (임시선 + 실시간 KM 누적거리)
  // =============================================
  function clearMeasureOverlays() {
    var s = getState();
    if (Array.isArray(s.measureMarkers)) {
      s.measureMarkers.forEach(function (m) {
        if (m && m.setMap) m.setMap(null);
      });
    }
    s.measureMarkers = [];
    if (s.measureTempLine && s.measureTempLine.setMap) {
      s.measureTempLine.setMap(null);
    }
    s.measureTempLine = null;
  }

  function updateMeasureReadout() {
    var s = getState();
    var totalEl = document.getElementById('measure-total-text');
    var segEl = document.getElementById('measure-seg-text');
    var pts = s.measurePoints || [];
    var totalKm = computeRouteDistanceKm(pts);

    if (totalEl) {
      totalEl.textContent = totalKm.toFixed(3) + ' km';
    }
    if (segEl) {
      if (pts.length === 0) {
        segEl.textContent = '지도를 터치해 거리를 측정하세요';
      } else if (pts.length === 1) {
        segEl.textContent = '다음 지점을 터치하세요 (1점)';
      } else {
        var segKm = computeRouteDistanceKm(pts.slice(-2));
        segEl.textContent = '직전 구간: ' + segKm.toFixed(3) + ' km (' + pts.length + '점)';
      }
    }
  }

  function createMeasureVertexMarker(map, pt, idx) {
    return new google.maps.Marker({
      map: map,
      position: { lat: pt.lat, lng: pt.lng },
      clickable: false,
      zIndex: 950,
      label: {
        text: String(idx + 1),
        color: '#ffffff',
        fontWeight: 'bold',
        fontSize: '11px'
      },
      icon: {
        path: google.maps.SymbolPath.CIRCLE,
        scale: 9,
        fillColor: '#0284c7',
        fillOpacity: 1,
        strokeColor: '#ffffff',
        strokeWeight: 1.5
      }
    });
  }

  function syncMeasureLine(map, pts) {
    var s = getState();
    if (pts.length < 2) {
      if (s.measureTempLine && s.measureTempLine.setMap) {
        s.measureTempLine.setMap(null);
      }
      s.measureTempLine = null;
      return;
    }
    var path = pts.map(function (p) { return { lat: p.lat, lng: p.lng }; });
    if (s.measureTempLine && typeof s.measureTempLine.setPath === 'function') {
      s.measureTempLine.setPath(path);
    } else {
      s.measureTempLine = new google.maps.Polyline({
        map: map,
        path: path,
        clickable: false,
        zIndex: 900,
        strokeColor: '#0284c7',
        strokeOpacity: 0,
        strokeWeight: 3,
        icons: [{
          icon: {
            path: 'M 0,-1 0,1',
            strokeOpacity: 0.95,
            strokeColor: '#0284c7',
            strokeWeight: 3,
            scale: 3
          },
          offset: '0',
          repeat: '12px'
        }]
      });
    }
  }

  function redrawMeasureOverlays() {
    var s = getState();
    var map = MWMAP.map;
    clearMeasureOverlays();
    if (!map || !google || !google.maps) return;

    var pts = s.measurePoints || [];
    pts.forEach(function (pt, idx) {
      s.measureMarkers.push(createMeasureVertexMarker(map, pt, idx));
    });
    syncMeasureLine(map, pts);
  }

  function addMeasurePoint(latLng) {
    var s = getState();
    var map = MWMAP.map;
    if (!s.isMeasureMode || !latLng || !map) return;
    var lat = typeof latLng.lat === 'function' ? latLng.lat() : latLng.lat;
    var lng = typeof latLng.lng === 'function' ? latLng.lng() : latLng.lng;
    if (typeof lat !== 'number' || typeof lng !== 'number') return;

    var pt = { lat: lat, lng: lng };
    s.measurePoints.push(pt);
    var idx = s.measurePoints.length - 1;
    if (!Array.isArray(s.measureMarkers)) s.measureMarkers = [];
    s.measureMarkers.push(createMeasureVertexMarker(map, pt, idx));
    syncMeasureLine(map, s.measurePoints);
    updateMeasureReadout();
  }

  function stopMeasureMode() {
    var s = getState();
    s.isMeasureMode = false;
    s.measurePoints = [];
    clearMeasureOverlays();

    if (s.mapClickMeasureListener && google && google.maps && google.maps.event) {
      google.maps.event.removeListener(s.mapClickMeasureListener);
      s.mapClickMeasureListener = null;
    }
    if (MWMAP.map && MWMAP.map.setOptions) {
      MWMAP.map.setOptions({ draggableCursor: null });
    }
    var measureBar = document.getElementById('measure-bar');
    if (measureBar) measureBar.classList.add('hide');

    var measureBtn = document.getElementById('measure-dist-btn');
    if (measureBtn) {
      measureBtn.textContent = '거리측정';
      measureBtn.style.background = '';
      measureBtn.style.color = '';
    }
  }

  function startMeasureMode() {
    var s = getState();
    var map = MWMAP.map;
    if (!map || !google || !google.maps) return;

    // 기존 경로추가 모드가 켜져 있다면 먼저 정리
    if (s.isManualRouteMode) {
      s.isManualRouteMode = false;
      if (s.mapClickManualRouteListener && google.maps.event) {
        google.maps.event.removeListener(s.mapClickManualRouteListener);
        s.mapClickManualRouteListener = null;
      }
      if (s.manualRouteTempLine && s.manualRouteTempLine.setMap) s.manualRouteTempLine.setMap(null);
      s.manualRouteTempLine = null;
      if (s.manualRouteFirstPointMarker && s.manualRouteFirstPointMarker.setMap) s.manualRouteFirstPointMarker.setMap(null);
      s.manualRouteFirstPointMarker = null;
      s.manualRoutePointsTemp = [];
      var routeBtn = document.getElementById('add-route-btn');
      if (routeBtn) {
        routeBtn.textContent = '경로추가';
        routeBtn.style.background = '';
        routeBtn.style.color = '';
      }
      updateRouteStatusBar(false);
    }

    if (s.currentInfoWindow) {
      s.currentInfoWindow.close();
      s.currentInfoWindow = null;
    }
    if (MWMAP.uiMapType && typeof MWMAP.uiMapType.closePanel === 'function') {
      MWMAP.uiMapType.closePanel();
    }
    if (MWMAP.uiPanel && typeof MWMAP.uiPanel.closePanel === 'function') {
      MWMAP.uiPanel.closePanel();
    }

    s.isMeasureMode = true;
    s.measurePoints = [];
    clearMeasureOverlays();
    updateMeasureReadout();

    var measureBar = document.getElementById('measure-bar');
    if (measureBar) measureBar.classList.remove('hide');

    var measureBtn = document.getElementById('measure-dist-btn');
    if (measureBtn) {
      measureBtn.textContent = '거리측정 중...';
      measureBtn.style.background = 'linear-gradient(135deg,#0284c7,#0369a1)';
      measureBtn.style.color = '#ffffff';
    }

    if (map.setOptions) {
      map.setOptions({ draggableCursor: 'crosshair' });
    }

    if (s.mapClickMeasureListener && google.maps.event) {
      google.maps.event.removeListener(s.mapClickMeasureListener);
    }
    s.mapClickMeasureListener = google.maps.event.addListener(map, 'click', function (event) {
      if (!s.isMeasureMode || !event || !event.latLng) return;
      addMeasurePoint(event.latLng);
    });
  }

  function handleOverlayClickDuringMode(event, fallbackLatLng) {
    var s = getState();
    var targetLatLng = (event && event.latLng) || fallbackLatLng;
    if (s.isMeasureMode) {
      addMeasurePoint(targetLatLng);
      return true;
    }
    if (s.isManualRouteMode) {
      addManualRoutePoint(targetLatLng);
      return true;
    }
    return false;
  }

  var _measureBound = false;
  function bindMeasureButton() {
    if (_measureBound) return;
    _measureBound = true;

    var measureBtn = document.getElementById('measure-dist-btn');
    var undoBtn = document.getElementById('measure-undo-btn');
    var clearBtn = document.getElementById('measure-clear-btn');
    var closeBtn = document.getElementById('measure-close-btn');

    if (measureBtn) {
      measureBtn.addEventListener('click', function () {
        if (getState().isMeasureMode) {
          stopMeasureMode();
        } else {
          startMeasureMode();
        }
      });
    }
    if (undoBtn) {
      undoBtn.addEventListener('click', function () {
        var s = getState();
        if (!s.isMeasureMode || !s.measurePoints.length) return;
        s.measurePoints.pop();
        if (Array.isArray(s.measureMarkers) && s.measureMarkers.length) {
          var lastMarker = s.measureMarkers.pop();
          if (lastMarker && lastMarker.setMap) lastMarker.setMap(null);
        }
        syncMeasureLine(MWMAP.map, s.measurePoints);
        updateMeasureReadout();
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        var s = getState();
        if (!s.isMeasureMode) return;
        s.measurePoints = [];
        clearMeasureOverlays();
        updateMeasureReadout();
      });
    }
    if (closeBtn) {
      closeBtn.addEventListener('click', function () {
        stopMeasureMode();
      });
    }
  }

  MWMAP.manualRoute = {
    renderManualRoutes: renderManualRoutes,
    saveManualRouteForSite: saveManualRouteForSite,
    openSiteSelectModalForManualRoute: openSiteSelectModalForManualRoute,
    bindRouteButton: bindRouteButton,
    bindMeasureButton: bindMeasureButton,
    addMeasurePoint: addMeasurePoint,
    stopMeasureMode: stopMeasureMode,
    handleOverlayClickDuringMode: handleOverlayClickDuringMode,
    clearTempManualRoute: clearTempManualRoute,
    computeRouteDistanceKm: computeRouteDistanceKm
  };
})(window.MWMAP);
