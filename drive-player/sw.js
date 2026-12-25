/* 把 <video>/<audio> 的請求轉給 Google Drive，並加上登入憑證，達成邊播邊載。 */
importScripts('config.js');
const API = (self.PLAYER_CONFIG && self.PLAYER_CONFIG.api) || 'https://www.googleapis.com/drive/v3';
const SHELL = 'shell-v4';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'config.js', 'manifest.webmanifest', 'icon-192.png'];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)));
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
  await self.clients.claim();
})()));

function readToken() {
  return new Promise((ok, bad) => {
    const r = indexedDB.open('player', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => bad(r.error);
    r.onsuccess = () => {
      const db = r.result, g = db.transaction('kv').objectStore('kv').get('token');
      g.onsuccess = () => { db.close(); ok(g.result); };
      g.onerror = () => { db.close(); bad(g.error); };
    };
  });
}

async function media(req, id, size) {
  const tok = await readToken();
  if (!tok || tok.exp < Date.now()) return new Response('login', { status: 401 });
  const range = req.headers.get('Range');
  const headers = { Authorization: 'Bearer ' + tok.access };
  if (range) headers.Range = range;
  const up = await fetch(`${API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, { headers, signal: req.signal });
  if (!up.ok) return new Response(null, { status: up.status });
  const h = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
  for (const k of ['Content-Type', 'Content-Length', 'Content-Range']) {
    const v = up.headers.get(k);
    if (v) h.set(k, v);
  }
  // 瀏覽器有時看不到 Content-Range，用檔案大小補算，否則 iPhone 無法拖曳進度
  if (up.status === 206 && !h.has('Content-Range') && size) {
    const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
    const start = m[1] ? +m[1] : Math.max(0, size - +m[2]);
    const end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    h.set('Content-Range', `bytes ${start}-${end}/${size}`);
    h.set('Content-Length', String(end - start + 1));
  }
  return new Response(up.body, { status: up.status, headers: h });
}

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  const base = new URL(self.registration.scope).pathname;
  if (!u.pathname.startsWith(base)) return;
  const rest = u.pathname.slice(base.length);
  if (rest.startsWith('media/')) {
    e.respondWith(media(e.request, decodeURIComponent(rest.slice(6)), +u.searchParams.get('size')).catch(() => Response.error()));
    return;
  }
  // 畫面檔案：先抓最新版，沒網路才用備份
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok && !u.search) { const c = r.clone(); e.waitUntil(caches.open(SHELL).then(k => k.put(e.request, c))); }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});
