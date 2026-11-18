'use strict';

/**
 * 현재 위치 표시 (방식: NDMAP 참조, 스타일: WMAP 참조)
 * - NDMAP: getCurrentPosition → 마커 표시 → panTo, 지도 클릭 시 마커 제거
 * - WMAP: 오른쪽 하단 버튼(📌), 로딩 상태, 위치 마커 아이콘(📌 SVG)
 */
(function (MWMAP) {
  var currentLocationMarker = null;
  var currentAccuracyCircle = null;
  var currentLocationClickListener = null;

  var GPS_ICON_SVG =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="5"></circle>' +
    '<circle cx="12" cy="12" r="1.5" fill="currentColor"></circle>' +
    '<line x1="12" y1="2" x2="12" y2="5"></line>' +
    '<line x1="12" y1="19" x2="12" y2="22"></line>' +
    '<line x1="2" y1="12" x2="5" y2="12"></line>' +
    '<line x1="19" y1="12" x2="22" y2="12"></line>' +
    '</svg>';

  function getLocationMarkerIcon(isMobile) {
    return {
      path: google.maps.SymbolPath.CIRCLE,
      scale: isMobile ? 7.5 : 8.5,
      fillColor: '#1a73e8',
      fillOpacity: 1,
      strokeColor: '#ffffff',
      strokeWeight: 2.5
    };
  }

  function clearLocationOverlays() {
    if (currentLocationMarker) {
      currentLocationMarker.setMap(null);
      currentLocationMarker = null;
    }
    if (currentAccuracyCircle) {
      currentAccuracyCircle.setMap(null);
      currentAccuracyCircle = null;
    }
    if (currentLocationClickListener) {
      google.maps.event.removeListener(currentLocationClickListener);
      currentLocationClickListener = null;
    }
  }

  function clearLocationUI() {
    var btn = document.getElementById('location-btn');
    if (btn) {
      btn.classList.remove('loading');
      btn.innerHTML = GPS_ICON_SVG;
    }
  }

  function bind() {
    var map = MWMAP.map;
    var btn = document.getElementById('location-btn');
    if (!map || !btn) return;

    var isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

    btn.addEventListener('click', function () {
      if (btn.classList.contains('loading')) return;
      if (!navigator.geolocation) {
        alert('이 기기에서는 위치를 사용할 수 없습니다.');
        return;
      }

      clearLocationOverlays();

      btn.classList.add('loading');
      btn.textContent = '...';

      navigator.geolocation.getCurrentPosition(
        function (pos) {
          var lat = pos.coords.latitude;
          var lng = pos.coords.longitude;
          var accuracy = pos.coords.accuracy;
          var position = { lat: lat, lng: lng };

          currentAccuracyCircle = new google.maps.Circle({
            map: map,
            center: position,
            radius: Math.max(accuracy || 20, 10),
            fillColor: '#1a73e8',
            fillOpacity: 0.16,
            strokeColor: '#1a73e8',
            strokeOpacity: 0.35,
            strokeWeight: 1,
            clickable: false,
            zIndex: 999
          });

          currentLocationMarker = new google.maps.Marker({
            map: map,
            position: position,
            title: '현재 위치 (정확도: ' + (accuracy ? accuracy.toFixed(0) : '?') + 'm)',
            zIndex: 1000,
            icon: getLocationMarkerIcon(isMobile),
            optimized: isMobile ? false : true
          });

          map.panTo(position);
          var z = map.getZoom();
          if (typeof z === 'number') map.setZoom(Math.max(z, 15));

          currentLocationClickListener = map.addListener('click', clearLocationOverlays);

          clearLocationUI();
        },
        function () {
          clearLocationUI();
          alert('위치를 가져올 수 없습니다. 위치 권한을 허용했는지 확인하세요.');
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 } // maximumAge: 0 = 캐시 미사용, 버튼 누른 시점의 실시간 위치 사용
      );
    });
  }

  MWMAP.mapLocation = { bind: bind };
})(window.MWMAP);
