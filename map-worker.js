'use strict';

/**
 * 백그라운드 도면 전처리 워커 (Web Worker)
 * - 메인 화면(UI/지도 터치)을 멈추지 않고 뒤에서 대용량 KML 도면의
 *   경계 상자(BBox) 계산과 줌 단계별 선 단순화(Douglas-Peucker LOD)를 수행합니다.
 */

function sqSegDist(p, a, b) {
  var x = a.lng;
  var y = a.lat;
  var dx = b.lng - x;
  var dy = b.lat - y;

  if (dx !== 0 || dy !== 0) {
    var t = ((p.lng - x) * dx + (p.lat - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = b.lng;
      y = b.lat;
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }
  dx = p.lng - x;
  dy = p.lat - y;
  return dx * dx + dy * dy;
}

/**
 * Douglas-Peucker 선 단순화 (반복 스택 방식 — 재귀 호출 한도 초과 방지)
 */
function simplifyPath(points, tolerance) {
  if (!Array.isArray(points) || points.length <= 2) return points || [];
  var sqTol = tolerance * tolerance;
  var len = points.length;
  var markers = new Uint8Array(len);
  markers[0] = 1;
  markers[len - 1] = 1;

  var stack = [[0, len - 1]];
  while (stack.length) {
    var range = stack.pop();
    var first = range[0];
    var last = range[1];
    var maxSqDist = 0;
    var index = -1;

    for (var i = first + 1; i < last; i++) {
      var sqDist = sqSegDist(points[i], points[first], points[last]);
      if (sqDist > maxSqDist) {
        index = i;
        maxSqDist = sqDist;
      }
    }

    if (maxSqDist > sqTol && index !== -1) {
      markers[index] = 1;
      stack.push([first, index]);
      stack.push([index, last]);
    }
  }

  var result = [];
  for (var j = 0; j < len; j++) {
    if (markers[j]) result.push(points[j]);
  }
  return result.length >= 2 ? result : [points[0], points[len - 1]];
}

function computePathBBox(path) {
  var minLat = Infinity;
  var maxLat = -Infinity;
  var minLng = Infinity;
  var maxLng = -Infinity;
  for (var i = 0; i < path.length; i++) {
    var p = path[i];
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  return {
    minLat: minLat,
    maxLat: maxLat,
    minLng: minLng,
    maxLng: maxLng
  };
}

function preprocessShapes(shapes) {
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

    var bbox = computePathBBox(cleanPath);
    var lodMid = cleanPath.length > 6 ? simplifyPath(cleanPath, 0.00003) : cleanPath;
    var lodLow = cleanPath.length > 6 ? simplifyPath(cleanPath, 0.00015) : cleanPath;

    lines.push({
      idx: l,
      title: ln.title || ln.name || '',
      color: ln.color || '#3b82f6',
      lineStyle: ln.lineStyle || 'solid',
      bbox: bbox,
      path: cleanPath,
      lodMid: lodMid,
      lodLow: lodLow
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

    var pBBox = computePathBBox(cleanPoly);
    var pLodMid = cleanPoly.length > 8 ? simplifyPath(cleanPoly, 0.00003) : cleanPoly;
    var pLodLow = cleanPoly.length > 8 ? simplifyPath(cleanPoly, 0.00015) : cleanPoly;

    polygons.push({
      idx: g,
      title: pg.title || '',
      color: pg.color || '#2563eb',
      bbox: pBBox,
      path: cleanPoly,
      lodMid: pLodMid,
      lodLow: pLodLow
    });
  }

  return {
    points: points,
    lines: lines,
    polygons: polygons
  };
}

self.onmessage = function (e) {
  var msg = e && e.data ? e.data : {};
  if (msg.type === 'PREPROCESS_KML') {
    try {
      var processed = preprocessShapes(msg.shapes);
      self.postMessage({
        type: 'PREPROCESS_KML_DONE',
        jobId: msg.jobId,
        data: processed
      });
    } catch (err) {
      self.postMessage({
        type: 'PREPROCESS_KML_ERROR',
        jobId: msg.jobId,
        error: err && err.message ? err.message : String(err)
      });
    }
  }
};
