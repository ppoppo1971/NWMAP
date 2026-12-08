'use strict';

/**
 * 초고속 투명 캔버스 타일(overlayMapTypes) KML 도면 레이어 모듈
 * - Google Maps의 공식 256x256 타일 파이프라인(overlayMapTypes)에 KML 도면을 직접 그려
 *   드래그·확대·축소 시 배경 지도와 100% 한 몸처럼 움직이며 분리 현상과 잔상이 전혀 없습니다.
 * - 백그라운드 워커(map-worker.js)로 좌표 경계·단순화(LOD)를 전처리하여 화면 멈춤을 방지합니다.
 */
(function (MWMAP) {
  var _worker = null;
  var _workerBroken = false;
  var _jobSeq = 0;
  var _pendingJobs = {};

  function getWorker() {
    if (_workerBroken) return null;
    if (_worker) return _worker;
    if (typeof Worker !== 'function') {
      _workerBroken = true;
      return null;
    }
    try {
      _worker = new Worker('map-worker.js');
      _worker.onmessage = function (e) {
        var msg = e && e.data ? e.data : {};
        var cb = _pendingJobs[msg.jobId];
        if (!cb) return;
        delete _pendingJobs[msg.jobId];
        if (msg.type === 'PREPROCESS_KML_DONE') {
          cb.resolve(msg.data);
        } else {
          cb.reject(new Error(msg.error || 'Worker preprocess failed'));
        }
      };
      _worker.onerror = function (err) {
        console.warn('[CanvasTile] 백그라운드 워커 비활성화(로컬 폴백 전환):', err && err.message ? err.message : err);
        _workerBroken = true;
        try { _worker.terminate(); } catch (e) {}
        _worker = null;
        Object.keys(_pendingJobs).forEach(function (id) {
          var cb = _pendingJobs[id];
          delete _pendingJobs[id];
          if (cb && cb.reject) cb.reject(new Error('Worker error'));
        });
      };
      return _worker;
    } catch (e) {
      _workerBroken = true;
      return null;
    }
  }

  // ---- 워커 미지원/로컬 환경용 동기 폴백 전처리기 ----
  function sqSegDist(p, a, b) {
    var x = a.lng, y = a.lat;
    var dx = b.lng - x, dy = b.lat - y;
    if (dx !== 0 || dy !== 0) {
      var t = ((p.lng - x) * dx + (p.lat - y) * dy) / (dx * dx + dy * dy);
      if (t > 1) { x = b.lng; y = b.lat; }
      else if (t > 0) { x += dx * t; y += dy * t; }
    }
    dx = p.lng - x; dy = p.lat - y;
    return dx * dx + dy * dy;
  }

  function simplifyPathFallback(points, tolerance) {
    if (!Array.isArray(points) || points.length <= 2) return points || [];
    var sqTol = tolerance * tolerance;
    var len = points.length;
    var markers = new Uint8Array(len);
    markers[0] = 1;
    markers[len - 1] = 1;
    var stack = [[0, len - 1]];
    while (stack.length) {
      var range = stack.pop();
      var first = range[0], last = range[1];
      var maxSqDist = 0, index = -1;
      for (var i = first + 1; i < last; i++) {
        var d = sqSegDist(points[i], points[first], points[last]);
        if (d > maxSqDist) { maxSqDist = d; index = i; }
      }
      if (maxSqDist > sqTol && index !== -1) {
        markers[index] = 1;
        stack.push([first, index]);
        stack.push([index, last]);
      }
    }
    var out = [];
    for (var j = 0; j < len; j++) {
      if (markers[j]) out.push(points[j]);
    }
    return out.length >= 2 ? out : [points[0], points[len - 1]];
  }

  function computeBBoxFallback(path) {
    var minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (var i = 0; i < path.length; i++) {
      var p = path[i];
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lng < minLng) minLng = p.lng;
      if (p.lng > maxLng) maxLng = p.lng;
    }
    return { minLat: minLat, maxLat: maxLat, minLng: minLng, maxLng: maxLng };
  }

  function preprocessShapesSync(shapes) {
    var rawPoints = (shapes && Array.isArray(shapes.points)) ? shapes.points : [];
    var rawLines = (shapes && Array.isArray(shapes.lines)) ? shapes.lines : [];
    var rawPolygons = (shapes && Array.isArray(shapes.polygons)) ? shapes.polygons : [];

    var points = [];
    for (var i = 0; i < rawPoints.length; i++) {
      var pt = rawPoints[i];
      if (!pt || typeof pt.lat !== 'number' || typeof pt.lng !== 'number') continue;
      points.push({
        idx: i,
        lat: pt.lat,
        lng: pt.lng,
        type: pt.type || 'point',
        title: pt.title || '',
        blockName: pt.blockName || ''
      });
    }

    var lines = [];
    for (var l = 0; l < rawLines.length; l++) {
      var ln = rawLines[l];
      if (!ln || !Array.isArray(ln.path) || ln.path.length < 2) continue;
      var cleanPath = [];
      for (var k = 0; k < ln.path.length; k++) {
        var lp = ln.path[k];
        if (lp && typeof lp.lat === 'number' && typeof lp.lng === 'number') {
          cleanPath.push({ lat: lp.lat, lng: lp.lng });
        }
      }
      if (cleanPath.length < 2) continue;
      lines.push({
        idx: l,
        title: ln.title || ln.name || '',
        color: ln.color || '#3b82f6',
        lineStyle: ln.lineStyle || 'solid',
        bbox: computeBBoxFallback(cleanPath),
        path: cleanPath,
        lodMid: cleanPath.length > 6 ? simplifyPathFallback(cleanPath, 0.00003) : cleanPath,
        lodLow: cleanPath.length > 6 ? simplifyPathFallback(cleanPath, 0.00015) : cleanPath
      });
    }

    var polygons = [];
    for (var g = 0; g < rawPolygons.length; g++) {
      var pg = rawPolygons[g];
      if (!pg || !Array.isArray(pg.path) || pg.path.length < 3) continue;
      var cleanPoly = [];
      for (var m = 0; m < pg.path.length; m++) {
        var pp = pg.path[m];
        if (pp && typeof pp.lat === 'number' && typeof pp.lng === 'number') {
          cleanPoly.push({ lat: pp.lat, lng: pp.lng });
        }
      }
      if (cleanPoly.length < 3) continue;
      polygons.push({
        idx: g,
        title: pg.title || '',
        color: pg.color || '#2563eb',
        bbox: computeBBoxFallback(cleanPoly),
        path: cleanPoly,
        lodMid: cleanPoly.length > 8 ? simplifyPathFallback(cleanPoly, 0.00003) : cleanPoly,
        lodLow: cleanPoly.length > 8 ? simplifyPathFallback(cleanPoly, 0.00015) : cleanPoly
      });
    }

    return { points: points, lines: lines, polygons: polygons };
  }

  function preprocessShapesAsync(shapes) {
    var w = getWorker();
    if (!w) {
      return Promise.resolve(preprocessShapesSync(shapes));
    }
    return new Promise(function (resolve) {
      var jobId = ++_jobSeq;
      _pendingJobs[jobId] = {
        resolve: resolve,
        reject: function () {
          resolve(preprocessShapesSync(shapes));
        }
      };
      try {
        w.postMessage({ type: 'PREPROCESS_KML', jobId: jobId, shapes: shapes });
      } catch (e) {
        delete _pendingJobs[jobId];
        resolve(preprocessShapesSync(shapes));
      }
    });
  }

  // ---- 기하 / 투영 유틸 ----
  var TILE_SIZE = 256;
  var TILE_PAD_PX = 12;
  var DEG2RAD = Math.PI / 180;
  var RAD2DEG = 180 / Math.PI;
  var INV_4PI = 1 / (4 * Math.PI);
  var TWO_PI = Math.PI * 2;

  function worldYToLat(wy, worldSize) {
    var n = Math.PI * (1 - 2 * wy / worldSize);
    return (2 * Math.atan(Math.exp(n)) - Math.PI / 2) * RAD2DEG;
  }

  function latToWorldY(lat, worldSize) {
    var s = Math.sin(lat * DEG2RAD);
    if (s > 0.9999) s = 0.9999;
    else if (s < -0.9999) s = -0.9999;
    return (0.5 - Math.log((1 + s) / (1 - s)) * INV_4PI) * worldSize;
  }

  function lngToWorldX(lng, worldSize) {
    return (lng + 180) / 360 * worldSize;
  }

  function distToSegmentSq(px, py, ax, ay, bx, by) {
    var dx = bx - ax;
    var dy = by - ay;
    var lenSq = dx * dx + dy * dy;
    var t = 0;
    if (lenSq > 0) {
      t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    var cx = ax + t * dx;
    var cy = ay + t * dy;
    var ex = px - cx;
    var ey = py - cy;
    return ex * ex + ey * ey;
  }

  function isPointInPolygon(lat, lng, path) {
    var inside = false;
    for (var i = 0, j = path.length - 1; i < path.length; j = i++) {
      var xi = path[i].lng, yi = path[i].lat;
      var xj = path[j].lng, yj = path[j].lat;
      var intersect = ((yi > lat) !== (yj > lat)) &&
        (lng < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  // ---- 활성 타일 상태 관리 ----
  var _activeMap = null;
  var _activeMapType = null;
  var _activeData = null;
  var _activeTiles = [];
  var _mapClickListener = null;

  /**
   * 256x256 단일 투명 타일 캔버스에 해당 영역의 도면(면·선·점) 렌더링
   */
  function drawTileCanvas(canvas, tileX, tileY, zoom) {
    var ctx = canvas.getContext('2d');
    if (!ctx) return;

    var dpr = canvas.__dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, TILE_SIZE, TILE_SIZE);

    var data = _activeData;
    if (!data) return;

    var scale = Math.pow(2, zoom);
    var tileCount = scale;
    // 경도 래핑 보정
    var normX = ((tileX % tileCount) + tileCount) % tileCount;
    if (tileY < 0 || tileY >= tileCount) return;

    var worldSize = TILE_SIZE * scale;
    var originX = normX * TILE_SIZE;
    var originY = tileY * TILE_SIZE;

    // 타일 경계(사방 12px 여유 패딩 포함) — 경계에 걸친 선/점이 잘리지 않음
    var tileMinLng = ((originX - TILE_PAD_PX) / worldSize) * 360 - 180;
    var tileMaxLng = ((originX + TILE_SIZE + TILE_PAD_PX) / worldSize) * 360 - 180;
    var tileMaxLat = worldYToLat(originY - TILE_PAD_PX, worldSize);
    var tileMinLat = worldYToLat(originY + TILE_SIZE + TILE_PAD_PX, worldSize);

    function pxX(lng) {
      return (lng + 180) / 360 * worldSize - originX;
    }
    function pxY(lat) {
      var s = Math.sin(lat * DEG2RAD);
      if (s > 0.9999) s = 0.9999;
      else if (s < -0.9999) s = -0.9999;
      return (0.5 - Math.log((1 + s) / (1 - s)) * INV_4PI) * worldSize - originY;
    }

    // 1) 면(Polygons)
    var polygons = data.polygons || [];
    if (polygons.length) {
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.setLineDash([]);
      for (var g = 0; g < polygons.length; g++) {
        var pg = polygons[g];
        var pb = pg.bbox;
        if (pb.maxLat < tileMinLat || pb.minLat > tileMaxLat ||
            pb.maxLng < tileMinLng || pb.minLng > tileMaxLng) {
          continue;
        }
        var pPath = zoom <= 13 ? pg.lodLow : (zoom <= 16 ? pg.lodMid : pg.path);
        if (!pPath || pPath.length < 3) continue;

        ctx.beginPath();
        ctx.moveTo(pxX(pPath[0].lng), pxY(pPath[0].lat));
        for (var pi = 1; pi < pPath.length; pi++) {
          ctx.lineTo(pxX(pPath[pi].lng), pxY(pPath[pi].lat));
        }
        ctx.closePath();

        ctx.globalAlpha = 0.15;
        ctx.fillStyle = pg.color || '#2563eb';
        ctx.fill();

        ctx.globalAlpha = 0.9;
        ctx.strokeStyle = pg.color || '#2563eb';
        ctx.stroke();
      }
    }

    // 2) 선(Lines)
    var lines = data.lines || [];
    if (lines.length) {
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.globalAlpha = 0.95;

      var lastColor = '';
      var lastDashed = false;
      ctx.setLineDash([]);

      for (var l = 0; l < lines.length; l++) {
        var ln = lines[l];
        var lb = ln.bbox;
        if (lb.maxLat < tileMinLat || lb.minLat > tileMaxLat ||
            lb.maxLng < tileMinLng || lb.minLng > tileMaxLng) {
          continue;
        }
        var lPath = zoom <= 13 ? ln.lodLow : (zoom <= 16 ? ln.lodMid : ln.path);
        if (!lPath || lPath.length < 2) continue;

        var isDashed = ln.lineStyle === 'dashed';
        if (isDashed !== lastDashed) {
          ctx.setLineDash(isDashed ? [8, 6] : []);
          lastDashed = isDashed;
        }
        var col = ln.color || '#3b82f6';
        if (col !== lastColor) {
          ctx.strokeStyle = col;
          lastColor = col;
        }

        ctx.beginPath();
        ctx.moveTo(pxX(lPath[0].lng), pxY(lPath[0].lat));
        for (var li = 1; li < lPath.length; li++) {
          ctx.lineTo(pxX(lPath[li].lng), pxY(lPath[li].lat));
        }
        ctx.stroke();
      }
      if (lastDashed) ctx.setLineDash([]);
    }

    // 3) 점(Points) — 250개 초과 시 줌 14 이상에서만 표시
    var points = data.points || [];
    var showPoints = points.length > 0 && (points.length <= 250 || zoom >= 14);
    if (showPoints) {
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#ffffff';

      for (var p = 0; p < points.length; p++) {
        var pt = points[p];
        if (pt.lat < tileMinLat || pt.lat > tileMaxLat ||
            pt.lng < tileMinLng || pt.lng > tileMaxLng) {
          continue;
        }
        var x = pxX(pt.lng);
        var y = pxY(pt.lat);
        var isText = pt.type === 'text';
        var isBlock = pt.type === 'blockPoint';
        var r = isText ? 4.8 : 2.5;
        var fill = isBlock ? '#0d9488' : (isText ? '#8b5cf6' : '#facc15');

        ctx.beginPath();
        ctx.arc(x, y, r, 0, TWO_PI);
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  /**
   * 클릭/터치 좌표(latLng)에 해당하는 도형 초고속 판정 (Web Mercator 월드 픽셀 기준)
   * 우선순위: 1) 텍스트/블록 점 → 2) 선 → 3) 면
   */
  function hitTestAt(map, latLng) {
    var data = _activeData;
    if (!map || !data || !latLng) return null;

    var zoom = map.getZoom();
    if (typeof zoom !== 'number') zoom = 15;
    var worldSize = TILE_SIZE * Math.pow(2, zoom);

    var clickLat = latLng.lat();
    var clickLng = latLng.lng();
    var clickWX = lngToWorldX(clickLng, worldSize);
    var clickWY = latToWorldY(clickLat, worldSize);

    // 1) 점(text / blockPoint) 히트 테스트 (터치 반경 16px)
    var points = data.points || [];
    var showPoints = points.length > 0 && (points.length <= 250 || zoom >= 14);
    if (showPoints) {
      var bestPt = null;
      var bestPtDistSq = 16 * 16;
      for (var i = 0; i < points.length; i++) {
        var pt = points[i];
        if (pt.type !== 'text' && !(pt.type === 'blockPoint' && (pt.blockName || pt.title))) {
          continue;
        }
        var dx = clickWX - lngToWorldX(pt.lng, worldSize);
        var dy = clickWY - latToWorldY(pt.lat, worldSize);
        var dSq = dx * dx + dy * dy;
        if (dSq <= bestPtDistSq) {
          bestPtDistSq = dSq;
          bestPt = pt;
        }
      }
      if (bestPt) return { kind: 'point', item: bestPt };
    }

    // 2) 선(lines) 히트 테스트 (터치 반경 12px)
    var lines = data.lines || [];
    if (lines.length) {
      var degPerPx = 360 / worldSize;
      var padDeg = degPerPx * 24;
      var bestLine = null;
      var bestLineDistSq = 12 * 12;

      for (var l = 0; l < lines.length; l++) {
        var ln = lines[l];
        var b = ln.bbox;
        if (clickLat < b.minLat - padDeg || clickLat > b.maxLat + padDeg ||
            clickLng < b.minLng - padDeg || clickLng > b.maxLng + padDeg) {
          continue;
        }
        var path = ln.path;
        var prevX = lngToWorldX(path[0].lng, worldSize);
        var prevY = latToWorldY(path[0].lat, worldSize);
        for (var k = 1; k < path.length; k++) {
          var curX = lngToWorldX(path[k].lng, worldSize);
          var curY = latToWorldY(path[k].lat, worldSize);
          var segDistSq = distToSegmentSq(clickWX, clickWY, prevX, prevY, curX, curY);
          if (segDistSq <= bestLineDistSq) {
            bestLineDistSq = segDistSq;
            bestLine = ln;
          }
          prevX = curX;
          prevY = curY;
        }
      }
      if (bestLine) return { kind: 'line', item: bestLine };
    }

    // 3) 면(polygons) 히트 테스트
    var polygons = data.polygons || [];
    for (var g = 0; g < polygons.length; g++) {
      var pg = polygons[g];
      var pb = pg.bbox;
      if (clickLat < pb.minLat || clickLat > pb.maxLat ||
          clickLng < pb.minLng || clickLng > pb.maxLng) {
        continue;
      }
      if (isPointInPolygon(clickLat, clickLng, pg.path)) {
        return { kind: 'polygon', item: pg };
      }
    }

    return null;
  }

  function detachOverlayMapType() {
    if (_activeMap && _activeMapType && _activeMap.overlayMapTypes) {
      var overlays = _activeMap.overlayMapTypes;
      for (var i = overlays.getLength() - 1; i >= 0; i--) {
        if (overlays.getAt(i) === _activeMapType) {
          overlays.removeAt(i);
        }
      }
    }
    for (var t = 0; t < _activeTiles.length; t++) {
      var tile = _activeTiles[t];
      if (tile) {
        tile.width = 0;
        tile.height = 0;
      }
    }
    _activeTiles = [];
    _activeMapType = null;
  }

  function clear() {
    if (_mapClickListener && typeof google !== 'undefined' && google.maps && google.maps.event) {
      google.maps.event.removeListener(_mapClickListener);
    }
    _mapClickListener = null;
    detachOverlayMapType();
    _activeData = null;
    _activeMap = null;
  }

  function createTileMapType() {
    return {
      tileSize: new google.maps.Size(TILE_SIZE, TILE_SIZE),
      maxZoom: 22,
      minZoom: 0,
      name: 'KML_CANVAS_TILES',
      getTile: function (coord, zoom, ownerDocument) {
        var canvas = ownerDocument.createElement('canvas');
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.round(TILE_SIZE * dpr);
        canvas.height = Math.round(TILE_SIZE * dpr);
        canvas.style.width = TILE_SIZE + 'px';
        canvas.style.height = TILE_SIZE + 'px';
        canvas.style.pointerEvents = 'none';
        canvas.style.display = 'block';
        canvas.__dpr = dpr;
        canvas.__tileInfo = { x: coord.x, y: coord.y, zoom: zoom };

        drawTileCanvas(canvas, coord.x, coord.y, zoom);
        _activeTiles.push(canvas);
        return canvas;
      },
      releaseTile: function (tile) {
        if (!tile) return;
        var idx = _activeTiles.indexOf(tile);
        if (idx !== -1) {
          _activeTiles.splice(idx, 1);
        }
        // 화면 밖으로 나간 타일의 그래픽 메모리 즉시 해제
        tile.width = 0;
        tile.height = 0;
      }
    };
  }

  function renderShapes(map, shapes, callbacks, generationCheck) {
    clear();
    if (!map || !window.google || !google.maps || !shapes) return;

    preprocessShapesAsync(shapes).then(function (processed) {
      if (typeof generationCheck === 'function' && !generationCheck()) return;

      _activeMap = map;
      _activeData = processed;
      _activeMapType = createTileMapType();
      map.overlayMapTypes.push(_activeMapType);

      // 지도 클릭 시 KML 도형(점·선·면) 초고속 판정
      _mapClickListener = google.maps.event.addListener(map, 'click', function (event) {
        if (!_activeData || !event || !event.latLng) return;
        var st = MWMAP._state || {};
        if (st.isManualRouteMode || st.isMeasureMode) return;
        if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
          window.MWMAP._skipOverlayClickOnce = false;
          return;
        }
        var hit = hitTestAt(map, event.latLng);
        if (!hit) return;

        // 도형 클릭으로 새 InfoWindow가 열릴 때, 동일 클릭의 닫기 리스너가 방금 연 창을 닫지 않도록 방지
        window.MWMAP._skipMapClickCloseOnce = true;
        setTimeout(function () { window.MWMAP._skipMapClickCloseOnce = false; }, 0);

        if (hit.kind === 'point' && callbacks && typeof callbacks.onPointClick === 'function') {
          callbacks.onPointClick(hit.item, event);
        } else if (hit.kind === 'line' && callbacks && typeof callbacks.onLineClick === 'function') {
          callbacks.onLineClick(hit.item, event);
        } else if (hit.kind === 'polygon' && callbacks && typeof callbacks.onPolygonClick === 'function') {
          callbacks.onPolygonClick(hit.item, event);
        }
      });
    });
  }

  /**
   * 선 색상·점선 변경 시 현재 화면의 활성 타일들을 깜빡임 없이 즉시 자동 재그리기
   */
  function updateLineStyle(lineIdx, color, lineStyle) {
    var lines = _activeData && _activeData.lines;
    if (!lines) return;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].idx === lineIdx) {
        lines[i].color = color || '#3b82f6';
        lines[i].lineStyle = lineStyle || 'solid';
        break;
      }
    }
    for (var t = 0; t < _activeTiles.length; t++) {
      var tile = _activeTiles[t];
      if (tile && tile.__tileInfo) {
        drawTileCanvas(tile, tile.__tileInfo.x, tile.__tileInfo.y, tile.__tileInfo.zoom);
      }
    }
  }

  MWMAP.canvasOverlay = {
    clear: clear,
    renderShapes: renderShapes,
    updateLineStyle: updateLineStyle
  };
})(window.MWMAP);
