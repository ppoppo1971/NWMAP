'use strict';

/**
 * 위치검색: 카카오 로컬 REST API (주소 검색 + 키워드 장소 검색), 마커 클릭 시 이름·주소 표시
 */
(function (MWMAP) {
  var addressMarkers = [];
  var currentInfoWindow = null;

  function clearMarkers() {
    addressMarkers.forEach(function (m) {
      if (m && m.setMap) m.setMap(null);
    });
    addressMarkers = [];
  }

  /** 화면 밖으로 나간 마커만 제거 */
  function removeMarkersOutsideBounds() {
    var map = MWMAP.map;
    if (!map) return;
    var bounds = map.getBounds();
    if (!bounds) return;
    var kept = [];
    addressMarkers.forEach(function (m) {
      if (m && m.getPosition && bounds.contains(m.getPosition())) {
        kept.push(m);
      } else {
        if (m && m.setMap) m.setMap(null);
      }
    });
    addressMarkers = kept;
  }

  function escapeHtml(s) {
    var div = document.createElement('div');
    div.textContent = s;
    return div.innerHTML;
  }

  function bind() {
    var map = MWMAP.map;
    var inputEl = document.getElementById('address-input');

    function searchAddress() {
      var query = (inputEl && inputEl.value) ? inputEl.value.trim() : '';
      if (!query) {
        alert('검색어를 입력하세요.');
        return;
      }
      if (!map) {
        alert('지도가 아직 준비되지 않았습니다.');
        return;
      }
      var kakaoKey = (window.MWMAP_CONFIG && window.MWMAP_CONFIG.KAKAO_REST_API_KEY) || '';
      if (!kakaoKey) {
        alert('카카오 REST API 키가 설정되지 않았습니다.');
        return;
      }
      clearMarkers();
      performSearch(query, kakaoKey);
    }

    function performSearch(query, kakaoKey) {
      var headers = { Authorization: 'KakaoAK ' + kakaoKey };
      var encQuery = encodeURIComponent(query);

      var addrUrl = 'https://dapi.kakao.com/v2/local/search/address.json?query=' + encQuery + '&size=15';
      var kwUrl = 'https://dapi.kakao.com/v2/local/search/keyword.json?query=' + encQuery + '&size=15';

      // 현재 지도 중심 좌표가 있으면 키워드 검색에 힌트로 전달(가까운 결과 우선)
      var center = map.getCenter && map.getCenter();
      if (center && typeof center.lat === 'function' && typeof center.lng === 'function') {
        kwUrl += '&x=' + encodeURIComponent(center.lng()) + '&y=' + encodeURIComponent(center.lat());
      }

      var addrPromise = fetch(addrUrl, { headers: headers })
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function (err) {
          console.warn('[Kakao] 주소 검색 실패:', err);
          return null;
        });

      var kwPromise = fetch(kwUrl, { headers: headers })
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function (err) {
          console.warn('[Kakao] 키워드 검색 실패:', err);
          return null;
        });

      Promise.all([addrPromise, kwPromise]).then(function (responses) {
        var addrData = responses[0];
        var kwData = responses[1];
        var allResults = [];

        if (addrData && Array.isArray(addrData.documents)) {
          addrData.documents.forEach(function (doc) {
            var lat = parseFloat(doc.y);
            var lng = parseFloat(doc.x);
            if (!isFinite(lat) || !isFinite(lng)) return;
            var roadName = (doc.road_address && doc.road_address.address_name) ? doc.road_address.address_name : '';
            var jibunName = (doc.address && doc.address.address_name) ? doc.address.address_name : (doc.address_name || '');
            var building = (doc.road_address && doc.road_address.building_name) ? doc.road_address.building_name : '';
            var displayName = building || roadName || jibunName;
            var displayAddr = (roadName && jibunName && roadName !== jibunName)
              ? (roadName + ' (' + jibunName + ')')
              : (roadName || jibunName);

            allResults.push({
              geometry: { location: new google.maps.LatLng(lat, lng) },
              formatted_address: displayAddr,
              name: displayName,
              place_id: 'addr_' + lat.toFixed(5) + '_' + lng.toFixed(5),
              source: 'kakao_address'
            });
          });
        }

        if (kwData && Array.isArray(kwData.documents)) {
          kwData.documents.forEach(function (doc) {
            var lat = parseFloat(doc.y);
            var lng = parseFloat(doc.x);
            if (!isFinite(lat) || !isFinite(lng)) return;
            var roadName = doc.road_address_name || '';
            var jibunName = doc.address_name || '';
            var displayAddr = (roadName && jibunName && roadName !== jibunName)
              ? (roadName + ' (' + jibunName + ')')
              : (roadName || jibunName);

            allResults.push({
              geometry: { location: new google.maps.LatLng(lat, lng) },
              formatted_address: displayAddr,
              name: doc.place_name || displayAddr,
              place_id: doc.id ? ('kw_' + doc.id) : ('kw_' + lat.toFixed(5) + '_' + lng.toFixed(5)),
              source: 'kakao_keyword'
            });
          });
        }

        processResults(allResults, query);
      });
    }

    function processResults(allResults, query) {
      var seen = {};
      var unique = [];
      allResults.forEach(function (r) {
        var loc = r.geometry.location;
        var lat = typeof loc.lat === 'function' ? loc.lat() : loc.lat;
        var lng = typeof loc.lng === 'function' ? loc.lng() : loc.lng;
        var key = lat.toFixed(5) + ',' + lng.toFixed(5);
        if (!seen[key]) {
          seen[key] = true;
          unique.push(r);
        }
      });

      if (!unique.length) {
        closePanelAndDismissKeyboard();
        alert('검색 결과가 없습니다. 주소나 장소명을 다시 확인해 주세요.');
        return;
      }

      // 현재 화면 범위 안의 결과가 있으면 우선 표시하고, 없으면 전국 결과 전체를 표시해 해당 위치로 이동
      var bounds = map.getBounds();
      var inBounds = bounds ? unique.filter(function (r) {
        return bounds.contains(r.geometry.location);
      }) : unique;
      var targetList = inBounds.length ? inBounds : unique;

      var scored = targetList.map(function (r) {
        var name = (r.name || r.formatted_address || '').toLowerCase();
        var q = query.toLowerCase();
        var score = r.source === 'kakao_address' ? 20 : 0;
        if (name === q) score += 100;
        else if (name.indexOf(q) === 0) score += 80;
        else if (name.indexOf(q) >= 0) score += 50;
        return { _score: score, result: r };
      });
      scored.sort(function (a, b) { return b._score - a._score; });
      var results = scored.slice(0, 15).map(function (x) { return x.result; });
      showMarkersOnMap(results);
      closePanelAndDismissKeyboard();
    }

    /** 패널 닫기 + 입력란 초기화·포커스 해제(모바일 키보드 내리기) → 지도 확인 용이 */
    function closePanelAndDismissKeyboard() {
      if (MWMAP.uiPanel && typeof MWMAP.uiPanel.closePanel === 'function') {
        MWMAP.uiPanel.closePanel();
      }
      if (inputEl) {
        inputEl.value = '';
        inputEl.blur();
      }
    }

    /** 검색 결과를 목록 모달 없이 지도에 마커로 바로 표시 */
    function showMarkersOnMap(results) {
      var bounds = new google.maps.LatLngBounds();

      results.forEach(function (result) {
        var loc = result.geometry.location;
        var name = result.name || result.formatted_address || '';
        var address = result.formatted_address || result.vicinity || '';

        var marker = new google.maps.Marker({
          position: loc,
          map: map,
          title: name,
          zIndex: 1000,
          icon: {
            url: 'https://maps.google.com/mapfiles/ms/icons/red-dot.png',
            scaledSize: new google.maps.Size(36, 36)
          }
        });

        var infoContent = '<div style="padding:12px; max-width:260px; font-family:sans-serif; color:#f1f5f9;">' +
          '<div style="font-weight:700; margin-bottom:4px;">' + escapeHtml(name) + '</div>' +
          (address ? '<div style="font-size:13px; color:#94a3b8;">' + escapeHtml(address) + '</div>' : '') +
          '</div>';
        var infoWindow = new google.maps.InfoWindow({ content: infoContent });

        marker.addListener('click', function () {
          if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
            window.MWMAP._skipOverlayClickOnce = false;
            return;
          }
          if (currentInfoWindow) currentInfoWindow.close();
          currentInfoWindow = infoWindow;
          infoWindow.open(map, marker);
        });

        addressMarkers.push(marker);
        bounds.extend(loc);
      });

      if (addressMarkers.length === 1) {
        map.setCenter(results[0].geometry.location);
        map.setZoom(Math.max(map.getZoom() || 10, 14));
      } else if (addressMarkers.length > 1) {
        map.fitBounds(bounds, { top: 60, right: 40, bottom: 40, left: 40 });
      }
    }

    /** 지도 클릭 시 정보창 닫기 (모달 외 터치로 닫기) */
    google.maps.event.addListener(map, 'click', function () {
      if (currentInfoWindow) {
        currentInfoWindow.close();
        currentInfoWindow = null;
      }
    });

    /** 화면 이동 후 화면 밖 마커 제거 */
    google.maps.event.addListener(map, 'idle', removeMarkersOutsideBounds);

    if (inputEl) {
      inputEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') searchAddress();
      });
    }
  }

  MWMAP.mapSearch = { bind: bind };
})(window.MWMAP);
