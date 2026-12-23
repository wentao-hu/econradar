'use strict';

/* 最小 Service Worker：满足安装为应用条件并提供断网兜底。
   在线时对页面导航与静态资源一律绕过 HTTP 缓存直连网络，确保手机端/Mac 端发版后立即生效；
   仅在断网或网络失败时回退到上次缓存。 */

const CACHE = 'econradar-pwa-v23';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 版本探针：严禁缓存或回退旧缓存，确保前台热检永远拿到远端真实版本
  if (url.pathname.endsWith('/version.json')) {
    event.respondWith(fetch(req.url, { cache: 'no-store' }));
    return;
  }

  // 数据快照：网络优先；查询参数只用于绕过 CDN，缓存键去掉参数避免碎片化
  if (url.pathname.endsWith('/data/latest.json')) {
    const cacheKey = new Request(`${url.origin}${url.pathname}`);
    event.respondWith(
      fetch(req.url, { cache: 'no-store' })
        .then((res) => {
          if (res.ok) {
            caches.open(CACHE).then((cache) => cache.put(cacheKey, res.clone()));
          }
          return res;
        })
        .catch(() => caches.match(cacheKey))
    );
    return;
  }

  // 页面导航与静态代码：直接按 URL 发起 cache:'no-store'（不可对 navigate 请求用 new Request(req, init)）
  const isNav = req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('.html');
  const isCode = url.pathname.endsWith('.js') || url.pathname.endsWith('.css');
  if (isNav || isCode) {
    const cacheKey = isNav ? new Request(`${url.origin}${url.pathname}`) : req;
    event.respondWith(
      fetch(req.url, { cache: 'no-store' })
        .then((res) => {
          if (res.ok) {
            caches.open(CACHE).then((cache) => cache.put(cacheKey, res.clone()));
          }
          return res;
        })
        .catch(() => caches.match(cacheKey))
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          caches.open(CACHE).then((cache) => cache.put(req, res.clone()));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
