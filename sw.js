// オフラインでも本棚を開けるようにするService Worker
const APP = 'app-v2';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-180.png',
  'https://unpkg.com/@zxing/library@0.21.3/umd/index.min.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(APP).then(c => Promise.allSettled(SHELL.map(u => c.add(u)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('app-') && k !== APP).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 書影：キャッシュ優先（外出先・圏外でも表示）
  if (req.destination === 'image' && url.origin !== location.origin) {
    e.respondWith(caches.open('covers-v1').then(async c => {
      const hit = await c.match(req.url);
      if (hit) return hit;
      const res = await fetch(req);
      c.put(req.url, res.clone()).catch(() => {});
      return res;
    }));
    return;
  }
  // アプリ本体：ネット優先、だめならキャッシュ
  if (url.origin === location.origin || url.href.startsWith('https://unpkg.com/@zxing/')) {
    e.respondWith(fetch(req).then(res => {
      if (res.ok) { const cp = res.clone(); caches.open(APP).then(c => c.put(req, cp)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
  }
  // 書誌APIはそのままネットワークへ
});
