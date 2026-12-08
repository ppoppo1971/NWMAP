'use strict';

/**
 * 초고속 단일 캔버스(Canvas) KML 도면 오버레이 모듈
 * - 수백~수천 개의 개별 Google Maps Polyline/Polygon/Marker 대신
 *   투명한 <canvas> 1장에 화면 안에 보이는 도면만 GPU 합성으로 한 번에 렌더링합니다.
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
        console.warn('[CanvasOverlay] 백그라운드 워커 비활성화(로컬 폴백 전환):', err && err.message ? err.message : err);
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

  // ---- 기하 유틸 (클릭 판정용) ----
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

  // ---- 단일 캔버스 오버레이 클래스 ----
  var _activeOverlay = null;
  var _mapClickListener = null;
  var _mapDragListener = null;
  var _mapIdleListener = null;

  function createOverlayInstance(map) {
    function KmlCanvasOverlay() {
      this._canvas = null;
      this._ctx = null;
      this._data = { points: [], lines: [], polygons: [] };
      this._rafId = null;
      this._callbacks = {};
      this._lastWidth = 0;
      this._lastHeight = 0;
      this._lastDpr = 1;
    }

    KmlCanvasOverlay.prototype = new google.maps.OverlayView();

    KmlCanvasOverlay.prototype.onAdd = function () {
      var canvas = document.createElement('canvas');
      canvas.style.position = 'absolute';
      canvas.style.pointerEvents = 'none';
      canvas.style.top = '0';
      canvas.style.left = '0';
      canvas.style.willChange = 'transform';
      this._canvas = canvas;
      this._ctx = canvas.getContext('2d');
      var panes = this.getPanes();
      if (panes && panes.overlayLayer) {
        panes.overlayLayer.appendChild(canvas);
      }
    };

    KmlCanvasOverlay.prototype.onRemove = function () {
      if (this._rafId) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
      if (this._canvas && this._canvas.parentNode) {
        this._canvas.parentNode.removeChild(this._canvas);
      }
      this._canvas = null;
      this._ctx = null;
    };

    KmlCanvasOverlay.prototype.setData = function (data, callbacks) {
      this._data = data || { points: [], lines: [], polygons: [] };
      this._callbacks = callbacks || {};
      this.scheduleDraw();
    };

    KmlCanvasOverlay.prototype.updateLineStyle = function (lineIdx, color, lineStyle) {
      var lines = this._data && this._data.lines;
      if (!lines) return;
      for (var i = 0; i < lines.length; i++) {
        if (lines[i].idx === lineIdx) {
          lines[i].color = color || '#3b82f6';
          lines[i].lineStyle = lineStyle || 'solid';
          break;
        }
      }
      this.scheduleDraw();
    };

    KmlCanvasOverlay.prototype.scheduleDraw = function () {
      var self = this;
      if (self._rafId) return;
      self._rafId = requestAnimationFrame(function () {
        self._rafId = null;
        self._renderCanvas();
      });
    };

    KmlCanvasOverlay.prototype.draw = function () {
      this.scheduleDraw();
    };

    KmlCanvasOverlay.prototype._renderCanvas = function () {
      var canvas = this._canvas;
      var ctx = this._ctx;
      var m = this.getMap();
      var projection = this.getProjection();
      if (!canvas || !ctx || !m || !projection) return;

      var mapDiv = m.getDiv();
      if (!mapDiv) return;
      var width = mapDiv.clientWidth || 0;
      var height = mapDiv.clientHeight || 0;
      if (!width || !height) return;

      var bounds = m.getBounds();
      if (!bounds) return;

      // 저사양 고DPI 모바일 기기의 메모리·픽셀 부하 방지를 위해 최대 DPR을 2로 제한
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (this._lastWidth !== width || this._lastHeight !== height || this._lastDpr !== dpr) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        canvas.style.width = width + 'px';
        canvas.style.height = height + 'px';
        this._lastWidth = width;
        this._lastHeight = height;
        this._lastDpr = dpr;
      }

      // 캔버스 원점을 현재 화면 좌상단(DivPixel)에 정확히 정렬
      var sw = bounds.getSouthWest();
      var ne = bounds.getNorthEast();
      var topLeftLatLng = new google.maps.LatLng(ne.lat(), sw.lng());
      var topLeftPx = projection.fromLatLngToDivPixel(topLeftLatLng);
      if (!topLeftPx) return;

      var offsetX = Math.round(topLeftPx.x);
      var offsetY = Math.round(topLeftPx.y);
      canvas.style.transform = 'translate3d(' + offsetX + 'px,' + offsetY + 'px,0)';

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      var data = this._data;
      if (!data) return;

      var zoom = m.getZoom();
      if (typeof zoom !== 'number') zoom = 15;

      // 화면 영역(약 15% 여유 패딩 포함) — 화면 밖 도형 즉시 스킵(뷰포트 컬링)
      var latPad = (ne.lat() - sw.lat()) * 0.15;
      var lngPad = (ne.lng() - sw.lng()) * 0.15;
      var viewMinLat = sw.lat() - latPad;
      var viewMaxLat = ne.lat() + latPad;
      var viewMinLng = sw.lng() - lngPad;
      var viewMaxLng = ne.lng() + lngPad;

      // Web Mercator 초고속 투영: LatLng 객체 생성 없이 수학 공식으로 직접 픽셀 계산
      var scale = Math.pow(2, zoom);
      var worldSize = 256 * scale;
      var center = m.getCenter();
      if (!center) return;
      var centerPx = projection.fromLatLngToDivPixel(center);
      var centerWorldX = (center.lng() + 180) / 360 * worldSize;
      var sinCenter = Math.sin(center.lat() * Math.PI / 180);
      var centerWorldY = (0.5 - Math.log((1 + sinCenter) / (1 - sinCenter)) / (4 * Math.PI)) * worldSize;
      var baseShiftX = centerPx.x - offsetX - centerWorldX;
      var baseShiftY = centerPx.y - offsetY - centerWorldY;
      var DEG2RAD = Math.PI / 180;
      var INV_4PI = 1 / (4 * Math.PI);

      function projectX(lng) {
        return (lng + 180) / 360 * worldSize + baseShiftX;
      }
      function projectY(lat) {
        var s = Math.sin(lat * DEG2RAD);
        if (s > 0.9999) s = 0.9999;
        else if (s < -0.9999) s = -0.9999;
        return (0.5 - Math.log((1 + s) / (1 - s)) * INV_4PI) * worldSize + baseShiftY;
      }

      // 1) 면(Polygons) 그리기
      var polygons = data.polygons || [];
      if (polygons.length) {
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.setLineDash([]);
        for (var g = 0; g < polygons.length; g++) {
          var pg = polygons[g];
          var pb = pg.bbox;
          if (pb.maxLat < viewMinLat || pb.minLat > viewMaxLat ||
              pb.maxLng < viewMinLng || pb.minLng > viewMaxLng) {
            continue;
          }
          var pPath = zoom <= 13 ? pg.lodLow : (zoom <= 16 ? pg.lodMid : pg.path);
          if (!pPath || pPath.length < 3) continue;

          ctx.beginPath();
          ctx.moveTo(projectX(pPath[0].lng), projectY(pPath[0].lat));
          for (var pi = 1; pi < pPath.length; pi++) {
            ctx.lineTo(projectX(pPath[pi].lng), projectY(pPath[pi].lat));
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

      // 2) 선(Lines) 그리기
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
          if (lb.maxLat < viewMinLat || lb.minLat > viewMaxLat ||
              lb.maxLng < viewMinLng || lb.minLng > viewMaxLng) {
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
          ctx.moveTo(projectX(lPath[0].lng), projectY(lPath[0].lat));
          for (var li = 1; li < lPath.length; li++) {
            ctx.lineTo(projectX(lPath[li].lng), projectY(lPath[li].lat));
          }
          ctx.stroke();
        }
        if (lastDashed) ctx.setLineDash([]);
      }

      // 3) 점(Points) 그리기 (250개 초과 시 줌 14 이상에서만 표시)
      var points = data.points || [];
      var showPoints = points.length > 0 && (points.length <= 250 || zoom >= 14);
      if (showPoints) {
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#ffffff';
        var TWO_PI = Math.PI * 2;

        for (var p = 0; p < points.length; p++) {
          var pt = points[p];
          if (pt.lat < viewMinLat || pt.lat > viewMaxLat ||
              pt.lng < viewMinLng || pt.lng > viewMaxLng) {
            continue;
          }
          var x = projectX(pt.lng);
          var y = projectY(pt.lat);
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
    };

    /**
     * 클릭/터치 좌표(latLng)에 해당하는 도형 초고속 판정
     * 우선순위: 1) 텍스트/블록 점 → 2) 선 → 3) 면
     */
    KmlCanvasOverlay.prototype.hitTest = function (latLng) {
      var m = this.getMap();
      var projection = this.getProjection();
      var data = this._data;
      if (!m || !projection || !data || !latLng) return null;

      var zoom = m.getZoom();
      if (typeof zoom !== 'number') zoom = 15;
      var clickPx = projection.fromLatLngToDivPixel(latLng);
      if (!clickPx) return null;

      var clickLat = latLng.lat();
      var clickLng = latLng.lng();

      var scale = Math.pow(2, zoom);
      var worldSize = 256 * scale;
      var center = m.getCenter();
      if (!center) return null;
      var centerPx = projection.fromLatLngToDivPixel(center);
      var centerWorldX = (center.lng() + 180) / 360 * worldSize;
      var sinCenter = Math.sin(center.lat() * Math.PI / 180);
      var centerWorldY = (0.5 - Math.log((1 + sinCenter) / (1 - sinCenter)) / (4 * Math.PI)) * worldSize;
      var shiftX = centerPx.x - centerWorldX;
      var shiftY = centerPx.y - centerWorldY;
      var DEG2RAD = Math.PI / 180;
      var INV_4PI = 1 / (4 * Math.PI);

      function toDivX(lng) { return (lng + 180) / 360 * worldSize + shiftX; }
      function toDivY(lat) {
        var s = Math.sin(lat * DEG2RAD);
        if (s > 0.9999) s = 0.9999;
        else if (s < -0.9999) s = -0.9999;
        return (0.5 - Math.log((1 + s) / (1 - s)) * INV_4PI) * worldSize + shiftY;
      }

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
          var px = toDivX(pt.lng);
          var py = toDivY(pt.lat);
          var dx = clickPx.x - px;
          var dy = clickPx.y - py;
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
        // 클릭 지점 주변 여유 위경도(약 20px)로 BBox 1차 필터링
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
          var prevX = toDivX(path[0].lng);
          var prevY = toDivY(path[0].lat);
          for (var k = 1; k < path.length; k++) {
            var curX = toDivX(path[k].lng);
            var curY = toDivY(path[k].lat);
            var segDistSq = distToSegmentSq(clickPx.x, clickPx.y, prevX, prevY, curX, curY);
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
    };

    var inst = new KmlCanvasOverlay();
    inst.setMap(map);
    return inst;
  }

  function clear() {
    if (_mapClickListener && typeof google !== 'undefined' && google.maps && google.maps.event) {
      google.maps.event.removeListener(_mapClickListener);
    }
    _mapClickListener = null;
    if (_mapDragListener && typeof google !== 'undefined' && google.maps && google.maps.event) {
      google.maps.event.removeListener(_mapDragListener);
    }
    _mapDragListener = null;
    if (_mapIdleListener && typeof google !== 'undefined' && google.maps && google.maps.event) {
      google.maps.event.removeListener(_mapIdleListener);
    }
    _mapIdleListener = null;
    if (_activeOverlay) {
      _activeOverlay.setMap(null);
      _activeOverlay = null;
    }
  }

  function renderShapes(map, shapes, callbacks, generationCheck) {
    clear();
    if (!map || !window.google || !google.maps || !shapes) return;

    preprocessShapesAsync(shapes).then(function (processed) {
      if (typeof generationCheck === 'function' && !generationCheck()) return;

      _activeOverlay = createOverlayInstance(map);
      _activeOverlay.setData(processed, callbacks);

      // 드래그·이동·줌 완료 시 캔버스 위치 동기화
      _mapDragListener = google.maps.event.addListener(map, 'bounds_changed', function () {
        if (_activeOverlay) _activeOverlay.scheduleDraw();
      });
      _mapIdleListener = google.maps.event.addListener(map, 'idle', function () {
        if (_activeOverlay) _activeOverlay.scheduleDraw();
      });

      // 지도 클릭 시 캔버스 위 KML 도형(점·선·면) 판정
      _mapClickListener = google.maps.event.addListener(map, 'click', function (event) {
        if (!_activeOverlay || !event || !event.latLng) return;
        var st = MWMAP._state || {};
        if (st.isManualRouteMode || st.isMeasureMode) return;
        if (window.MWMAP && window.MWMAP._skipOverlayClickOnce) {
          window.MWMAP._skipOverlayClickOnce = false;
          return;
        }
        var hit = _activeOverlay.hitTest(event.latLng);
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

  function updateLineStyle(lineIdx, color, lineStyle) {
    if (_activeOverlay && typeof _activeOverlay.updateLineStyle === 'function') {
      _activeOverlay.updateLineStyle(lineIdx, color, lineStyle);
    }
  }

  MWMAP.canvasOverlay = {
    clear: clear,
    renderShapes: renderShapes,
    updateLineStyle: updateLineStyle
  };
})(window.MWMAP);
