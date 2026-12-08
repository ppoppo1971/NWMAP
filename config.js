(function (global) {
  'use strict';

  /**
   * MWMAP 전역 설정
   * - 향후 DXF, 사진, 메모 등 기능이 붙어도 이 객체를 통해 공통 설정을 관리한다.
   */
  var GMAPS_API_KEY = 'AIzaSyDVwJrvIcbqAOX24g9JODhD7DGtTz7z2Pg'; // NDMAP과 동일 키 사용
  var KAKAO_REST_API_KEY = 'c27024d37ac99abf233b12f0efa39099'; // 카카오 로컬(주소/장소 검색) REST API 키

  /**
   * 남한 영역 대략값
   * - 남서(SW): 위도 33.0, 경도 124.5
   * - 북동(NE): 위도 38.8, 경도 131.0
   * 필요 시 추후 더 정밀하게 조정 가능.
   */
  var KOREA_BOUNDS = {
    south: 33.0,
    west: 124.5,
    north: 38.8,
    east: 131.0
  };

  /** 지도 줌 범위 (확대/축소 버튼용) */
  var ZOOM_MIN = 1;
  var ZOOM_MAX = 20;

  /**
   * 도로 전용 스타일 (NDMAP ROAD_ONLY_STYLE 참고)
   * - POI, 대중교통, 모든 라벨을 숨기고
   *   도로 지오메트리만 간결하게 남긴다.
   */
  var ROAD_ONLY_STYLE = [
    { featureType: 'poi', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'poi', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'administrative', elementType: 'all', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels.text', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'road', elementType: 'geometry', stylers: [{ visibility: 'simplified' }] }
  ];

  /** Firebase (nwmap 현장 목록 실시간 동기화용, WMAP과 동일 프로젝트 사용 가능) */
  var FIREBASE = {
    apiKey: 'AIzaSyCaHU7OusDuiZmqVNEUXmuiWjpq6g1p55E',
    authDomain: 'wmpa-3fdb1.firebaseapp.com',
    projectId: 'wmpa-3fdb1',
    storageBucket: 'wmpa-3fdb1.firebasestorage.app',
    messagingSenderId: '526866934993',
    appId: '1:526866934993:web:7bcb33b218bbaadd9429f0',
    measurementId: 'G-ZRYCTJWK5Y'
  };

  global.MWMAP_CONFIG = {
    GMAPS_API_KEY: GMAPS_API_KEY,
    KAKAO_REST_API_KEY: KAKAO_REST_API_KEY,
    KOREA_BOUNDS: KOREA_BOUNDS,
    ROAD_ONLY_STYLE: ROAD_ONLY_STYLE,
    ZOOM_MIN: ZOOM_MIN,
    ZOOM_MAX: ZOOM_MAX,
    FIREBASE: FIREBASE
  };

  /** 모듈 진입 전 전역 네임스페이스 확보 */
  global.MWMAP = global.MWMAP || {};

  /** 모듈 간 공유 상태 (kml-import 계열 모듈용) */
  global.MWMAP._state = {
    latestGeoJson: null,
    latestData: null,
    selectedSiteId: null,
    // 렌더링 객체 배열
    renderedMarkers: [],
    renderedLines: [],
    renderedPolygons: [],
    renderedManualMarkers: [],
    renderedManualRoutes: [],
    renderedSiteSummaryMarkers: [],
    sitesMeta: [],
    // InfoWindow / 리스너
    currentInfoWindow: null,
    mapClickCloseListener: null,
    // 롱프레스 임시 마커
    longPressTempMarker: null,
    // 수동 경로 상태
    isManualRouteMode: false,
    manualRoutePointsTemp: [],
    mapClickManualRouteListener: null,
    manualRouteTempLine: null,
    // 거리 측정 상태
    isMeasureMode: false,
    measurePoints: [],
    measureMarkers: [],
    measureTempLine: null,
    mapClickMeasureListener: null,
    // 사진 모달
    activePhotoSiteId: null,
    activePhotoDocId: null,
    activePhotoData: null
  };
})(typeof window !== 'undefined' ? window : this);

