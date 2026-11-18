'use strict';

/**
 * 지도 렌더링 모듈
 * - clearRenderedFromFirestore: 기존 렌더링 객체 모두 제거
 * - openInfoWindowAt: 공통 InfoWindow 열기 유틸
 * - renderSiteSummaryMarkers: 초록색 요약 마커
 * - renderFromFirestoreData: Firestore 데이터 기반 도형/마커/경로 전체 렌더링
 */
(function (MWMAP) {
  var S; // MWMAP._state 참조 (bind 시점에 연결)
  var _renderGeneration = 0;
  var _kmlPointIconCache = {};
  var _kmlViewportIdleListener = null;

  /**
   * SVG 심볼 대신 공용 고해상도(2x) 원형 PNG 아이콘을 1회 생성·캐시하여
   * Google Maps의 고속 묶음 렌더링(optimized: true)을 활성화합니다.
   */
  function getKmlPointMarkerIcon(isText, isBlockPoint) {
    var key = isBlockPoint ? 'block' : (isText ? 'text' : 'point');
    if (_kmlPointIconCache[key]) return _kmlPointIconCache[key];

    var radius = isText ? 4.8 : 2.5;
    var fillColor = isBlockPoint ? '#0d9488' : (isText ? '#8b5cf6' : '#facc15');
    var strokeWidth = 1;
    var logicalSize = Math.ceil((radius + strokeWidth) * 2 + 2);

    try {
      var canvas = document.createElement('canvas');
      var dpr = 2;
      canvas.width = logicalSize * dpr;
      canvas.height = logicalSize * dpr;
      var ctx = canvas.getContext('2d');
      if (ctx && typeof google !== 'undefined' && google.maps) {
        ctx.scale(dpr, dpr);
        var center = logicalSize / 2;
        ctx.beginPath();
        ctx.arc(center, center, radius, 0, Math.PI * 2);
        ctx.fillStyle = fillColor;
        ctx.fill();
        ctx.lineWidth = strokeWidth;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        var icon = {
          url: canvas.toDataURL('image/png'),
          scaledSize: new google.maps.Size(logicalSize, logicalSize),
          anchor: new google.maps.Point(center, center)
        };
        _kmlPointIconCache[key] = icon;
        return icon;
      }
    } catch (e) {}

    return {
      path: google.maps.SymbolPath.CIRCLE,
      scale: radius,
      fillColor: fillColor,
      fillOpacity: 1,
      strokeColor: '#ffffff',
      strokeWeight: 1
    };
  }

  function getState() {
    if (!S) S = MWMAP._state;
    return S;
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  var LINE_STYLE_COLORS = [
    { label: '파랑', value: '#3b82f6' },
    { label: '초록', value: '#10b981' },
    { label: '주황', value: '#f97316' },
    { label: '빨강', value: '#ef4444' },
    { label: '보라', value: '#8b5cf6' },
    { label: '회색', value: '#6b7280' }
  ];

  /**
   * 폴리선 색상/실선/점선 공통 옵션 생성 (굵기는 기존 weight 그대로 유지)
   */
  function buildPolylineStyleOptions(color, lineStyle, weight, defaultColor, defaultIcons) {
    var finalColor = color || defaultColor || '#3b82f6';
    var w = typeof weight === 'number' ? weight : 2;
    if (lineStyle === 'dashed') {
      return {
        strokeColor: finalColor,
        strokeOpacity: 0,
        strokeWeight: w,
        icons: [{
          icon: {
            path: 'M 0,-1 0,1',
            strokeOpacity: 0.95,
            strokeColor: finalColor,
            strokeWeight: w,
            scale: 3
          },
          offset: '0',
          repeat: '14px'
        }]
      };
    }
    if (lineStyle === 'solid' || !defaultIcons) {
      return {
        strokeColor: finalColor,
        strokeOpacity: 0.95,
        strokeWeight: w,
        icons: null
      };
    }
    return {
      strokeColor: finalColor,
      strokeOpacity: 0.95,
      strokeWeight: w,
      icons: defaultIcons(finalColor)
    };
  }

  /**
   * InfoWindow 내부용 색상·선종류 선택 UI HTML 생성
   */
  function createLineStyleControlsHtml(idSuffix, currentColor, currentStyle) {
    var curColor = (currentColor || '#3b82f6').toLowerCase();
    var isDashed = currentStyle === 'dashed';
    var isSolid = !isDashed;

    var swatchesHtml = LINE_STYLE_COLORS.map(function (c) {
      var isSelected = curColor === c.value.toLowerCase();
      var border = isSelected ? '2px solid #f8fafc' : '2px solid #334155';
      var shadow = isSelected ? '0 0 0 2px #38bdf8' : '0 1px 2px rgba(0,0,0,0.4)';
      return '<button type="button" class="mw-line-color-btn-' + idSuffix + '" data-color="' + c.value + '" title="' + c.label + '" ' +
        'style="width:24px;height:24px;border-radius:50%;border:' + border + ';box-shadow:' + shadow + ';background:' + c.value + ';cursor:pointer;padding:0;"></button>';
    }).join('');

    var solidBg = isSolid ? '#0284c7' : '#1e293b';
    var solidFg = isSolid ? '#ffffff' : '#cbd5e1';
    var dashedBg = isDashed ? '#0284c7' : '#1e293b';
    var dashedFg = isDashed ? '#ffffff' : '#cbd5e1';

    return '' +
      '<div style="margin-top:8px;padding-top:8px;border-top:1px solid #334155;">' +
      '<div style="font-size:12px;color:#94a3b8;margin-bottom:6px;">선 색상</div>' +
      '<div style="display:flex;gap:7px;flex-wrap:wrap;margin-bottom:8px;">' + swatchesHtml + '</div>' +
      '<div style="font-size:12px;color:#94a3b8;margin-bottom:6px;">선 모양</div>' +
      '<div style="display:flex;gap:6px;">' +
      '<button type="button" id="mw-line-solid-' + idSuffix + '" data-style="solid" ' +
      'style="flex:1;padding:6px 8px;border:1px solid #334155;border-radius:8px;background:' + solidBg + ';color:' + solidFg + ';font-size:12px;font-weight:600;cursor:pointer;">실선 ──</button>' +
      '<button type="button" id="mw-line-dashed-' + idSuffix + '" data-style="dashed" ' +
      'style="flex:1;padding:6px 8px;border:1px solid #334155;border-radius:8px;background:' + dashedBg + ';color:' + dashedFg + ';font-size:12px;font-weight:600;cursor:pointer;">점선 - - -</button>' +
      '</div>' +
      '</div>';
  }

  /**
   * InfoWindow 내부 색상·선종류 선택 UI 이벤트 바인딩
   */
  function bindLineStyleControls(idSuffix, initialColor, initialStyle, onChange) {
    var curColor = initialColor || '#3b82f6';
    var curStyle = initialStyle || 'solid';

    var colorBtns = document.querySelectorAll('.mw-line-color-btn-' + idSuffix);
    var solidBtn = document.getElementById('mw-line-solid-' + idSuffix);
    var dashedBtn = document.getElementById('mw-line-dashed-' + idSuffix);

    function syncActiveUi() {
      colorBtns.forEach(function (btn) {
        var c = (btn.getAttribute('data-color') || '').toLowerCase();
        var active = c === curColor.toLowerCase();
        btn.style.border = active ? '2px solid #f8fafc' : '2px solid #334155';
        btn.style.boxShadow = active ? '0 0 0 2px #38bdf8' : '0 1px 2px rgba(0,0,0,0.4)';
      });
      if (solidBtn && dashedBtn) {
        var isDashed = curStyle === 'dashed';
        solidBtn.style.background = !isDashed ? '#0284c7' : '#1e293b';
        solidBtn.style.color = !isDashed ? '#ffffff' : '#cbd5e1';
        dashedBtn.style.background = isDashed ? '#0284c7' : '#1e293b';
        dashedBtn.style.color = isDashed ? '#ffffff' : '#cbd5e1';
      }
    }

    colorBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var nextColor = btn.getAttribute('data-color');
        if (!nextColor) return;
        curColor = nextColor;
        syncActiveUi();
        if (typeof onChange === 'function') onChange(curColor, curStyle);
      });
    });

    if (solidBtn) {
      solidBtn.addEventListener('click', function () {
        curStyle = 'solid';
        syncActiveUi();
        if (typeof onChange === 'function') onChange(curColor, curStyle);
      });
    }
    if (dashedBtn) {
      dashedBtn.addEventListener('click', function () {
        curStyle = 'dashed';
        syncActiveUi();
        if (typeof onChange === 'function') onChange(curColor, curStyle);
      });
    }
  }

  function clearRenderedFromFirestore() {
    _renderGeneration++;
    if (_kmlViewportIdleListener && typeof google !== 'undefined' && google.maps && google.maps.event) {
      google.maps.event.removeListener(_kmlViewportIdleListener);
    }
    _kmlViewportIdleListener = null;
    var s = getState();
    s.renderedMarkers.forEach(function (m) {
      if (m && m.setMap) m.setMap(null);
    });
    s.renderedLines.forEach(function (l) {
      if (l && l.setMap) l.setMap(null);
    });
    s.renderedPolygons.forEach(function (p) {
      if (p && p.setMap) p.setMap(null);
    });
    s.renderedMarkers = [];
    s.renderedLines = [];
    s.renderedPolygons = [];
    s.renderedManualMarkers.forEach(function (m) {
      if (m && m.setMap) m.setMap(null);
    });
    s.renderedManualMarkers = [];
    if (MWMAP.manualMarker && typeof MWMAP.manualMarker.clearLocalMarkerCache === 'function') {
      MWMAP.manualMarker.clearLocalMarkerCache();
    }
    s.renderedManualRoutes.forEach(function (r) {
      if (r && r.setMap) r.setMap(null);
    });
    s.renderedManualRoutes = [];
    if (s.manualRouteTempLine && s.manualRouteTempLine.setMap) {
      s.manualRouteTempLine.setMap(null);
    }
    s.manualRouteTempLine = null;
    if (s.longPressTempMarker && s.longPressTempMarker.setMap) {
      s.longPressTempMarker.setMap(null);
    }
    s.longPressTempMarker = null;
  }

  /**
   * 공통 InfoWindow 열기 유틸
   * - 기존 InfoWindow 닫기
   * - 줌 20으로 확대 후 열기
   * - 지도 클릭 시 자동 닫기 리스너 등록
   */
  function openInfoWindowAt(latLng, html, onDomReady, options) {
    var s = getState();
    var map = MWMAP.map;
    if (!latLng || !map) return;
    var skipPanAndZoom = options && options.skipPanAndZoom;

    if (s.currentInfoWindow) {
      s.currentInfoWindow.close();
    }
    s.currentInfoWindow = new google.maps.InfoWindow({
      content: html,
      position: latLng,
      maxWidth: 320,
      disableAutoPan: true
    });

    if (!skipPanAndZoom) {
      var targetZoom = 20;
      var currentZoom = map.getZoom();
      if (typeof map.moveCamera === 'function') {
        if (typeof currentZoom !== 'number' || currentZoom < targetZoom) {
          // zoom 20 미만일 때만 확대 이동
          map.moveCamera({ center: latLng, zoom: targetZoom });
        } else {
          // 이미 zoom 20 이상이면 위치만 부드럽게 이동
          map.panTo(latLng);
        }
      } else {
        if (typeof currentZoom === 'number' && currentZoom < targetZoom) {
          map.setZoom(targetZoom);
        }
        map.setCenter(latLng);
      }
    }
    s.currentInfoWindow.open(map);

    if (onDomReady && google && google.maps && google.maps.event) {
      google.maps.event.addListenerOnce(s.currentInfoWindow, 'domready', function () {
        try {
          onDomReady();
        } catch (e) {
          console.warn('InfoWindow domready handler error:', e);
        }
      });
    }

    // 지도 다른 곳 클릭 시 InfoWindow 닫기
    if (s.mapClickCloseListener) {
      google.maps.event.removeListener(s.mapClickCloseListener);
      s.mapClickCloseListener = null;
    }
    s.mapClickCloseListener = google.maps.event.addListener(map, 'click', function () {
      if (s.currentInfoWindow) {
        s.currentInfoWindow.close();
        s.currentInfoWindow = null;
      }
    });
  }

  // =============================================
  // 초록색 요약 마커: 앱 시작 시 전체 현장 위치 표시
  // =============================================
  function renderSiteSummaryMarkers(sites) {
    var s = getState();
    s.sitesMeta = sites || [];
    // 기존 초록색 요약 마커 정리
    s.renderedSiteSummaryMarkers.forEach(function (m) {
      if (m && m.setMap) m.setMap(null);
    });
    s.renderedSiteSummaryMarkers = [];

    var map = MWMAP.map;
    if (!map || !google || !google.maps) return;

    s.sitesMeta.forEach(function (site) {
      if (!site || !site.id) return;
      if (typeof site.centerLat !== 'number' || typeof site.centerLng !== 'number') return;

      var pos = { lat: site.centerLat, lng: site.centerLng };
      var isSelected = (s.selectedSiteId === site.id);

      var marker = new google.maps.Marker({
        map: isSelected ? null : map,
        position: pos,
        title: (site.title || '(이름 없음)') + ' (현장)',
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 8,
          fillColor: '#10b981',
          fillOpacity: 0.9,
          strokeColor: '#ffffff',
          strokeWeight: 2
        }
      });

      marker.__siteId = site.id;

      marker.addListener('click', function (event) {
        if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
            MWMAP.manualRoute.handleOverlayClickDuringMode(event, pos)) return;
        if (getState().isManualRouteMode) return;
        if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
          window.MWMAP._skipOverlayClickOnce = false;
          return;
        }
        if (MWMAP.kmlImport && typeof MWMAP.kmlImport.focusSite === 'function') {
          MWMAP.kmlImport.focusSite(site.id);
        }
      });

      s.renderedSiteSummaryMarkers.push(marker);
    });
  }

  function revokeActivePhotoObjectUrl(s) {
    if (s && s._activePhotoObjectUrl) {
      try { URL.revokeObjectURL(s._activePhotoObjectUrl); } catch (e) {}
      s._activePhotoObjectUrl = null;
    }
  }

  function openPhotoModal(markerData) {
    var s = getState();
    var overlay = document.getElementById('photo-modal-overlay');
    var img = document.getElementById('photo-modal-img');
    var title = document.getElementById('photo-modal-title');
    var memo = document.getElementById('photo-modal-memo');
    if (!overlay || !img || !title) return;

    revokeActivePhotoObjectUrl(s);
    s.activePhotoSiteId = markerData.__siteId || s.selectedSiteId;
    s.activePhotoDocId = markerData.__photoDocId || null;
    s.activePhotoData = markerData;

    title.textContent = markerData.title || '';
    if (memo) {
      memo.value = markerData.description || '';
    }

    if (markerData.base64Data) {
      img.src = markerData.base64Data;
    } else if (markerData.isLocalFs && MWMAP.localFs && typeof MWMAP.localFs.loadPhotoDataUrl === 'function') {
      img.src = '';
      MWMAP.localFs.loadPhotoDataUrl(markerData).then(function (res) {
        if (s.activePhotoData !== markerData) {
          if (res && res.isObjectUrl && res.url) {
            try { URL.revokeObjectURL(res.url); } catch (e) {}
          }
          return;
        }
        if (res && res.url) {
          if (res.isObjectUrl) s._activePhotoObjectUrl = res.url;
          img.src = res.url;
        }
      });
    } else {
      img.src = '';
    }

    // 더블탭 시 브라우저 네이티브 전체화면 제공
    if (!img._photoZoomBound) {
      img._photoZoomBound = true;
      img.addEventListener('dblclick', function () {
        if (img.requestFullscreen) {
          img.requestFullscreen();
        } else if (img.webkitRequestFullscreen) {
          img.webkitRequestFullscreen();
        }
      });
    }

    overlay.classList.add('show');
  }

  function closePhotoModal() {
    var s = getState();
    revokeActivePhotoObjectUrl(s);
    var overlay = document.getElementById('photo-modal-overlay');
    if (overlay) overlay.classList.remove('show');
  }

  // Firestore에서 읽어온 데이터를 기반으로
  // 1) 모든 현장에 대한 대표 원(클러스터) 표시
  // 2) 선택된 현장에 대해서만 세부 도형(KML shapes) 렌더링
  function renderFromFirestoreData(data) {
    var s = getState();
    s.latestData = data || null;
    clearRenderedFromFirestore();
    if (!data) return;
    var map = MWMAP.map;
    if (!map || !google || !google.maps) return;

    // 1) 모든 현장에 대해 대표 원(클러스터)만 먼저 그림
    var siteIds = {};
    if (data.kmlBySite) {
      Object.keys(data.kmlBySite).forEach(function(id) { siteIds[id] = true; });
    }
    if (data.manualMarkersBySite) {
      Object.keys(data.manualMarkersBySite).forEach(function(id) { siteIds[id] = true; });
    }
    if (data.manualRoutesBySite) {
      Object.keys(data.manualRoutesBySite).forEach(function(id) { siteIds[id] = true; });
    }

    Object.keys(siteIds).forEach(function (siteId) {
      var isSelected = s.selectedSiteId && s.selectedSiteId === siteId;
      if (isSelected) return; // 현재 선택된 현장은 숨김(map: null) 대상이므로 불필요한 전체 좌표 루프·마커 생성 생략
      var kmlPayload = data.kmlBySite && data.kmlBySite[siteId];
      var manualMarkersPayload = data.manualMarkersBySite && data.manualMarkersBySite[siteId];
      var manualRoutesPayload = data.manualRoutesBySite && data.manualRoutesBySite[siteId];

      var bounds = new google.maps.LatLngBounds();
      var hasAny = false;

      if (kmlPayload && kmlPayload.shapes) {
        var shapes = kmlPayload.shapes;
        (shapes.points || []).forEach(function (pt) {
          if (typeof pt.lat !== 'number' || typeof pt.lng !== 'number') return;
          bounds.extend(new google.maps.LatLng(pt.lat, pt.lng));
          hasAny = true;
        });
        (shapes.lines || []).forEach(function (ln) {
          if (!Array.isArray(ln.path)) return;
          ln.path.forEach(function (p) {
            if (typeof p.lat !== 'number' || typeof p.lng !== 'number') return;
            bounds.extend(new google.maps.LatLng(p.lat, p.lng));
            hasAny = true;
          });
        });
        (shapes.polygons || []).forEach(function (pg) {
          if (!Array.isArray(pg.path)) return;
          pg.path.forEach(function (p) {
            if (typeof p.lat !== 'number' || typeof p.lng !== 'number') return;
            bounds.extend(new google.maps.LatLng(p.lat, p.lng));
            hasAny = true;
          });
        });
      }

      if (manualMarkersPayload && Array.isArray(manualMarkersPayload.markers)) {
        manualMarkersPayload.markers.forEach(function (mm) {
          if (mm && typeof mm.lat === 'number' && typeof mm.lng === 'number') {
            bounds.extend(new google.maps.LatLng(mm.lat, mm.lng));
            hasAny = true;
          }
        });
      }

      if (manualRoutesPayload && Array.isArray(manualRoutesPayload.routes)) {
        manualRoutesPayload.routes.forEach(function (rt) {
          if (rt && Array.isArray(rt.path)) {
            rt.path.forEach(function (p) {
              if (p && typeof p.lat === 'number' && typeof p.lng === 'number') {
                bounds.extend(new google.maps.LatLng(p.lat, p.lng));
                hasAny = true;
              }
            });
          }
        });
      }

      if (!hasAny) return;
      var center = bounds.getCenter();

      var isSelected = s.selectedSiteId && s.selectedSiteId === siteId;
      var title = '현장 (대표)';
      
      if (kmlPayload && kmlPayload.fileName) {
        title = kmlPayload.fileName + ' (대표)';
      }
      if (data.customSchedules && Array.isArray(data.customSchedules)) {
        for (var i = 0; i < data.customSchedules.length; i++) {
          if (data.customSchedules[i] && data.customSchedules[i].id === siteId && data.customSchedules[i].title) {
            title = data.customSchedules[i].title + ' (대표)';
            break;
          }
        }
      }

      var marker = new google.maps.Marker({
        map: isSelected ? null : map,
        position: center,
        title: title,
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 8,
          fillColor: '#10b981',
          fillOpacity: 0.9,
          strokeColor: '#ffffff',
          strokeWeight: 2
        }
      });

      marker.addListener('click', function (event) {
        if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
            MWMAP.manualRoute.handleOverlayClickDuringMode(event, center)) return;
        if (getState().isManualRouteMode) return;
        if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
          window.MWMAP._skipOverlayClickOnce = false;
          return;
        }
        s.selectedSiteId = siteId;
        map.fitBounds(bounds);
        renderFromFirestoreData(s.latestData || {});
      });

      s.renderedMarkers.push(marker);
    });

    // 2) 선택된 현장이 있으면, 그 현장의 세부 도형(KML) + 수동 마커/경로 렌더링
    var hasKml = data.kmlBySite && data.kmlBySite[s.selectedSiteId] && data.kmlBySite[s.selectedSiteId].shapes;
    var hasManualMarkers = data.manualMarkersBySite && data.manualMarkersBySite[s.selectedSiteId] &&
      Array.isArray(data.manualMarkersBySite[s.selectedSiteId].markers) && data.manualMarkersBySite[s.selectedSiteId].markers.length > 0;
    var hasManualRoutes = data.manualRoutesBySite && data.manualRoutesBySite[s.selectedSiteId] &&
      Array.isArray(data.manualRoutesBySite[s.selectedSiteId].routes) && data.manualRoutesBySite[s.selectedSiteId].routes.length > 0;

    if (s.selectedSiteId) {

      if (hasKml) {
        var payloadSel = data.kmlBySite[s.selectedSiteId];
        var shapesSel = payloadSel && payloadSel.shapes ? payloadSel.shapes : { points: [], lines: [], polygons: [] };
        var renderGen = _renderGeneration;

        function renderKmlPointItem(pt, pIdx, visibleOnMap) {
          if (typeof pt.lat !== 'number' || typeof pt.lng !== 'number') return null;
          var pos = { lat: pt.lat, lng: pt.lng };
          var isText = pt.type === 'text';
          var isBlockPoint = pt.type === 'blockPoint';
          var markerIcon = getKmlPointMarkerIcon(isText, isBlockPoint);
          var markerPt = new google.maps.Marker({
            map: visibleOnMap === false ? null : map,
            position: pos,
            title: pt.title || '',
            optimized: true,
            icon: markerIcon
          });
          if (isText) {
            markerPt.addListener('click', function (event) {
              if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
                  MWMAP.manualRoute.handleOverlayClickDuringMode(event, pos)) return;
              if (getState().isManualRouteMode) return;
              if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
                window.MWMAP._skipOverlayClickOnce = false;
                return;
              }
              var idSuffix = 'kml_pt_' + pIdx;
              var titleText = pt.title || '';
              var html =
                '<div style="padding:12px;max-width:260px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f1f5f9;">' +
                '<div style="margin-bottom:8px;">' +
                '<label style="display:block;font-size:12px;color:#94a3b8;margin-bottom:4px;">제목</label>' +
                '<input id="kml-pt-title-' + idSuffix + '" type="text" ' +
                'style="width:100%;box-sizing:border-box;padding:7px 9px;font-size:13px;background:#1e293b;color:#f1f5f9;border:1px solid #334155;border-radius:8px;" ' +
                'value="' + escapeHtml(titleText) + '">' +
                '</div>' +
                '<div style="display:flex;gap:6px;">' +
                '<button id="kml-pt-save-' + idSuffix + '" ' +
                'style="flex:1;padding:8px 10px;border:none;border-radius:8px;background:#0284c7;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">저장</button>' +
                '<button id="kml-pt-delete-' + idSuffix + '" ' +
                'style="flex:1;padding:8px 10px;border:none;border-radius:8px;background:#ef4444;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">삭제</button>' +
                '</div>' +
                '</div>';

              openInfoWindowAt(pos, html, function () {
                var saveBtn = document.getElementById('kml-pt-save-' + idSuffix);
                if (!saveBtn) return;
                saveBtn.addEventListener('click', function () {
                  var titleInput = document.getElementById('kml-pt-title-' + idSuffix);
                  var newTitle = titleInput ? titleInput.value.trim() : '';
                  if (!MWMAP.kmlImport || typeof MWMAP.kmlImport.updateKmlPoint !== 'function') return;

                  MWMAP.kmlImport.updateKmlPoint(s.selectedSiteId, pIdx, newTitle, false).then(function () {
                    if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                      MWMAP.sites.showSyncSuccessBadge();
                    }
                    if (s.currentInfoWindow) {
                      s.currentInfoWindow.close();
                      s.currentInfoWindow = null;
                    }
                  }).catch(function (err) {
                    console.error('KML 포인트 저장 실패:', err);
                    alert('포인트 정보를 저장하는 데 실패했습니다.');
                  });
                });

                var deleteBtn = document.getElementById('kml-pt-delete-' + idSuffix);
                if (deleteBtn) {
                  deleteBtn.addEventListener('click', function () {
                    if (!confirm('이 포인트를 삭제하시겠습니까?')) return;
                    if (!MWMAP.kmlImport || typeof MWMAP.kmlImport.updateKmlPoint !== 'function') return;

                    MWMAP.kmlImport.updateKmlPoint(s.selectedSiteId, pIdx, '', true).then(function () {
                      if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                        MWMAP.sites.showSyncSuccessBadge();
                      }
                      if (s.currentInfoWindow) {
                        s.currentInfoWindow.close();
                        s.currentInfoWindow = null;
                      }
                    }).catch(function (err) {
                      console.error('KML 포인트 삭제 실패:', err);
                      alert('포인트를 삭제하는 데 실패했습니다.');
                    });
                  });
                }
              });
            });
          } else if (isBlockPoint && (pt.blockName || pt.title)) {
            markerPt.addListener('click', function (event) {
              if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
                  MWMAP.manualRoute.handleOverlayClickDuringMode(event, pos)) return;
              if (getState().isManualRouteMode) return;
              if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
                window.MWMAP._skipOverlayClickOnce = false;
                return;
              }
              var blockLabel = pt.blockName || pt.title || '블록';
              var html =
                '<div style="padding:12px;max-width:260px;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;color:#f1f5f9;">' +
                '<div style="font-weight:700;font-size:14px;">' + escapeHtml(blockLabel) + '</div></div>';
              openInfoWindowAt(pos, html, null);
            });
          }
          s.renderedMarkers.push(markerPt);
          return markerPt;
        }

        function renderKmlLineItem(ln, lIdx) {
          if (!Array.isArray(ln.path) || ln.path.length < 2) return;
          var path = ln.path.map(function (p) { return { lat: p.lat, lng: p.lng }; });
          var lineColor = ln.color || '#3b82f6';
          var lineStyle = ln.lineStyle || 'solid';
          var lineOpts = buildPolylineStyleOptions(lineColor, lineStyle, 2, '#3b82f6', null);
          lineOpts.map = map;
          lineOpts.path = path;
          var line = new google.maps.Polyline(lineOpts);
          line.__kmlLineIndex = lIdx;

          line.addListener('click', function (event) {
            if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
                MWMAP.manualRoute.handleOverlayClickDuringMode(event, path[0])) return;
            if (getState().isManualRouteMode) return;
            if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
              window.MWMAP._skipOverlayClickOnce = false;
              return;
            }

            var lengthKm = 0;
            if (MWMAP.manualRoute && typeof MWMAP.manualRoute.computeRouteDistanceKm === 'function') {
              lengthKm = MWMAP.manualRoute.computeRouteDistanceKm(path);
            }

            var pos = event && event.latLng ? event.latLng : new google.maps.LatLng(path[0].lat, path[0].lng);
            var name = ln.title || ln.name || 'KML 선 객체';
            var idSuffix = 'kml_line_' + lIdx;
            var curColor = ln.color || '#3b82f6';
            var curStyle = ln.lineStyle || 'solid';
            var html =
              '<div style="padding:12px;max-width:260px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f1f5f9;">' +
              '<div style="font-weight:700;font-size:14px;color:#f1f5f9;margin-bottom:4px;">' + escapeHtml(name) + '</div>' +
              '<div style="font-size:13px;color:#94a3b8;">길이: ' + lengthKm.toFixed(2) + ' km</div>' +
              createLineStyleControlsHtml(idSuffix, curColor, curStyle) +
              '</div>';

            openInfoWindowAt(pos, html, function () {
              bindLineStyleControls(idSuffix, curColor, curStyle, function (nextColor, nextStyle) {
                var liveLine = (s.renderedLines && s.renderedLines.find(function (item) {
                  return item && item.__kmlLineIndex === lIdx;
                })) || line;
                if (liveLine && liveLine.setOptions) {
                  liveLine.setOptions(buildPolylineStyleOptions(nextColor, nextStyle, 2, '#3b82f6', null));
                }
                if (MWMAP.kmlImport && typeof MWMAP.kmlImport.updateKmlLineStyle === 'function') {
                  MWMAP.kmlImport.updateKmlLineStyle(s.selectedSiteId, lIdx, nextColor, nextStyle).then(function () {
                    if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
                      MWMAP.sites.showSyncSuccessBadge();
                    }
                  }).catch(function (err) {
                    console.error('KML 선 스타일 저장 실패:', err);
                    alert('선 스타일을 저장하는 데 실패했습니다. 네트워크를 확인해 주세요.');
                  });
                }
              });
            }, { skipPanAndZoom: true });
          });

          s.renderedLines.push(line);
        }

        function renderKmlPolygonItem(pg) {
          if (!Array.isArray(pg.path) || pg.path.length < 3) return;
          var polyPath = pg.path.map(function (p) { return { lat: p.lat, lng: p.lng }; });
          var poly = new google.maps.Polygon({
            map: map,
            paths: polyPath,
            strokeColor: pg.color || '#2563eb',
            strokeOpacity: 0.9,
            strokeWeight: 2,
            fillColor: pg.color || '#2563eb',
            fillOpacity: 0.15
          });

          poly.addListener('click', function (event) {
            if (MWMAP.manualRoute && typeof MWMAP.manualRoute.handleOverlayClickDuringMode === 'function' &&
                MWMAP.manualRoute.handleOverlayClickDuringMode(event, polyPath[0])) return;
            if (getState().isManualRouteMode) return;

            if (google && google.maps) {
              var bounds = new google.maps.LatLngBounds();
              polyPath.forEach(function (p) { bounds.extend(p); });
              map.fitBounds(bounds);
            }

            var name = pg.title || 'KML 면 객체';
            var pos = event && event.latLng ? event.latLng : bounds.getCenter();
            var html =
              '<div style="padding:12px;max-width:260px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f1f5f9;">' +
              '<div style="font-weight:700;font-size:14px;color:#f1f5f9;">' + escapeHtml(name) + '</div>' +
              '</div>';

            openInfoWindowAt(pos, html, null, { skipPanAndZoom: true });
          });

          s.renderedPolygons.push(poly);
        }

        var ptsArr = shapesSel.points || [];
        var linesArr = shapesSel.lines || [];
        var polysArr = shapesSel.polygons || [];
        var KML_VIEWPORT_CULL_THRESHOLD = 250;
        var KML_POINT_MIN_ZOOM = 14;
        var useViewportCulling = ptsArr.length > KML_VIEWPORT_CULL_THRESHOLD;

        if (useViewportCulling) {
          var markerByIdx = new Array(ptsArr.length);
          function syncVisibleKmlPoints() {
            if (_renderGeneration !== renderGen) return;
            var zoom = map.getZoom();
            var bounds = map.getBounds();
            var showInView = (typeof zoom === 'number' && zoom >= KML_POINT_MIN_ZOOM && bounds);

            var swLat, neLat, swLng, neLng;
            if (showInView) {
              var sw = bounds.getSouthWest();
              var ne = bounds.getNorthEast();
              var latPad = (ne.lat() - sw.lat()) * 0.2;
              var lngPad = (ne.lng() - sw.lng()) * 0.2;
              swLat = sw.lat() - latPad;
              neLat = ne.lat() + latPad;
              swLng = sw.lng() - lngPad;
              neLng = ne.lng() + lngPad;
            }

            for (var i = 0; i < ptsArr.length; i++) {
              var pt = ptsArr[i];
              if (!pt || typeof pt.lat !== 'number' || typeof pt.lng !== 'number') continue;
              var visible = showInView &&
                pt.lat >= swLat && pt.lat <= neLat &&
                pt.lng >= swLng && pt.lng <= neLng;
              var existing = markerByIdx[i];
              if (visible) {
                if (!existing) {
                  markerByIdx[i] = renderKmlPointItem(pt, i, true);
                } else if (existing.getMap() !== map) {
                  existing.setMap(map);
                }
              } else if (existing && existing.getMap() !== null) {
                existing.setMap(null);
              }
            }
          }

          if (_kmlViewportIdleListener && google && google.maps && google.maps.event) {
            google.maps.event.removeListener(_kmlViewportIdleListener);
          }
          _kmlViewportIdleListener = google.maps.event.addListener(map, 'idle', syncVisibleKmlPoints);
          if (map.getBounds()) {
            syncVisibleKmlPoints();
          }
        }

        var vectorCount = (useViewportCulling ? 0 : ptsArr.length) + linesArr.length + polysArr.length;
        if (vectorCount <= 400 || typeof window.requestAnimationFrame !== 'function') {
          if (!useViewportCulling) ptsArr.forEach(function (pt, idx) { renderKmlPointItem(pt, idx, true); });
          linesArr.forEach(renderKmlLineItem);
          polysArr.forEach(renderKmlPolygonItem);
        } else {
          // 대용량 KML 도면(400개 초과): 프레임당 200개씩 나누어 부드럽게 렌더링 (화면 멈춤 방지)
          var tasks = [];
          linesArr.forEach(function (ln, lIdx) { tasks.push({ kind: 'line', item: ln, idx: lIdx }); });
          polysArr.forEach(function (pg, idx) { tasks.push({ kind: 'poly', item: pg, idx: idx }); });
          if (!useViewportCulling) {
            ptsArr.forEach(function (pt, pIdx) { tasks.push({ kind: 'point', item: pt, idx: pIdx }); });
          }

          var cursor = 0;
          var BATCH_SIZE = 200;
          function processBatch() {
            if (_renderGeneration !== renderGen) return;
            var end = Math.min(cursor + BATCH_SIZE, tasks.length);
            for (var i = cursor; i < end; i++) {
              var t = tasks[i];
              if (t.kind === 'line') renderKmlLineItem(t.item, t.idx);
              else if (t.kind === 'poly') renderKmlPolygonItem(t.item);
              else if (t.kind === 'point') renderKmlPointItem(t.item, t.idx, true);
            }
            cursor = end;
            if (cursor < tasks.length) {
              window.requestAnimationFrame(processBatch);
            }
          }
          processBatch();
        }
      }

      // 3) 선택된 현장에 저장된 수동 마커(빨간 원) 렌더링
      if (MWMAP.manualMarker && typeof MWMAP.manualMarker.renderManualMarkers === 'function') {
        MWMAP.manualMarker.renderManualMarkers(data, s.selectedSiteId);
      }

      // 4) 선택된 현장에 저장된 수동 경로(라인) 렌더링
      if (MWMAP.manualRoute && typeof MWMAP.manualRoute.renderManualRoutes === 'function') {
        MWMAP.manualRoute.renderManualRoutes(data, s.selectedSiteId);
      }
    }
  }

  MWMAP.mapRenderer = {
    clearRenderedFromFirestore: clearRenderedFromFirestore,
    openInfoWindowAt: openInfoWindowAt,
    renderSiteSummaryMarkers: renderSiteSummaryMarkers,
    renderFromFirestoreData: renderFromFirestoreData,
    openPhotoModal: openPhotoModal,
    closePhotoModal: closePhotoModal,
    buildPolylineStyleOptions: buildPolylineStyleOptions,
    createLineStyleControlsHtml: createLineStyleControlsHtml,
    bindLineStyleControls: bindLineStyleControls,
    escapeHtml: escapeHtml
  };
})(window.MWMAP);
