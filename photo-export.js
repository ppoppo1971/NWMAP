/**
 * photo-export.js - NWMAP 사진/마커 내보내기 모듈 (AutoCAD용)
 * 
 * 워크플로우:
 * 1. 사이드패널 "사진내보내기" 버튼 클릭
 * 2. 좌표계 선택 모달 (EPSG:5185~5188)
 * 3. Firestore에서 현재 선택된 현장의 사진+마커 수집
 * 4. proj4js로 WGS84 → 선택 좌표계 변환
 * 5. 메타데이터 JSON + 사진 JPEG + NInsertPhotos.lsp → ZIP 다운로드
 */
(function (MWMAP) {
  'use strict';

  // ============================================================
  // proj4 좌표계 정의 (한국 2000 TM)
  // ============================================================
  function initProj4Defs() {
    if (typeof proj4 === 'undefined') {
      console.error('[photo-export] proj4js 라이브러리가 로드되지 않았습니다.');
      return false;
    }
    proj4.defs('EPSG:5185', '+proj=tmerc +lat_0=38 +lon_0=125 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5186', '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5187', '+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5188', '+proj=tmerc +lat_0=38 +lon_0=131 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    return true;
  }

  // ============================================================
  // 좌표계 선택 모달
  // ============================================================
  function showCrsSelectModal() {
    var overlay = document.getElementById('crs-select-overlay');
    if (overlay) overlay.classList.add('show');
  }

  function hideCrsSelectModal() {
    var overlay = document.getElementById('crs-select-overlay');
    if (overlay) overlay.classList.remove('show');
  }

  // AutoLISP JSON 파서 안전 문자열 변환 (큰따옴표, 대괄호, 줄바꿈 치환)
  function sanitizeLspText(str) {
    if (!str) return '';
    return String(str)
      .replace(/[\r\n]+/g, ' ')
      .replace(/"/g, "'")
      .replace(/\[/g, '(')
      .replace(/\]/g, ')')
      .trim();
  }

  // ============================================================
  // Base64 문자열 정제 및 로컬 날짜 키(YYYY-MM-DD) 추출
  // ============================================================
  function extractPureBase64(base64Str) {
    if (!base64Str) return '';
    var commaIdx = base64Str.indexOf(',');
    return commaIdx >= 0 ? base64Str.slice(commaIdx + 1) : base64Str;
  }

  function formatLocalDateKey(dt) {
    if (!dt || isNaN(dt.getTime())) return '';
    var y = dt.getFullYear();
    var m = String(dt.getMonth() + 1).padStart(2, '0');
    var d = String(dt.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }

  function normalizeCreatedAtIso(rawCreatedAt) {
    if (!rawCreatedAt) return '';
    if (typeof rawCreatedAt === 'string') return rawCreatedAt;
    if (typeof rawCreatedAt.toDate === 'function') {
      try { return rawCreatedAt.toDate().toISOString(); } catch (e) {}
    }
    if (typeof rawCreatedAt.seconds === 'number') {
      try { return new Date(rawCreatedAt.seconds * 1000).toISOString(); } catch (e) {}
    }
    return '';
  }

  function resolveItemDateKey(rawCreatedAt, idStr) {
    var iso = normalizeCreatedAtIso(rawCreatedAt);
    if (iso) {
      var parsed = new Date(iso);
      var k = formatLocalDateKey(parsed);
      if (k) return k;
      var m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) return m[1];
    }
    if (idStr) {
      var idMatch = String(idStr).match(/photo_(\d{13})/);
      if (idMatch) {
        var ms = parseInt(idMatch[1], 10);
        if (!isNaN(ms)) {
          var k2 = formatLocalDateKey(new Date(ms));
          if (k2) return k2;
        }
      }
    }
    return '날짜없음';
  }

  // ============================================================
  // Firestore 및 로컬 내부메모리에서 사진/마커 데이터 통합 수집
  // ============================================================
  function collectSiteData(siteId) {
    return new Promise(function (resolve, reject) {
      var localPromise = (MWMAP.localFs && typeof MWMAP.localFs.getLocalMarkersForSite === 'function')
        ? MWMAP.localFs.getLocalMarkersForSite(siteId).catch(function () { return []; })
        : Promise.resolve([]);

      var firestorePromise;
      if (window.firestore && window.db) {
        var fs = window.firestore;
        var siteRef = fs.doc(window.db, 'users', 'currentUser', 'schedules', siteId);
        var photosColRef = fs.collection(window.db, 'users', 'currentUser', 'schedules', siteId, 'photos');
        firestorePromise = Promise.all([
          fs.getDoc(siteRef),
          fs.getDocs(photosColRef)
        ]);
      } else {
        firestorePromise = Promise.resolve([null, null]);
      }

      Promise.all([firestorePromise, localPromise]).then(function (allResults) {
        var results = allResults[0] || [null, null];
        var localList = allResults[1] || [];
        var siteSnap = results[0];
        var photosSnap = results[1];

        var siteName = (MWMAP.sites && typeof MWMAP.sites.getSiteTitle === 'function')
          ? MWMAP.sites.getSiteTitle(siteId)
          : '현장';
        if (siteSnap && siteSnap.exists && siteSnap.exists()) {
          var siteData = siteSnap.data() || {};
          siteName = siteData.title || siteData.name || siteName || siteId;
        }

        var photos = [];
        var markers = [];

        if (photosSnap && photosSnap.docs) {
          photosSnap.docs.forEach(function (doc) {
            var d = doc.data();
            if (!d || typeof d.lat !== 'number' || typeof d.lng !== 'number') return;

            var createdIso = normalizeCreatedAtIso(d.createdAt);
            var dateKey = resolveItemDateKey(d.createdAt, doc.id);

            if (d.isPhoto && d.base64Data) {
              photos.push({
                id: doc.id,
                lat: d.lat,
                lng: d.lng,
                title: d.title || '',
                description: d.description || '',
                base64Data: d.base64Data,
                createdAt: createdIso,
                date: dateKey,
                isLocalFs: false
              });
            } else if (!d.isPhoto) {
              markers.push({
                id: doc.id,
                lat: d.lat,
                lng: d.lng,
                title: d.title || '',
                description: d.description || '',
                createdAt: createdIso,
                date: dateKey
              });
            }
          });
        }

        // 로컬 내부메모리 사진 병합 (base64Data 또는 경량 메타데이터 모두 지원)
        if (Array.isArray(localList)) {
          localList.forEach(function (item) {
            if (!item || typeof item.lat !== 'number' || typeof item.lng !== 'number') return;
            if (item.isPhoto && (item.base64Data || item.fileName)) {
              var localIso = normalizeCreatedAtIso(item.createdAt);
              var localDateKey = resolveItemDateKey(item.createdAt, item.id);
              photos.push({
                id: item.id,
                lat: item.lat,
                lng: item.lng,
                title: item.title || '',
                description: item.description || '',
                base64Data: item.base64Data || null,
                fileName: item.fileName || '',
                createdAt: localIso,
                date: localDateKey,
                isLocalFs: true,
                siteId: item.siteId || siteId,
                siteName: item.siteName || siteName
              });
            }
          });
        }

        resolve({
          siteId: siteId,
          siteName: siteName,
          photos: photos,
          markers: markers
        });
      }).catch(reject);
    });
  }

  // ============================================================
  // NInsertPhotos.lsp 내용 (NDMAP 표준 적용 초고속 O(N) 폴백 리습)
  // ============================================================
  function getLspContent() {
    return [
      ';;; ====================================================================',
      ';;; NInsertPhotos.lsp - WOORIMAP 초고속 사진/텍스트 삽입 (폴백용)',
      ';;; 권장: AutoCAD [WOORI -> 공통 -> 현장사진 전개 (WMPHOTO)] 사용 시 더욱 빠릅니다.',
      ';;; ====================================================================',
      '',
      '(defun C:NINSERTPHOTOS (/ dwgPrefix jsonPath fp lineStr lineBuf accStr chunkBuf',
      '                          chunkList jsonStr photoArr textArr photoObjs textObjs',
      '                          objStr fName px py memoStr photoPath needNegY',
      '                          txtX txtY txtStr txtLay okCnt errCnt tStart tEnd',
      '                          photoDir acadApp acadDoc mSpace layersCol txtStyle',
      '                          todayStr photoLay txtLay imgScale txtH oldEcho oldDyn',
      '                          oldClayer oldErr unlockedLayers layObj itemVal)',
      '',
      '  (vl-load-com)',
      '',
      '  (defun _nJoinLines (strList / subBuf subCnt outChunks)',
      '    (setq subBuf "" subCnt 0 outChunks nil)',
      '    (foreach itemVal strList',
      '      (setq subBuf (strcat subBuf itemVal))',
      '      (setq subCnt (1+ subCnt))',
      '      (if (>= subCnt 64)',
      '        (progn',
      '          (setq outChunks (cons subBuf outChunks))',
      '          (setq subBuf "" subCnt 0)',
      '        )',
      '      )',
      '    )',
      '    (if (> (strlen subBuf) 0)',
      '      (setq outChunks (cons subBuf outChunks))',
      '    )',
      '    (apply (function strcat) (reverse outChunks))',
      '  )',
      '',
      '  (defun _nEnsureLayer (layName / newLay)',
      '    (if (and layName (/= layName "") (not (vl-string-search "|" layName)))',
      '      (progn',
      '        (if (vl-catch-all-error-p',
      '              (setq newLay (vl-catch-all-apply (function vla-Item) (list layersCol layName))))',
      '          (setq newLay (vla-Add layersCol layName))',
      '          (if (= (vla-get-Lock newLay) :vlax-true)',
      '            (progn',
      '              (vla-put-Lock newLay :vlax-false)',
      '              (setq unlockedLayers (cons newLay unlockedLayers))',
      '            )',
      '          )',
      '        )',
      '      )',
      '    )',
      '  )',
      '',
      '  (defun _restoreSys ()',
      '    (foreach layObj unlockedLayers',
      '      (vl-catch-all-apply (function vla-put-Lock) (list layObj :vlax-true))',
      '    )',
      '    (setq unlockedLayers nil)',
      '    (if oldClayer (vl-catch-all-apply (function setvar) (list "CLAYER" oldClayer)))',
      '    (if oldEcho (setvar "CMDECHO" oldEcho))',
      '    (if oldDyn (setvar "DYNPROMPT" oldDyn))',
      '    (if acadDoc (vl-catch-all-apply (function vla-EndUndoMark) (list acadDoc)))',
      '    (if oldErr (setq *error* oldErr))',
      '  )',
      '',
      '  (setq oldEcho (getvar "CMDECHO"))',
      '  (setq oldDyn (getvar "DYNPROMPT"))',
      '  (setq oldClayer (getvar "CLAYER"))',
      '  (setq oldErr *error*)',
      '  (setq unlockedLayers nil)',
      '  (setvar "CMDECHO" 0)',
      '  (if (and oldDyn (= oldDyn 0)) (setvar "DYNPROMPT" 1))',
      '',
      '  (defun *error* (errMsg)',
      '    (_restoreSys)',
      '    (if (and errMsg (not (vl-string-search "Function cancelled" errMsg))',
      '                    (not (vl-string-search "quit / exit abort" errMsg)))',
      '      (princ (strcat "\\n[NINSERTPHOTOS 오류] " errMsg))',
      '      (princ "\\n[NINSERTPHOTOS] 작업이 취소되었습니다.")',
      '    )',
      '    (princ)',
      '  )',
      '',
      '  (setq acadApp (vlax-get-acad-object))',
      '  (setq acadDoc (vla-get-ActiveDocument acadApp))',
      '  (setq mSpace (vla-get-ModelSpace acadDoc))',
      '  (setq layersCol (vla-get-Layers acadDoc))',
      '',
      '  (setq todayStr (substr (rtos (getvar "CDATE") 2 0) 3 6))',
      '  (setq photoLay (strcat "IM_" todayStr "_현장"))',
      '  (setq txtLay "사진메모_현장")',
      '  (setq imgScale 1.0)',
      '  (setq txtH 0.3)',
      '',
      '  (prompt (strcat "\\n[NINSERTPHOTOS 참고] 기본 규격: 사진 " photoLay " (폭 1.0), 문자 " txtLay " (높이 0.3)"))',
      '  (setq dwgPrefix (getvar "DWGPREFIX"))',
      '  (setq jsonPath (getfiled "WOORIMAP 메타데이터 JSON 파일 선택" dwgPrefix "json" 0))',
      '  (if (or (not jsonPath) (not (findfile jsonPath)))',
      '    (progn',
      '      (_restoreSys)',
      '      (princ "\\n파일 선택이 취소되었거나 파일을 찾을 수 없습니다.")',
      '      (princ)',
      '    )',
      '    (progn',
      '      (setq tStart (getvar "MILLISECS"))',
      '      (setq photoDir (strcat (vl-filename-directory jsonPath) "\\\\"))',
      '      (setq fp (open jsonPath "r"))',
      '      (if (not fp)',
      '        (progn (_restoreSys) (princ "\\nJSON 파일을 열 수 없습니다.") (princ))',
      '        (progn',
      '          (setq lineBuf nil)',
      '          (while (setq lineStr (read-line fp))',
      '            (setq lineBuf (cons lineStr lineBuf))',
      '          )',
      '          (close fp)',
      '          (setq jsonStr (_nJoinLines (reverse lineBuf)))',
      '          (setq lineBuf nil)',
      '',
      '          (setq photoArr (n-extract-array jsonStr "\\"photos\\""))',
      '          (setq textArr (n-extract-array jsonStr "\\"texts\\""))',
      '          (setq photoObjs (n-split-objects photoArr))',
      '          (setq textObjs (n-split-objects textArr))',
      '',
      '          (if (and (= (length photoObjs) 0) (= (length textObjs) 0))',
      '            (progn (_restoreSys) (princ "\\n삽입할 사진이나 문자 데이터가 없습니다.") (princ))',
      '            (progn',
      '              (vla-StartUndoMark acadDoc)',
      '              (_nEnsureLayer photoLay)',
      '              (_nEnsureLayer txtLay)',
      '              (setq txtStyle (getvar "TEXTSTYLE"))',
      '              (setq okCnt 0 errCnt 0)',
      '              (setq needNegY (n-detect-neg-y photoObjs textObjs))',
      '',
      '              (if (> (length photoObjs) 0)',
      '                (progn',
      '                  (setvar "CLAYER" photoLay)',
      '                  (foreach objStr photoObjs',
      '                    (setq fName (n-obj-get-str objStr "fileName"))',
      '                    (setq px (atof (n-obj-get-num objStr "x")))',
      '                    (setq py (atof (n-obj-get-num objStr "y")))',
      '                    (if needNegY (setq py (- py)))',
      '                    (setq memoStr (n-obj-get-str objStr "memo"))',
      '                    (setq photoPath (strcat photoDir fName))',
      '                    (if (and (/= fName "") (findfile photoPath))',
      '                      (progn',
      '                        (if (vl-catch-all-error-p',
      '                              (vl-catch-all-apply (function vla-AddRaster)',
      '                                (list mSpace photoPath (vlax-3D-point px py 0.0) imgScale 0.0)))',
      '                          (setq errCnt (1+ errCnt))',
      '                          (setq okCnt (1+ okCnt))',
      '                        )',
      '                      )',
      '                      (if (/= fName "") (setq errCnt (1+ errCnt)))',
      '                    )',
      '                    (if (and memoStr (/= (vl-string-trim " \\t\\n\\r" memoStr) "")',
      '                             (/= memoStr "시설물 조사") (/= memoStr "시설물조사"))',
      '                      (progn',
      '                        (entmakex (list (cons 0 "TEXT") (cons 8 txtLay)',
      '                                        (cons 10 (list px py 0.0)) (cons 40 txtH)',
      '                                        (cons 1 memoStr) (cons 50 0.0) (cons 7 txtStyle)))',
      '                        (setq okCnt (1+ okCnt))',
      '                      )',
      '                    )',
      '                  )',
      '                )',
      '              )',
      '',
      '              (foreach objStr textObjs',
      '                (setq txtX (atof (n-obj-get-num objStr "x")))',
      '                (setq txtY (atof (n-obj-get-num objStr "y")))',
      '                (if needNegY (setq txtY (- txtY)))',
      '                (setq txtStr (n-obj-get-str objStr "text"))',
      '                (setq layName (n-obj-get-str objStr "layer"))',
      '                (if (= layName "") (setq layName txtLay))',
      '                (if (not (vl-string-search "_현장" layName)) (setq layName (strcat layName "_현장")))',
      '                (_nEnsureLayer layName)',
      '                (if (and txtStr (/= txtStr ""))',
      '                  (progn',
      '                    (entmakex (list (cons 0 "TEXT") (cons 8 layName)',
      '                                    (cons 10 (list txtX txtY 0.0)) (cons 40 txtH)',
      '                                    (cons 1 txtStr) (cons 50 0.0) (cons 7 txtStyle)))',
      '                    (setq okCnt (1+ okCnt))',
      '                  )',
      '                )',
      '              )',
      '',
      '              (setq tEnd (getvar "MILLISECS"))',
      '              (_restoreSys)',
      '              (princ (strcat "\\n[NINSERTPHOTOS] 완료: " (itoa okCnt) "건 삽입, 실패 " (itoa errCnt) "건, 소요 " (itoa (- tEnd tStart)) "ms"))',
      '              (princ)',
      '            )',
      '          )',
      '        )',
      '      )',
      '    )',
      '  )',
      ')',
      '',
      '(defun n-extract-array (srcStr arrKey / keyPos startPos depth idx lenVal ch inStrFlag escFlag)',
      '  (setq keyPos (vl-string-search arrKey srcStr))',
      '  (if (not keyPos)',
      '    ""',
      '    (progn',
      '      (setq startPos (vl-string-search "[" srcStr keyPos))',
      '      (if (not startPos)',
      '        ""',
      '        (progn',
      '          (setq depth 1 idx (+ startPos 2) lenVal (strlen srcStr) inStrFlag nil escFlag nil)',
      '          (while (and (<= idx lenVal) (> depth 0))',
      '            (setq ch (substr srcStr idx 1))',
      '            (if inStrFlag',
      '              (cond',
      '                (escFlag (setq escFlag nil))',
      '                ((= ch "\\\\") (setq escFlag T))',
      '                ((= ch "\\"") (setq inStrFlag nil))',
      '              )',
      '              (cond',
      '                ((= ch "\\"") (setq inStrFlag T))',
      '                ((= ch "[") (setq depth (1+ depth)))',
      '                ((= ch "]") (setq depth (1- depth)))',
      '              )',
      '            )',
      '            (setq idx (1+ idx))',
      '          )',
      '          (if (= depth 0)',
      '            (substr srcStr (+ startPos 2) (- idx (+ startPos 3)))',
      '            ""',
      '          )',
      '        )',
      '      )',
      '    )',
      '  )',
      ')',
      '',
      '(defun n-split-objects (arrStr / idx lenVal ch depth inStrFlag escFlag startIdx resList)',
      '  (setq idx 1 lenVal (strlen arrStr) depth 0 inStrFlag nil escFlag nil startIdx 0 resList nil)',
      '  (while (<= idx lenVal)',
      '    (setq ch (substr arrStr idx 1))',
      '    (if inStrFlag',
      '      (cond',
      '        (escFlag (setq escFlag nil))',
      '        ((= ch "\\\\") (setq escFlag T))',
      '        ((= ch "\\"") (setq inStrFlag nil))',
      '      )',
      '      (cond',
      '        ((= ch "\\"") (setq inStrFlag T))',
      '        ((= ch "{") (if (= depth 0) (setq startIdx idx)) (setq depth (1+ depth)))',
      '        ((= ch "}")',
      '         (setq depth (1- depth))',
      '         (if (and (= depth 0) (> startIdx 0))',
      '           (progn',
      '             (setq resList (cons (substr arrStr startIdx (1+ (- idx startIdx))) resList))',
      '             (setq startIdx 0)',
      '           )',
      '         )',
      '        )',
      '      )',
      '    )',
      '    (setq idx (1+ idx))',
      '  )',
      '  (reverse resList)',
      ')',
      '',
      '(defun n-obj-find-val-pos (objStr keyName / keyPat kPos cPos idx lenVal ch)',
      '  (setq keyPat (strcat "\\"" keyName "\\""))',
      '  (setq kPos (vl-string-search keyPat objStr))',
      '  (if (not kPos)',
      '    nil',
      '    (progn',
      '      (setq cPos (vl-string-search ":" objStr (+ kPos (strlen keyPat))))',
      '      (if (not cPos)',
      '        nil',
      '        (progn',
      '          (setq idx (+ cPos 2) lenVal (strlen objStr))',
      '          (while (and (<= idx lenVal) (vl-string-search (substr objStr idx 1) " \\t\\n\\r"))',
      '            (setq idx (1+ idx))',
      '          )',
      '          (if (<= idx lenVal) idx nil)',
      '        )',
      '      )',
      '    )',
      '  )',
      ')',
      '',
      '(defun n-obj-get-str (objStr keyName / vPos idx lenVal ch escFlag doneFlag outAcc)',
      '  (setq vPos (n-obj-find-val-pos objStr keyName))',
      '  (if (or (not vPos) (/= (substr objStr vPos 1) "\\""))',
      '    ""',
      '    (progn',
      '      (setq idx (1+ vPos) lenVal (strlen objStr) escFlag nil doneFlag nil outAcc "")',
      '      (while (and (<= idx lenVal) (not doneFlag))',
      '        (setq ch (substr objStr idx 1))',
      '        (if escFlag',
      '          (progn (setq outAcc (strcat outAcc ch)) (setq escFlag nil))',
      '          (cond',
      '            ((= ch "\\\\") (setq escFlag T))',
      '            ((= ch "\\"") (setq doneFlag T))',
      '            (T (setq outAcc (strcat outAcc ch)))',
      '          )',
      '        )',
      '        (setq idx (1+ idx))',
      '      )',
      '      outAcc',
      '    )',
      '  )',
      ')',
      '',
      '(defun n-obj-get-num (objStr keyName / vPos idx lenVal ch doneFlag)',
      '  (setq vPos (n-obj-find-val-pos objStr keyName))',
      '  (if (not vPos)',
      '    "0"',
      '    (if (= (substr objStr vPos 1) "\\"")',
      '      (n-obj-get-str objStr keyName)',
      '      (progn',
      '        (setq idx vPos lenVal (strlen objStr) doneFlag nil)',
      '        (while (and (<= idx lenVal) (not doneFlag))',
      '          (setq ch (substr objStr idx 1))',
      '          (if (not (vl-string-search ch "0123456789.-+eE"))',
      '            (setq doneFlag T)',
      '            (setq idx (1+ idx))',
      '          )',
      '        )',
      '        (if (> idx vPos) (substr objStr vPos (- idx vPos)) "0")',
      '      )',
      '    )',
      '  )',
      ')',
      '',
      '(defun n-detect-neg-y (pList tList / resVal yVal objStr)',
      '  (setq resVal nil)',
      '  (foreach objStr pList',
      '    (if (not resVal)',
      '      (progn',
      '        (setq yVal (atof (n-obj-get-num objStr "y")))',
      '        (if (> (abs yVal) 0.0001) (setq resVal (if (< yVal 0.0) 1 -1)))',
      '      )',
      '    )',
      '  )',
      '  (if (not resVal)',
      '    (foreach objStr tList',
      '      (if (not resVal)',
      '        (progn',
      '          (setq yVal (atof (n-obj-get-num objStr "y")))',
      '          (if (> (abs yVal) 0.0001) (setq resVal (if (< yVal 0.0) 1 -1)))',
      '        )',
      '      )',
      '    )',
      '  )',
      '  (= resVal 1)',
      ')',
      '',
      '(princ "\\nNInsertPhotos.lsp 로드 완료 (명령어: NINSERTPHOTOS | 권장 DLL 명령어: WMPHOTO)")',
      '(princ)'
    ].join('\r\n');
  }

  // ============================================================
  // 메인 내보내기 함수
  // ============================================================
  function exportPhotosForCAD(siteId, epsgCode) {
    if (!siteId) {
      alert('현장이 선택되지 않았습니다. 먼저 현장을 선택해 주세요.');
      return;
    }
    if (!initProj4Defs()) {
      alert('좌표 변환 라이브러리(proj4js)가 로드되지 않았습니다.');
      return;
    }
    if (typeof JSZip === 'undefined') {
      alert('JSZip 라이브러리가 로드되지 않았습니다.');
      return;
    }

    // 로딩 표시
    var exportBtn = document.getElementById('export-photos-btn');
    if (exportBtn) {
      exportBtn.disabled = true;
      exportBtn.textContent = '수집 중...';
    }

    collectSiteData(siteId).then(function (data) {
      if (data.photos.length === 0 && data.markers.length === 0) {
        alert('내보낼 사진이나 마커가 없습니다.');
        return;
      }

      if (exportBtn) {
        exportBtn.textContent = 'ZIP 생성 중 (' + data.photos.length + '장)...';
      }

      var zip = new JSZip();
      var photoEntriesByIdx = new Array(data.photos.length);
      var usedFileNames = {};
      var textEntries = [];

      function getUniqueZipFileName(rawName, idx) {
        var name = rawName || ('photo_' + String(idx + 1).padStart(3, '0') + '.jpg');
        if (!usedFileNames[name]) {
          usedFileNames[name] = 1;
          return name;
        }
        var count = usedFileNames[name]++;
        var dotIdx = name.lastIndexOf('.');
        if (dotIdx > 0) {
          return name.slice(0, dotIdx) + '_' + count + name.slice(dotIdx);
        }
        return name + '_' + count;
      }

      // 사진 처리: 좌표 변환 + 초고속 Base64/Blob 무압축(STORE) ZIP 적재
      var photoJobs = data.photos.map(function (photo, idx) {
        var fileName = getUniqueZipFileName(photo.fileName, idx);
        var coord = proj4('EPSG:4326', epsgCode, [photo.lng, photo.lat]);
        var x = Math.round(coord[0] * 1000) / 1000;
        var y = Math.round(coord[1] * 1000) / 1000;
        var entryBase = {
          id: photo.id || ('photo_' + (idx + 1)),
          fileName: fileName,
          x: x,
          y: y,
          memo: sanitizeLspText(photo.description),
          facilityType: '일반사진',
          date: photo.date || '날짜없음',
          createdAt: photo.createdAt || ''
        };

        if (photo.base64Data) {
          var pureB64 = extractPureBase64(photo.base64Data);
          if (pureB64) {
            zip.file(fileName, pureB64, { base64: true, compression: 'STORE' });
            photoEntriesByIdx[idx] = entryBase;
          }
          return Promise.resolve();
        }

        var blobPromise = (MWMAP.localFs && typeof MWMAP.localFs.loadPhotoBlob === 'function')
          ? MWMAP.localFs.loadPhotoBlob(photo)
          : Promise.resolve(null);

        return blobPromise.then(function (blob) {
          if (!blob) return;
          zip.file(fileName, blob, { compression: 'STORE' });
          photoEntriesByIdx[idx] = entryBase;
        });
      });

      return Promise.all(photoJobs).then(function () {
        var photoEntries = photoEntriesByIdx.filter(function (entry) { return !!entry; });
        // 마커(텍스트) 처리: 좌표 변환 (INSERTPHOTOS / WMPHOTO 규격)
        data.markers.forEach(function (marker, idx) {
          var coord = proj4('EPSG:4326', epsgCode, [marker.lng, marker.lat]);
          textEntries.push({
            id: marker.id || ('marker_' + (idx + 1)),
            x: Math.round(coord[0] * 1000) / 1000,
            y: Math.round(coord[1] * 1000) / 1000,
            text: sanitizeLspText(marker.title),
            description: sanitizeLspText(marker.description),
            layer: '사진메모_현장',
            color: 7,
            date: marker.date || '날짜없음',
            createdAt: marker.createdAt || ''
          });
        });

        // 메타데이터 JSON
        var metadata = {
          app: 'WOORIMAP',
          deployPreset: 'INSERTPHOTOS',
          siteName: data.siteName,
          siteId: data.siteId,
          crs: epsgCode,
          photos: photoEntries,
          texts: textEntries,
          exportedAt: new Date().toISOString()
        };

        var jsonStr = JSON.stringify(metadata, null, 2);
        var baseName = (data.siteName || 'nwmap').replace(/[\\/:*?"<>|]/g, '_');
        zip.file(baseName + '_metadata.json', jsonStr, { compression: 'STORE' });

        // AutoLISP 폴백 스크립트 포함
        zip.file('NInsertPhotos.lsp', getLspContent(), { compression: 'STORE' });

        // 무압축(STORE) ZIP 생성 및 다운로드 (JPEG 재압축 제거로 초고속)
        return zip.generateAsync({ type: 'blob', compression: 'STORE' }).then(function (zipBlob) {
          var zipName = baseName + '_photos.zip';
          var doneMsg = '내보내기 완료! (' + photoEntries.length + '장 사진, ' + textEntries.length + '개 텍스트)\n\nAutoCAD [WOORI > 공통 > 현장사진 전개 (WMPHOTO)]에서 방금 저장한 ZIP 파일을 바로 선택하면 초고속 전개됩니다.';

          // File System Access API (데스크탑 Chrome/Edge)
          if (typeof window.showSaveFilePicker === 'function') {
            return window.showSaveFilePicker({
              suggestedName: zipName,
              types: [{
                description: 'ZIP 파일',
                accept: { 'application/zip': ['.zip'] }
              }]
            }).then(function (handle) {
              return handle.createWritable();
            }).then(function (writable) {
              return writable.write(zipBlob).then(function () {
                return writable.close();
              });
            }).then(function () {
              alert(doneMsg);
            }).catch(function (err) {
              if (err.name === 'AbortError') return;
              fallbackDownload(zipBlob, zipName, photoEntries.length, textEntries.length, doneMsg);
            });
          } else {
            fallbackDownload(zipBlob, zipName, photoEntries.length, textEntries.length, doneMsg);
          }
        });
      });
    }).catch(function (err) {
      console.error('사진 내보내기 실패:', err);
      alert('내보내기 실패: ' + (err && err.message ? err.message : err));
    }).finally(function () {
      if (exportBtn) {
        exportBtn.disabled = false;
        exportBtn.textContent = '사진내보내기';
      }
    });
  }

  function fallbackDownload(blob, filename, photoCount, textCount, customMsg) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    alert(customMsg || ('내보내기 완료! (' + photoCount + '장 사진, ' + textCount + '개 텍스트)'));
  }

  function isValidEpsg(crs) {
    return crs === 'EPSG:5185' || crs === 'EPSG:5186' || crs === 'EPSG:5187' || crs === 'EPSG:5188';
  }

  function persistSiteCrs(siteId, crs) {
    if (!siteId || !isValidEpsg(crs) || !window.firestore || !window.db) return;
    try {
      var siteRef = window.firestore.doc(window.db, 'users', 'currentUser', 'schedules', siteId);
      window.firestore.updateDoc(siteRef, { crs: crs }).catch(function () {});
    } catch (e) {}
  }

  // ============================================================
  // 날짜별 사진 삭제 모달 (Firestore 500건 배치 + 내부메모리 동기 삭제)
  // ============================================================
  var _deleteModalState = {
    siteId: null,
    siteName: '',
    groups: [],
    totalCount: 0,
    isDeleting: false
  };

  function closeDeletePhotosModal() {
    var overlay = document.getElementById('delete-photos-overlay');
    if (overlay) overlay.classList.remove('show');
  }

  function updateDeleteModalSummary() {
    var summaryEl = document.getElementById('delete-photos-summary');
    var listEl = document.getElementById('delete-photos-list');
    var confirmBtn = document.getElementById('delete-photos-confirm-btn');
    if (!summaryEl || !listEl || !confirmBtn) return;

    var checkedBoxes = listEl.querySelectorAll('input[type="checkbox"]:checked');
    var selectedDateKeys = {};
    checkedBoxes.forEach(function (cb) {
      selectedDateKeys[cb.value] = true;
    });

    var selectedPhotos = 0;
    var selectedDays = 0;
    _deleteModalState.groups.forEach(function (g) {
      if (selectedDateKeys[g.dateKey]) {
        selectedDays++;
        selectedPhotos += g.items.length;
      }
    });

    summaryEl.textContent = (_deleteModalState.siteName || '현재 현장') +
      ' · 전체 ' + _deleteModalState.totalCount + '장 (선택 ' + selectedDays + '일, ' + selectedPhotos + '장)';
    confirmBtn.disabled = _deleteModalState.isDeleting || selectedPhotos === 0;
    confirmBtn.textContent = selectedPhotos > 0 ? ('선택 삭제 (' + selectedPhotos + '장)') : '선택 삭제';
  }

  function openDeletePhotosModal(siteId) {
    var overlay = document.getElementById('delete-photos-overlay');
    var summaryEl = document.getElementById('delete-photos-summary');
    var listEl = document.getElementById('delete-photos-list');
    var confirmBtn = document.getElementById('delete-photos-confirm-btn');
    if (!overlay || !summaryEl || !listEl || !confirmBtn) return;

    if (MWMAP.uiMapType && typeof MWMAP.uiMapType.closePanel === 'function') {
      MWMAP.uiMapType.closePanel();
    }

    _deleteModalState.siteId = siteId;
    _deleteModalState.siteName = '';
    _deleteModalState.groups = [];
    _deleteModalState.totalCount = 0;
    _deleteModalState.isDeleting = false;

    summaryEl.textContent = '저장된 사진 목록을 불러오는 중...';
    listEl.innerHTML = '';
    confirmBtn.disabled = true;
    confirmBtn.textContent = '선택 삭제';
    overlay.classList.add('show');

    collectSiteData(siteId).then(function (data) {
      if (_deleteModalState.siteId !== siteId) return;
      _deleteModalState.siteName = data.siteName || '현재 현장';
      _deleteModalState.totalCount = data.photos.length;

      if (!data.photos.length) {
        summaryEl.textContent = _deleteModalState.siteName + ' · 저장된 사진이 없습니다.';
        listEl.innerHTML = '<div class="delete-photos-empty">삭제할 사진이 없습니다.</div>';
        return;
      }

      var map = {};
      data.photos.forEach(function (p) {
        var dk = p.date || '날짜없음';
        if (!map[dk]) {
          map[dk] = { dateKey: dk, items: [], cloudCount: 0, localCount: 0 };
        }
        map[dk].items.push(p);
        if (p.isLocalFs) map[dk].localCount++;
        else map[dk].cloudCount++;
      });

      var groups = Object.keys(map).map(function (k) { return map[k]; });
      groups.sort(function (a, b) {
        if (a.dateKey === '날짜없음' && b.dateKey === '날짜없음') return 0;
        if (a.dateKey === '날짜없음') return 1;
        if (b.dateKey === '날짜없음') return -1;
        return a.dateKey < b.dateKey ? 1 : (a.dateKey > b.dateKey ? -1 : 0);
      });
      _deleteModalState.groups = groups;

      listEl.innerHTML = '';
      groups.forEach(function (g) {
        var row = document.createElement('label');
        row.className = 'delete-date-row';

        var left = document.createElement('span');
        left.className = 'delete-date-left';

        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = g.dateKey;
        cb.addEventListener('change', updateDeleteModalSummary);

        var labelText = document.createElement('span');
        labelText.textContent = g.dateKey;

        left.appendChild(cb);
        left.appendChild(labelText);

        var countEl = document.createElement('span');
        countEl.className = 'delete-date-count';
        if (g.cloudCount > 0 && g.localCount > 0) {
          countEl.textContent = g.items.length + '장 (클라우드 ' + g.cloudCount + ' / 로컬 ' + g.localCount + ')';
        } else if (g.localCount > 0) {
          countEl.textContent = g.items.length + '장 (로컬)';
        } else {
          countEl.textContent = g.items.length + '장';
        }

        row.appendChild(left);
        row.appendChild(countEl);
        listEl.appendChild(row);
      });

      updateDeleteModalSummary();
    }).catch(function (err) {
      console.error('사진 목록 조회 실패:', err);
      summaryEl.textContent = '사진 목록을 불러오지 못했습니다.';
      listEl.innerHTML = '<div class="delete-photos-empty">네트워크 상태를 확인한 뒤 다시 시도해 주세요.</div>';
    });
  }

  function executeDeleteSelectedDates() {
    if (_deleteModalState.isDeleting) return;
    var listEl = document.getElementById('delete-photos-list');
    var confirmBtn = document.getElementById('delete-photos-confirm-btn');
    if (!listEl || !confirmBtn) return;

    var checkedBoxes = listEl.querySelectorAll('input[type="checkbox"]:checked');
    var selectedDateKeys = {};
    checkedBoxes.forEach(function (cb) { selectedDateKeys[cb.value] = true; });

    var targetCloud = [];
    var targetLocal = [];
    var selectedDays = 0;

    _deleteModalState.groups.forEach(function (g) {
      if (!selectedDateKeys[g.dateKey]) return;
      selectedDays++;
      g.items.forEach(function (p) {
        if (p.isLocalFs) targetLocal.push(p);
        else targetCloud.push(p);
      });
    });

    var totalTarget = targetCloud.length + targetLocal.length;
    if (totalTarget === 0) return;

    var ok = confirm(
      '선택한 ' + selectedDays + '개 날짜의 사진 총 ' + totalTarget + '장을 삭제하시겠습니까?\n' +
      '삭제된 사진은 복구할 수 없습니다.'
    );
    if (!ok) return;

    var siteId = _deleteModalState.siteId;
    _deleteModalState.isDeleting = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = '삭제 중...';

    var tasks = [];

    // 1) Firestore 사진: 500건 단위 writeBatch 분할 삭제
    if (targetCloud.length > 0 && window.firestore && window.db) {
      var fs = window.firestore;
      var BATCH_LIMIT = 500;
      for (var i = 0; i < targetCloud.length; i += BATCH_LIMIT) {
        var slice = targetCloud.slice(i, i + BATCH_LIMIT);
        var batch = fs.writeBatch(window.db);
        slice.forEach(function (p) {
          var ref = fs.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'photos', p.id);
          batch.delete(ref);
        });
        tasks.push(batch.commit());
      }
    }

    // 2) 로컬 내부메모리 사진 삭제
    if (targetLocal.length > 0 && MWMAP.localFs && typeof MWMAP.localFs.deletePhoto === 'function') {
      targetLocal.forEach(function (p) {
        tasks.push(MWMAP.localFs.deletePhoto(siteId, p.id));
      });
    }

    Promise.all(tasks).then(function () {
      if (MWMAP.manualMarker && typeof MWMAP.manualMarker.refreshManualMarkersOnly === 'function') {
        MWMAP.manualMarker.refreshManualMarkersOnly(null, siteId);
      }
      if (MWMAP.sites && typeof MWMAP.sites.showSyncSuccessBadge === 'function') {
        MWMAP.sites.showSyncSuccessBadge();
      }
      closeDeletePhotosModal();
      alert('선택한 날짜의 사진 ' + totalTarget + '장이 삭제되었습니다.');
    }).catch(function (err) {
      console.error('날짜별 사진 삭제 실패:', err);
      alert('사진 삭제 중 오류가 발생했습니다: ' + (err && err.message ? err.message : err));
    }).finally(function () {
      _deleteModalState.isDeleting = false;
      updateDeleteModalSummary();
    });
  }

  // ============================================================
  // 이벤트 바인딩
  // ============================================================
  function bindExportUI() {
    var deleteBtn = document.getElementById('delete-photos-btn');
    if (deleteBtn) {
      deleteBtn.addEventListener('click', function () {
        var siteId = MWMAP.kmlImport && MWMAP.kmlImport.getSelectedSiteId
          ? MWMAP.kmlImport.getSelectedSiteId()
          : null;
        if (!siteId) {
          alert('현장이 선택되지 않았습니다.\n먼저 현장 목록에서 현장을 선택해 주세요.');
          return;
        }
        openDeletePhotosModal(siteId);
      });
    }

    var deleteOverlay = document.getElementById('delete-photos-overlay');
    if (deleteOverlay) {
      deleteOverlay.addEventListener('click', function (e) {
        if (e.target === deleteOverlay && !_deleteModalState.isDeleting) {
          closeDeletePhotosModal();
        }
      });
    }

    var delAllBtn = document.getElementById('delete-photos-all-btn');
    if (delAllBtn) {
      delAllBtn.addEventListener('click', function () {
        var listEl = document.getElementById('delete-photos-list');
        if (!listEl) return;
        listEl.querySelectorAll('input[type="checkbox"]').forEach(function (cb) { cb.checked = true; });
        updateDeleteModalSummary();
      });
    }

    var delNoneBtn = document.getElementById('delete-photos-none-btn');
    if (delNoneBtn) {
      delNoneBtn.addEventListener('click', function () {
        var listEl = document.getElementById('delete-photos-list');
        if (!listEl) return;
        listEl.querySelectorAll('input[type="checkbox"]').forEach(function (cb) { cb.checked = false; });
        updateDeleteModalSummary();
      });
    }

    var delConfirmBtn = document.getElementById('delete-photos-confirm-btn');
    if (delConfirmBtn) {
      delConfirmBtn.addEventListener('click', executeDeleteSelectedDates);
    }

    var delCancelBtn = document.getElementById('delete-photos-cancel-btn');
    if (delCancelBtn) {
      delCancelBtn.addEventListener('click', function () {
        if (!_deleteModalState.isDeleting) closeDeletePhotosModal();
      });
    }

    var exportBtn = document.getElementById('export-photos-btn');
    if (exportBtn) {
      exportBtn.addEventListener('click', function () {
        var siteId = MWMAP.kmlImport && MWMAP.kmlImport.getSelectedSiteId
          ? MWMAP.kmlImport.getSelectedSiteId()
          : null;
        if (!siteId) {
          alert('현장이 선택되지 않았습니다.\n먼저 현장 목록에서 현장을 선택해 주세요.');
          return;
        }

        // 1) 현장에 저장된 도면 좌표계가 있으면 팝업 없이 즉시 내보내기
        var savedCrs = (MWMAP.kmlImport && typeof MWMAP.kmlImport.getActiveSiteCrs === 'function')
          ? MWMAP.kmlImport.getActiveSiteCrs()
          : '';
        if (isValidEpsg(savedCrs)) {
          exportPhotosForCAD(siteId, savedCrs);
          return;
        }

        // 2) 메모리에 아직 로드되지 않은 경우 Firestore 문서에서 좌표계 재확인
        if (window.firestore && window.db) {
          var fs = window.firestore;
          var siteRef = fs.doc(window.db, 'users', 'currentUser', 'schedules', siteId);
          var kmlRef = fs.doc(window.db, 'users', 'currentUser', 'schedules', siteId, 'data', 'kml_doc');
          Promise.all([
            fs.getDoc(siteRef).catch(function () { return null; }),
            fs.getDoc(kmlRef).catch(function () { return null; })
          ]).then(function (snaps) {
            var sCrs = (snaps[0] && snaps[0].exists && snaps[0].exists() && snaps[0].data()) ? snaps[0].data().crs : '';
            var kCrs = (snaps[1] && snaps[1].exists && snaps[1].exists() && snaps[1].data()) ? snaps[1].data().crs : '';
            var resolved = isValidEpsg(kCrs) ? kCrs : (isValidEpsg(sCrs) ? sCrs : '');
            if (resolved) {
              exportPhotosForCAD(siteId, resolved);
            } else {
              showCrsSelectModal();
            }
          }).catch(function () {
            showCrsSelectModal();
          });
          return;
        }

        showCrsSelectModal();
      });
    }

    // 좌표계 선택 모달 버튼들 (도면 미등록 현장에서 최초 1회 선택 시 현장에 자동 저장)
    var crsOverlay = document.getElementById('crs-select-overlay');
    if (crsOverlay) {
      crsOverlay.addEventListener('click', function (e) {
        if (e.target === crsOverlay) hideCrsSelectModal();
      });

      var crsButtons = crsOverlay.querySelectorAll('[data-crs]');
      crsButtons.forEach(function (btn) {
        btn.addEventListener('click', function () {
          var crs = this.getAttribute('data-crs');
          hideCrsSelectModal();
          var siteId = MWMAP.kmlImport.getSelectedSiteId();
          persistSiteCrs(siteId, crs);
          exportPhotosForCAD(siteId, crs);
        });
      });
    }
  }

  // DOMContentLoaded 또는 즉시 바인딩
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindExportUI);
  } else {
    bindExportUI();
  }

  // 공개 API
  MWMAP.photoExport = {
    exportPhotosForCAD: exportPhotosForCAD,
    openDeletePhotosModal: openDeletePhotosModal,
    closeDeletePhotosModal: closeDeletePhotosModal,
    showCrsSelectModal: showCrsSelectModal,
    hideCrsSelectModal: hideCrsSelectModal,
    getLspContent: getLspContent
  };

})(window.MWMAP || (window.MWMAP = {}));
