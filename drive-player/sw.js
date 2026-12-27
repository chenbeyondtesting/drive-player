/* 把 <video>/<audio> 的請求轉給 Google Drive，並加上登入憑證，達成邊播邊載。 */
importScripts('config.js');
const API = (self.PLAYER_CONFIG && self.PLAYER_CONFIG.api) || 'https://www.googleapis.com/drive/v3';
const SHELL = 'shell-v22';
const FILES = ['./', 'index.html', 'style.css', 'tape.js', 'app.js', 'config.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];

let slowAt = 0;
self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (!k.startsWith('test-') && k !== SHELL) await caches.delete(k);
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

/* 正在播的歌只下載一次：邊收邊存，播放和「整首備用」都從這份拿 */
let live = null;
function openLive(id, size) {
  if (live) live.stop.abort();
  const L = live = { id, size, parts: [], got: 0, done: false, fail: null, type: '', waiters: [], stop: new AbortController() };
  const wake = () => L.waiters.splice(0).forEach(f => f());
  L.wait = () => new Promise(f => L.waiters.push(f));
  L.finished = (async () => {
    try {
      const tok = await readToken();
      if (!tok || tok.exp < Date.now()) throw new Error('login');
      const up = await fetch(`${API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: 'Bearer ' + tok.access }, signal: L.stop.signal });
      if (!up.ok) throw new Error(up.status);
      L.type = up.headers.get('Content-Type') || 'application/octet-stream';
      wake();
      const rd = up.body.getReader();
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        L.parts.push([L.got, value]);
        L.got += value.length;
        wake();
      }
      L.size = L.got;
      L.done = true;
      setTimeout(() => { if (live === L) live = null; }, 60000);   // 頁面已存好整首，這裡就放掉
    } catch (e) { L.fail = e; if (live === L) live = null; }
    wake();
  })();
  return L;
}
function readLive(L, from, to) {
  let pos = from, k = 0;
  return new ReadableStream({
    async pull(c) {
      while (pos >= L.got && pos <= to && !L.done && !L.fail) await L.wait();
      if (pos > to || (L.done && pos >= L.got)) return c.close();
      if (pos >= L.got) return c.error(L.fail);
      while (L.parts[k][0] + L.parts[k][1].length <= pos) k++;
      const [at, buf] = L.parts[k], bit = buf.subarray(pos - at, Math.min(buf.length, to + 1 - at));
      pos += bit.length;
      c.enqueue(bit.slice());
    },
  });
}
async function fromLive(L, from, to, whole) {
  while (!L.type && !L.fail) await L.wait();
  if (!L.type) return null;
  const h = { 'Content-Type': L.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Length': String(to - from + 1) };
  if (!whole) h['Content-Range'] = `bytes ${from}-${to}/${L.size}`;
  return new Response(readLive(L, from, to), { status: whole ? 200 : 206, headers: h });
}

async function media(req, id, size) {
  const L = live, m = /bytes=(\d+)-(\d*)/.exec(req.headers.get('Range') || '');
  if (L && L.id === id && m && +m[1] < L.size && +m[1] <= L.got + 1e6) {
    const r = await fromLive(L, +m[1], m[2] ? Math.min(+m[2], L.size - 1) : L.size - 1);
    if (r) return r;
  }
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
  if (rest.startsWith('media/') && u.searchParams.has('whole')) {
    const size = +u.searchParams.get('size'), L = openLive(decodeURIComponent(rest.slice(6)), size);
    e.request.signal.addEventListener('abort', () => L.stop.abort());
    e.waitUntil(L.finished);
    e.respondWith(fromLive(L, 0, size - 1, true).then(r => r || Response.error()));
    return;
  }
  if (rest.startsWith('media/')) {
    e.respondWith(media(e.request, decodeURIComponent(rest.slice(6)), +u.searchParams.get('size')).catch(() => Response.error()));
    return;
  }
  if (u.searchParams.has('song')) { e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request))); return; }     // 鎖屏封面：直接用手機裡的
  // 畫面檔案：先抓最新版，沒網路或 4 秒還沒回應就用備份
  const net = fetch(e.request).then(r => {
    if (r.ok && !u.search) { const c = r.clone(); e.waitUntil(caches.open(SHELL).then(k => k.put(e.request, c))); }
    return r;
  });
  net.then(() => { slowAt = 0; }, () => {});
  const kept = () => caches.match(e.request, { ignoreSearch: true });
  const wait = Date.now() - slowAt < 30000 ? 300 : 4000;     // 剛剛才等過一次，其他檔案就不再等那麼久
  e.respondWith(Promise.race([net, new Promise(f => setTimeout(f, wait, 'slow'))])
    .catch(() => null).then(async r => { if (r && r !== 'slow') return r; if (r) slowAt = Date.now(); return (await kept()) || net; }).catch(() => Response.error()));
});
