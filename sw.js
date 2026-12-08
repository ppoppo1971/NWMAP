// WOORI MAP Service Worker (PWA 지원 및 Stale-While-Revalidate 초고속 캐싱)
const CACHE_NAME = 'mwmap-cache-v12';

// 설치 시 즉시 활성화
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

// 활성화 시 이전 캐시 정리 및 제어권 즉시 획득
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

// 네트워크 요청 가로채기 (네트워크 우선 전략)
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // 1. Firebase, Google Maps API, 브이월드(VWorld) 타일 등 외부 API 및 동적 요청은
  //    서비스 워커가 간섭하지 않고 브라우저 네트워크로 직접 통과시킵니다.
  if (
    url.origin !== self.location.origin ||
    event.request.method !== 'GET' ||
    url.pathname.includes('firestore') ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('gstatic.com') ||
    url.hostname.includes('vworld.kr') ||
    url.hostname.includes('google.com') ||
    url.hostname.includes('kakao.com')
  ) {
    return; // 브라우저 기본 네트워크 처리
  }

  // 2. 타이틀 터치 강제 새로고침(_nocache) 요청은 네트워크에서 직접 최신 버전 수신
  if (url.searchParams.has('_nocache')) {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 3. 앱 자체의 정적 파일(HTML, JS, CSS, 아이콘 등):
  //    Stale-While-Revalidate: 캐시에서 0.01초 만에 즉시 먼저 띄우고, 백그라운드에서 최신 파일로 자동 갱신합니다.
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.match(event.request).then((cachedResponse) => {
        const networkFetch = fetch(event.request, { cache: 'no-cache' }).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
            cache.put(event.request, networkResponse.clone());
          }
          return networkResponse;
        }).catch(() => cachedResponse);

        return cachedResponse || networkFetch;
      });
    })
  );
});
