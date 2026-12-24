'use strict';

/* 最小 Service Worker：保留应用安装能力，但不缓存任何 HTML/CSS/JS 静态代码。
   activate 时清空全部历史缓存，fetch 对页面与脚本一律直连网络（cache: 'no-store'），
   彻底避免手机端因旧缓存滞留看不到最新改动。 */

const SW_VERSION = 'econradar-pwa-v27';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isNav = req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('.html');
  const isCodeOrMeta =
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('/version.json') ||
    url.pathname.endsWith('/data/latest.json');

  if (isNav || isCodeOrMeta) {
    event.respondWith(fetch(req.url, { cache: 'no-store' }));
  }
});
