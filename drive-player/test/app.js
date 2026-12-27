'use strict';
const CFG = self.PLAYER_CONFIG || {};
const API = CFG.api || 'https://www.googleapis.com/drive/v3';
const AUTH = CFG.auth || 'https://accounts.google.com/o/oauth2/v2/auth';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const HERE = location.origin + location.pathname.replace(/index\.html$/, '');
const $ = id => document.getElementById(id);

/* ---------- 載入中提示 ---------- */
if (!$('loading')) { const d = document.createElement('div'); d.id = 'loading'; d.innerHTML = '<i></i><span></span>'; document.body.append(d); }
const busy = { page: '載入中…', list: '', media: '' };
let busyText = busy.page, slowTimer = 0;
function setBusy(k, text) {
  busy[k] = text;
  const t = busy.page || busy.list || (wantPlay ? busy.media : '');
  if (t === busyText) return;
  busyText = t;
  clearTimeout(slowTimer);
  $('loading').hidden = !t;
  $('loading').querySelector('span').textContent = t;
  if (t) slowTimer = setTimeout(() => { $('loading').querySelector('span').textContent = t + '\n網路較慢，請再等一下'; }, 10000);
}

/* ---------- 儲存 ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('p.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('p.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('p.' + k); } catch {} },
};
function kv(mode, fn) {
  return new Promise((ok, bad) => {
    const r = indexedDB.open('player', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => bad(r.error);
    r.onsuccess = () => {
      const db = r.result, tx = db.transaction('kv', mode), q = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { db.close(); ok(q.result); };
      tx.onerror = tx.onabort = () => { db.close(); bad(tx.error); };
    };
  });
}

/* 訊號很弱時請求會一直卡著，超過時間就當作沒有網路 */
async function timed(url, o = {}, ms = 12000) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { ...o, signal: c.signal }); }
  catch { throw new TypeError('offline'); }
  finally { clearTimeout(t); }
}
let netDown = false, renewTry = 0;
const off = () => netDown || navigator.onLine === false;

/* ---------- 下載在手機裡的歌 ---------- */
function box(mode, names, fn) {
  return new Promise((ok, bad) => {
    const r = indexedDB.open('offline', 1);
    r.onupgradeneeded = () => { for (const n of ['meta', 'data', 'lists']) r.result.createObjectStore(n); };
    r.onerror = () => bad(r.error);
    r.onsuccess = () => {
      const db = r.result;
      let tx, q;
      try { tx = db.transaction(names, mode); q = fn(tx); } catch (e) { db.close(); return bad(e); }
      tx.oncomplete = () => { db.close(); ok(q?.result); };
      tx.onerror = tx.onabort = () => { db.close(); bad(tx.error || new Error('db')); };
    };
  });
}
const saved = new Map();
async function loadSaved() {
  try { for (const m of await box('readonly', ['meta'], t => t.objectStore('meta').getAll()) || []) saved.set(m.id, m); } catch {}
}

/* ---------- 登入 ---------- */
let token = null;
const clientId = () => store.get('client', '') || CFG.clientId || '';
const valid = (ms = 30000) => !!token && token.exp - Date.now() > ms;

/* 免登入模式：用通關密碼換通行證，快到期時自動換新 */
const SERVER = CFG.server || '';
let renewing = null, renewWhy = '';
function renew(pass, fresh) {
  if (!SERVER) return Promise.resolve(false);
  return renewing ||= (async () => {
    const key = store.get('key', '');
    if (!pass && !key) { renewWhy = 'denied'; return false; }
    try {
      const r = await timed(SERVER, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pass ? { pass } : { key, fresh }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { renewWhy = j.error || 'server'; if (r.status === 401) store.del('key'); return false; }
      store.set('key', j.key);
      token = { access: j.access, exp: Date.now() + j.expires_in * 1000 };
      await kv('readwrite', s => s.put(token, 'token'));
      renewWhy = '';
      netDown = false;
      return true;
    } catch { renewWhy = 'offline'; return false; }
  })().finally(() => { renewing = null; });
}
const whyText = () => ({ denied: '通關密碼不對，或已經換過了。', too_many: '輸入錯誤太多次，請 15 分鐘後再試。', offline: '連不上網路，請檢查連線後再試。', setup_key: 'Vercel 的 GOOGLE_KEY 還沒設好。', setup_passcode: 'Vercel 的 PASSCODE 還沒設好，至少要 8 個字。', google: 'Google 暫時沒有回應，請稍後再試。' }[renewWhy] || '伺服器暫時沒有回應，請稍後再試。');

function login(pick) {
  const state = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2);
  store.set('state', state);
  saveLast();
  setBusy('page', '前往 Google 登入…');
  const p = new URLSearchParams({ client_id: clientId(), redirect_uri: HERE, response_type: 'token', scope: SCOPE, state });
  const mail = store.get('mail', '');
  if (pick) p.set('prompt', 'select_account'); else if (mail) p.set('login_hint', mail);
  location.assign(AUTH + '?' + p);
}

async function takeRedirect() {
  if (!/(access_token|error)=/.test(location.hash)) return '';
  const h = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', HERE);
  const want = store.get('state', null);
  store.del('state');
  if (!want || h.get('state') !== want) return '登入資料對不上，請再登入一次。';
  if (h.get('error')) return h.get('error') === 'access_denied' ? '你取消了授權，或這個帳號不在測試使用者名單裡。' : '登入失敗：' + h.get('error');
  if (!(h.get('scope') || '').split(' ').includes(SCOPE)) return '沒有取得讀取 Drive 的權限。登入時請勾選允許查看 Drive 檔案。';
  token = { access: h.get('access_token'), exp: Date.now() + (+h.get('expires_in') || 3600) * 1000 };
  await kv('readwrite', s => s.put(token, 'token'));
  return '';
}

/* ---------- Google Drive ---------- */
class NeedLogin extends Error {}
async function drive(path, params, again) {
  if (!valid(0) && !await renew()) { if (SERVER && renewWhy === 'offline') throw new TypeError('offline'); if (SERVER && renewWhy !== 'denied') throw new Error(whyText()); throw new NeedLogin(); }
  const r = await timed(`${API}/${path}?${new URLSearchParams(params)}`, { headers: { Authorization: 'Bearer ' + token.access } });
  netDown = false;
  if (r.status === 401) { token = null; if (SERVER && !again && await renew('', true)) return drive(path, params, true); throw new NeedLogin(); }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    const why = j.error?.errors?.[0]?.reason || '';
    if (/accessNotConfigured/i.test(why)) throw new Error('Google Drive API 還沒啟用。請到 Google Cloud 按「啟用」，等幾分鐘再試。');
    if (r.status === 404) throw new Error(SERVER ? '播放器讀不到這個資料夾。請先在 Drive 把它分享給 music-reader 帳號（檢視者），再試一次。' : '找不到這個資料夾，或目前的帳號沒有權限。');
    throw new Error(`Google Drive 回應錯誤（${r.status}），請稍後再試。`);
  }
  return r.json();
}
const FOLDER = 'application/vnd.google-apps.folder';
const byName = new Intl.Collator('zh-Hant', { numeric: true }).compare;
const stem = n => n.normalize('NFC').replace(/\.[a-z0-9]{2,4}$/i, '').trim().toLowerCase();
/* 資料夾裡的「歌手….csv」：有「歌名」和「歌手」兩欄就會顯示歌手 */
async function singers(f) {
  if (!f) return {};
  const kept = store.get('singers', {})[f.id];
  if (kept?.md5 === f.md5Checksum) return kept.who;
  try {
    const r = await timed(`${API}/files/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: 'Bearer ' + token.access } });
    if (!r.ok) throw 0;
    const rows = (await r.text()).replace(/^\uFEFF/, '').split(/\r?\n/).map(l => [...l.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(m => (m[1] ?? m[2] ?? '').replace(/""/g, '"').trim()));
    const a = rows[0].indexOf('歌名'), b = rows[0].indexOf('歌手'), who = {};
    if (a >= 0 && b >= 0) for (const c of rows.slice(1)) if (c[a] && c[b]) who[stem(c[a])] = c[b];
    store.set('singers', { ...store.get('singers', {}), [f.id]: { md5: f.md5Checksum, who } });
    return who;
  } catch { return kept?.who || {}; }
}
async function listFolder(id) {
  const out = [];
  let pageToken = '';
  do {
    const j = await drive('files', {
      q: `${id === 'shared' ? 'sharedWithMe = true' : `'${id}' in parents`} and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,size,md5Checksum)', pageSize: 1000,
      supportsAllDrives: true, includeItemsFromAllDrives: true, ...(pageToken && { pageToken }),
    });
    out.push(...j.files);
    pageToken = j.nextPageToken;
  } while (pageToken);
  const kindOf = f => f.mimeType === FOLDER ? 'folder' : /\.(m4a|mp3|aac|flac|wav|ogg|opus)$/i.test(f.name) ? 'audio' : (/^(video|audio)\//.exec(f.mimeType) || [])[1];
  const who = await singers(out.find(f => /歌手.*\.csv$/i.test(f.name)));
  const words = new Map(out.filter(f => /\.lrc$/i.test(f.name)).map(f => [stem(f.name), f]));   // 同檔名的歌詞
  const items = [];
  for (const f of out) {
    const kind = /\.lrc$/i.test(f.name) ? '' : kindOf(f);
    if (kind) items.push({ id: f.id, name: f.name, size: +f.size || 0, kind, md5: f.md5Checksum || '', by: who[stem(f.name)] || '', ...(kind === 'audio' && words.has(stem(f.name)) && { lrc: words.get(stem(f.name)).id, lrcMd5: words.get(stem(f.name)).md5Checksum || '' }) });
  }
  return items.sort((a, b) => (b.kind === 'folder') - (a.kind === 'folder') || byName(a.name, b.name));
}

/* ---------- 資料夾畫面 ---------- */
const ROOT = SERVER ? { id: 'shared', name: '我的影音' } : { id: 'root', name: '我的雲端硬碟' };
let path = [], items = [], loadNo = 0;
const ICON = {
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  video: 'M4 6h16v12H4zM10 9.5l4.5 2.5-4.5 2.5z',
  audio: 'M9 18V6l10-2v12M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM19 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z',
};
const title = it => it.name.replace(/\.[a-z0-9]{2,4}$/i, '');
const sizeText = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';

async function openPath(p) {
  path = p;
  const no = ++loadNo, cur = p[p.length - 1];
  items = [];
  $('search').value = '';
  $('folderName').textContent = cur.name;
  $('upBtn').hidden = p.length < 2;
  render();
  $('status').textContent = '讀取中…';
  const apply = got => {
    if (cur.id === 'shared' && got.length === 1 && got[0].kind === 'folder') { openPath([{ id: got[0].id, name: got[0].name }]); return true; }   // 只有一個資料夾就直接打開
    items = got;
    for (const q of queue) { const x = got.find(i => i.id === q.id); if (x) { q.lrc = x.lrc; q.by = x.by; } }   // 後來才補上的歌詞也接得到
    lyrics();
    paint();
    store.set('path', path);
    render();
  };
  let old = null;
  try { old = await box('readonly', ['lists'], t => t.objectStore('lists').get(cur.id)); } catch {}
  if (no !== loadNo) return;
  if (old?.length) { if (apply(old)) return; }      // 先顯示上次的清單，再去問有沒有更新
  else setBusy('list', '讀取資料夾…');
  try {
    const got = await listFolder(cur.id);
    if (no !== loadNo) return;
    box('readwrite', ['lists'], t => t.objectStore('lists').put(got, cur.id)).catch(() => {});
    if (!apply(got)) syncSaved(got);
  } catch (e) {
    if (no !== loadNo) return;
    if (e instanceof TypeError) {
      netDown = true;
      if (!items.length && saved.size) items = [...saved.values()].map(m => m.it).sort((a, b) => byName(a.name, b.name));
      if (items.length) return render();
    }
    if (e instanceof NeedLogin) { $('status').textContent = '要重新登入才能讀取檔案。'; return needLogin(); }
    $('status').textContent = e instanceof TypeError ? '連不上網路，請檢查連線後再試。' : e.message;
  } finally { if (no === loadNo) setBusy('list', ''); }
}
/* 分享了好幾個資料夾時才需要回總表；只有一個就不顯示箭頭 */
async function addRoot() {
  if (!SERVER) return;
  try {
    const got = await listFolder(ROOT.id), me = got.find(x => x.id === path[0].id);
    if (me && me.name !== path[0].name) {   // 在 Drive 改了資料夾名稱，標題跟著換
      path[0] = { id: me.id, name: me.name };
      $('folderName').textContent = path[path.length - 1].name;
      store.set('path', path);
    }
    if (path[0].id === ROOT.id || (got.length === 1 && got[0].id === path[0].id)) return;
    path = [ROOT, ...path];
    $('upBtn').hidden = false;
  } catch {}
}
function render() {
  const q = $('search').value.trim().toLowerCase();
  const shown = items.filter(i => (i.name + ' ' + (i.by || '')).toLowerCase().includes(q));
  const pos = store.get('pos', {});
  $('list').replaceChildren(...shown.map(it => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON[it.kind]}"/></svg><span class="t"><span></span><small></small></span>`;
    b.querySelector('.t span').textContent = it.kind === 'folder' ? it.name : title(it);
    if (it.by) { const s = document.createElement('em'); s.textContent = ' - ' + it.by; b.querySelector('.t span').append(s); }
    const sub = b.querySelector('small');
    if (it.kind === 'folder') sub.remove();
    else sub.textContent = sizeText(it.size) + (it.lrc ? '，有歌詞' : '') + (pos[it.id] ? `，看到 ${clock(pos[it.id])}` : '');
    if (saved.has(it.id)) sub.textContent += '，已下載';
    if (current()?.id === it.id) { b.classList.add('on'); b.setAttribute('aria-current', 'true'); }
    b.onclick = () => it.kind === 'folder' ? openPath([...path, { id: it.id, name: it.name }]) : playList(items.filter(x => x.kind !== 'folder'), it.id);
    li.append(b);
    if (it.kind === 'audio') {
      const d = document.createElement('button');
      d.type = 'button';
      d.className = 'dl';
      d.dataset.id = it.id;
      d.onclick = () => tapDl(it);
      li.append(d);
      paintDl(it, d);
    }
    li.classList.toggle('off', off() && it.kind !== 'folder' && !have(it));
    return li;
  }));
  const media = shown.filter(i => i.kind !== 'folder').length;
  $('playAll').disabled = !media;
  $('status').textContent = items.length === 0 ? '這個資料夾沒有音樂或影片。' : shown.length === 0 ? '找不到符合的檔案。' : media ? off() ? `沒有網路，可以聽已下載的 ${shown.filter(have).length} 首` : `${media} 個檔案` : '';
  paintAll();
}

/* ---------- 下載到手機 ---------- */
const have = it => blobs.has(it.id) || saved.has(it.id);
const fresh = it => saved.has(it.id) && (!it.md5 || saved.get(it.id).it.md5 === it.md5);    // 雲端換過檔案就要重抓
const dl = { list: [], on: false, total: 0, done: 0, pct: 0, stop: null };
const DLICON = { get: 'M12 4v11M7 11l5 5 5-5M5 20h14', ok: 'M5 12.5l4.5 4.5L19 7.5' };
function paintDl(it, d = document.querySelector(`.dl[data-id="${CSS.escape(it.id)}"]`)) {
  if (!d) return;
  const k = dl.list.findIndex(x => x.id === it.id), ok = fresh(it);
  d.classList.toggle('ok', ok && k < 0);
  if (k >= 0) d.textContent = k ? '等待' : dl.pct + '%';
  else d.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ok ? DLICON.ok : DLICON.get}"/></svg>`;
  d.setAttribute('aria-label', `${title(it)}：${k >= 0 ? '下載中，點一下取消' : ok ? '已下載，點一下從手機刪除' : '下載到手機'}`);
}
const todo = () => items.filter(i => i.kind === 'audio' && i.size <= BIG && !fresh(i));
function paintAll() {
  const b = $('dlAll'), rest = todo(), songs = items.filter(i => i.kind === 'audio').length;
  b.hidden = !songs || (!dl.on && off());
  b.disabled = !dl.on && !rest.length;
  b.textContent = dl.on ? `下載中 ${dl.done + 1} / ${dl.total}，點一下停止` : rest.length ? `下載${rest.length < songs ? '其餘' : '全部'} ${rest.length} 首（${sizeText(rest.reduce((n, i) => n + i.size, 0))}）` : '全部都已下載';
}
function addDl(list) {
  const add = list.filter(i => i.size <= BIG && !fresh(i) && !dl.list.some(x => x.id === i.id));
  if (!add.length) return;
  if (off() && navigator.onLine === false) return toast('現在沒有網路，連線後再下載');
  dl.list.push(...add);
  dl.total += add.length;
  navigator.storage?.persist?.().catch(() => {});
  add.forEach(i => paintDl(i));
  paintAll();
  runDl();
}
function stopDl() {
  const was = dl.list;
  dl.list = [];
  dl.stop?.abort();
  was.forEach(i => paintDl(i));
}
async function tapDl(it) {
  const k = dl.list.findIndex(x => x.id === it.id);
  if (k >= 0) { dl.list.splice(k, 1); dl.total--; if (!k) dl.stop?.abort(); paintDl(it); return paintAll(); }
  if (!fresh(it)) return addDl([it]);
  if (!confirm(`從手機刪除「${title(it)}」？\nDrive 上的原檔不受影響。`)) return;
  try { await box('readwrite', ['meta', 'data'], t => { t.objectStore('meta').delete(it.id); t.objectStore('data').delete(it.id); }); saved.delete(it.id); }
  catch { toast('刪除失敗，請再試一次'); }
  render();
}
async function saveOne(it) {
  const job = dl.stop = new AbortController();
  let buf, type = '';
  if (blobs.has(it.id) && !saved.has(it.id)) {        // 剛聽過、已經在記憶體裡，不用再抓一次
    const r = await fetch(blobs.get(it.id));
    type = r.headers.get('Content-Type') || '';
    buf = await r.arrayBuffer();
  } else {
    if (!valid(60000)) await renew();
    if (!token) throw new Error('login');
    const quiet = () => { clearTimeout(slow); slow = setTimeout(() => job.abort(), 25000); };
    let slow = 0;
    quiet();
    try {
      const r = await fetch(`${API}/files/${encodeURIComponent(it.id)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: 'Bearer ' + token.access }, signal: job.signal });
      if (!r.ok) throw new Error(r.status);
      type = r.headers.get('Content-Type') || '';
      const rd = r.body.getReader(), parts = [];
      for (let got = 0; ;) {
        const { done, value } = await rd.read();
        if (done) break;
        quiet();
        parts.push(value);
        got += value.length;
        const pct = it.size ? Math.min(99, Math.floor(got / it.size * 100)) : 0;
        if (pct !== dl.pct) { dl.pct = pct; paintDl(it); }
      }
      buf = await new Blob(parts).arrayBuffer();
    } finally { clearTimeout(slow); }
  }
  if (it.size && buf.byteLength !== it.size) throw new Error('size');
  const lines = it.lrc ? await getLrc(it.lrc) : null;
  if (dl.list[0] !== it) return;                      // 抓到一半被取消
  const m = { id: it.id, bytes: buf.byteLength, type, it, lines };
  await box('readwrite', ['meta', 'data'], t => { t.objectStore('data').put(buf, it.id); t.objectStore('meta').put(m, it.id); });
  saved.set(it.id, m);
  if (blobs.has(it.id) && onAir !== it.id) { URL.revokeObjectURL(blobs.get(it.id)); blobs.delete(it.id); }
}
async function runDl() {
  if (dl.on) return;
  dl.on = true;
  let bad = 0;
  keepAwake();
  while (dl.list.length) {
    const it = dl.list[0];
    let ok = false;
    for (let k = 0; k < 3 && !ok && dl.list[0] === it; k++) {
      dl.pct = 0;
      paintDl(it);
      paintAll();
      try { await saveOne(it); ok = true; }
      catch (e) {
        note('dl ' + (e.name || '') + ' ' + e.message);
        if (e.name === 'QuotaExceededError') { stopDl(); toast('手機空間不夠，先停在這裡'); break; }
        if (dl.list[0] !== it) break;
        if (document.hidden) await new Promise(f => document.addEventListener('visibilitychange', f, { once: true }));   // 鎖屏會中斷，打開再繼續
        else await new Promise(f => setTimeout(f, 1200));
      }
    }
    if (dl.list[0] !== it) continue;                  // 已取消
    dl.list.shift();
    if (ok) dl.done++; else { bad++; dl.total--; }
    if (!ok && navigator.onLine === false) stopDl();
    render();
  }
  const n = dl.done;
  dl.on = false; dl.done = dl.total = 0;
  keepAwake();
  render();
  if (bad) toast(`有 ${bad} 首沒下載成功，請再按一次下載`);
  else if (n) toast(`下載完成，${n} 首沒網路也能聽`);
}
async function syncSaved(got) {      // 歌詞後來補上或改過，手機裡的也跟著更新
  addDl(got.filter(i => saved.has(i.id) && !fresh(i)));    // 雲端換過音檔的，自動重抓
  for (const it of got) {
    const m = saved.get(it.id);
    if (!m || (m.it.lrc === it.lrc && m.it.lrcMd5 === it.lrcMd5 && m.it.name === it.name && (m.it.by || '') === it.by)) continue;
    try {
      if (it.lrc && m.it.lrcMd5 !== it.lrcMd5) { lrcs.delete(it.lrc); m.lines = null; }
      const next = { ...m, lines: it.lrc ? await getLrc(it.lrc) : null, it: { ...it, md5: m.it.md5 } };
      await box('readwrite', ['meta'], t => t.objectStore('meta').put(next, it.id));
      saved.set(it.id, next);
      if (current()?.id === it.id) lyrics(true);
    } catch {}
  }
}
$('dlAll').onclick = () => { if (dl.on) { stopDl(); paintAll(); } else addDl(todo()); };
const savedText = () => saved.size ? `已下載 ${saved.size} 首，占 ${sizeText([...saved.values()].reduce((n, m) => n + m.bytes, 0))}` : '還沒有下載歌曲';
$('dlClear').onclick = async () => {
  if (!saved.size || !confirm(`從手機刪除全部 ${saved.size} 首？\nDrive 上的原檔不受影響。`)) return;
  stopDl();
  try { await box('readwrite', ['meta', 'data'], t => { t.objectStore('meta').clear(); t.objectStore('data').clear(); }); saved.clear(); } catch { toast('刪除失敗，請再試一次'); }
  $('dlInfo').textContent = savedText();
  $('dlClear').hidden = !saved.size;
  render();
};
addEventListener('offline', () => { if (path.length) render(); });
addEventListener('online', () => { netDown = false; if (path.length) $('search').value ? render() : openPath(path); });

/* ---------- 播放 ---------- */
const video = $('video'), audio = $('audio');
const opt = { shuffle: store.get('shuffle', false), loop: store.get('loop', 'off'), lyrics: store.get('lyrics', true) };
let queue = [], qi = -1, el = audio, startAt = 0, fails = 0, unlocked = false, wantPlay = false, skipTimer = 0, offer = 0;
const current = () => queue[qi];
const clock = s => { s = Math.floor(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
/* 聲音永遠由 audio 播，video 一律靜音、只負責畫面。
   鎖屏時 iPhone 只會停掉畫面，聲音那條完全不動，所以不會停頓。 */
video.muted = true;
const hasPicture = () => current()?.kind === 'video';
let lastJump = 0, awake = null, jumpGap = 1500, lead = .12, checkAt = 0, lastOp = 0;
function picture(fresh) {
  const on = hasPicture();
  $('videoBox').hidden = !on;
  if (!on) {
    setFull(false);
    if (video.getAttribute('src')) { video.pause(); video.removeAttribute('src'); video.load(); }
    video.dataset.id = '';
    return keepAwake();
  }
  if (document.hidden) return;
  const it = current();
  if (video.dataset.id !== it.id || video.error || (fresh && blobs.has(it.id) && !video.src.startsWith('blob:'))) {
    if (!blobs.has(it.id) && !valid()) return;
    video.dataset.id = it.id;
    video.muted = true;
    video.src = source(it);
    lastOp = Date.now();
  }
  lastJump = 0; jumpGap = 1500;
  sync();
}
function sync() {       // 讓畫面跟上聲音
  keepAwake();
  if (document.hidden || !hasPicture() || video.dataset.id !== current().id || !video.getAttribute('src')) return;
  const moving = wantPlay && !audio.paused && audio.readyState > 2 && Date.now() - tickAt < 700;
  const gap = audio.currentTime - video.currentTime;
  if (checkAt && Date.now() > checkAt && moving && !video.seeking) {   // 看上次對時差多少，下次抓得更準
    checkAt = 0;
    lead = Math.max(0, Math.min(1, lead + gap * .7));
  }
  if (video.readyState > 0 && !video.seeking && Math.abs(gap) > (moving ? .2 : .3) && Date.now() - lastJump > jumpGap) {
    note('jump ' + gap.toFixed(2) + (moving ? '' : ' idle'));
    if (lastJump) jumpGap = Math.min(30000, jumpGap * 2);              // 對不準就少動它，不要一直打擾播放
    lastJump = lastOp = Date.now();
    checkAt = moving ? Date.now() + 1000 : 0;
    video.currentTime = Math.min(audio.currentTime + (moving ? lead : 0), video.duration || 1e9);
  }
  if (moving && video.paused) { lastOp = Date.now(); video.play().catch(() => {}); }
  if (!moving && !video.paused) video.pause();
}
setInterval(sync, 250);
async function keepAwake() {   // 靜音影片不會讓螢幕保持亮著，看影片時自己要求
  const want = !document.hidden && (dl.on || (hasPicture() || (LY.lines.length > 0 && !$('lyricBox').hidden)) && wantPlay && !audio.paused);
  if (!navigator.wakeLock || want === !!awake) return;
  if (!want) { const w = awake; awake = null; if (w !== 'asking') w.release?.().catch(() => {}); return; }
  awake = 'asking';
  try {
    const w = await navigator.wakeLock.request('screen');
    if (awake !== 'asking') return void w.release();
    awake = w;
    w.addEventListener('release', () => { if (awake === w) awake = null; });
  } catch { setTimeout(() => { if (awake === 'asking') awake = null; }, 15000); }
}
/* iPhone 在歌曲「自然播完」時會收回播放權，鎖屏時下一首就起不來。
   所以讓元件一直循環，偵測到跳回開頭的瞬間換歌，權限就不會斷。 */
audio.loop = true;
let lastT = 0, manualAt = 0, stuckAt = 0, stuckT = -1, rescues = 0, tickT = -1, tickAt = 0;
const seekTo = t => { manualAt = Date.now(); lastT = t; el.currentTime = t; lastJump = 0; jumpGap = 1500; };
const position = () => startAt || el.currentTime || 0;
function wrapped() {
  const d = el.duration, t = el.currentTime;
  if (tape.on || !isFinite(d) || Date.now() - manualAt < 1000) return false;
  return lastT > Math.min(3, d * .6) && t < lastT - Math.min(1, d * .3);     // 鎖屏時回報很稀疏，所以只要沒人拉進度卻往回跳，就是播完了
}
function finish() {
  note('finish ' + lastT.toFixed(1));
  lastT = 0;
  setPos(current(), 0);
  if (opt.loop !== 'one' || tape.on) step(1, true);
}
/* 把正在播的和下一首整首抓好，鎖屏、換歌、斷線時就不必等網路 */
const LY = { key: '', lines: [], at: -1, free: 0, bad: false };
const blobs = new Map(), BIG = 2.2e8, TEE = BIG;
let grabbing = null, retried = '';
let WHOLE = CFG.whole ?? 6e7;   // 這個大小以內：整首抓好才開始播，播到一半就不會再受網路影響
let loading = '', loadAt;
/* 播放速度：聲音和畫面一起變，音調不變 */
let speed = 1;
function setSpeed(v) {
  speed = v;
  for (const m of [audio, video]) { m.preservesPitch = true; m.defaultPlaybackRate = v; m.playbackRate = v; }
  $('speed').value = $('vSpeed').value = String(v);
  lastJump = 0; jumpGap = 1500;
}
for (const id of ['speed', 'vSpeed']) {
  for (const v of [.5, .75, 1, 1.25, 1.5, 2]) $(id).add(new Option(v + '×', v));
  $(id).value = '1';
  $(id).onchange = e => { setSpeed(+e.target.value); wake(); };
}
for (const m of [audio, video]) m.addEventListener('loadedmetadata', () => { if (m.playbackRate !== speed) m.playbackRate = speed; });
/* 問題紀錄：只記動作和時間，不含歌名和登入資料 */
const logs = [], before = store.get('logs', []);        // 網頁被 iPhone 關掉重開時，上一次的紀錄還在
const note = t => { logs.push(`${new Date().toTimeString().slice(0, 8)}.${String(Date.now() % 1000).padStart(3, '0')} ${t}`); if (logs.length > 250) logs.shift(); store.set('logs', logs.slice(-120)); };
let onAir = '', hold = '';     // onAir：現在真正在出聲的那首；hold：鎖屏時等著換過去的那首
function wanted() {            // 要準備好的歌：這首、後兩首，上一首有就留著
  const at = k => queue[qi + k] || (opt.loop === 'all' && queue.length > 2 ? queue[(qi + k + queue.length) % queue.length] : null);
  const out = [];
  let sum = 0;
  for (const it of [at(0), at(1), at(2), at(-1)]) {
    if (!it || out.includes(it) || it.size > BIG) continue;
    sum += it.size;
    if (out.length > 1 && sum > 2.6e8) break;
    out.push(it);
  }
  for (let k = 3; k <= 8 && sum < 5e7; k++) {      // 下載過的歌多準備幾首，鎖屏時就不用再去讀
    const it = at(k);
    if (it && saved.has(it.id) && !out.includes(it)) { out.push(it); sum += it.size; }
  }
  return out;
}
function grab(it) {
  if (blobs.has(it.id)) return Promise.resolve(true);
  if (saved.has(it.id)) return fromPhone(it);
  if (grabbing?.id === it.id) return grabbing.result;
  const p = fetchWhole(it);
  if (grabbing?.id === it.id) grabbing.result = p;
  return p;
}
const typeOf = (it, t) => /\.m4a$/i.test(it.name) ? 'audio/mp4' : t;     // Drive 給的類型不一定準
const opening = new Map();
function fromPhone(it) {
  if (!opening.has(it.id)) opening.set(it.id, (async () => {
    try {
      let buf, why;
      for (let k = 0; k < 4 && !buf; k++) {           // 鎖屏時 iPhone 有時會暫時不給讀，多試幾次
        if (k) await new Promise(f => setTimeout(f, 300 * k));
        try { why = ''; buf = await box('readonly', ['data'], t => t.objectStore('data').get(it.id)); if (!buf) break; }
        catch (e) { why = e?.name || 'db'; note('db ' + why); }
      }
      if (why) return fetchWhole(it);                 // 暫時讀不到：先從網路拿，手機裡的留著
      if (!buf) throw 0;
      if (!blobs.has(it.id) && wanted().some(x => x.id === it.id)) blobs.set(it.id, URL.createObjectURL(new Blob([buf], { type: typeOf(it, saved.get(it.id)?.type || 'audio/mp4') })));
      setTimeout(preload);
      return blobs.has(it.id);
    } catch {                       // iPhone 把資料清掉了：改回從網路播
      note('phone copy lost');
      saved.delete(it.id);
      box('readwrite', ['meta'], t => t.objectStore('meta').delete(it.id)).catch(() => {});
      return fetchWhole(it);
    } finally { opening.delete(it.id); }
  })());
  return opening.get(it.id);
}
async function fetchWhole(it) {
  if (it.size > BIG || !valid()) return false;
  grabbing?.stop.abort();
  const job = grabbing = { id: it.id, stop: new AbortController() };
  try {
    const tee = !document.hidden && it.size > WHOLE && it.id === current()?.id && it.size && it.size <= TEE && navigator.serviceWorker?.controller;
    const r = await (tee ? fetch(`${source(it)}&whole=1`, { signal: job.stop.signal })
      : fetch(`${API}/files/${encodeURIComponent(it.id)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: 'Bearer ' + token.access }, signal: job.stop.signal }));
    if (!r.ok) throw new Error(r.status);
    const rd = r.body.getReader(), parts = [];
    for (let got = 0; ;) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (loading === it.id && it.size) setBusy('media', `載入中… ${Math.min(99, Math.floor(got / it.size * 100))}%\n${title(it)}`);
    }
    const b = new Blob(parts, { type: typeOf(it, r.headers.get('Content-Type') || '') });
    if (it.size && b.size !== it.size) throw new Error('size');
    if (!wanted().some(x => x.id === it.id)) return false;
    blobs.set(it.id, URL.createObjectURL(b));
    setTimeout(preload);
    return true;
  } catch { return false; }
  finally { if (grabbing === job) grabbing = null; }
}
let graceUntil = 0;
function ahead() {
  const b = el.buffered, t = el.currentTime;
  for (let i = 0; i < b.length; i++) if (b.start(i) <= t + .5 && b.end(i) > t) return b.end(i) >= el.duration - 1 ? Infinity : b.end(i) - t;
  return 0;
}
async function preload() {
  if (current() && audio.currentTime >= 1.5) for (const x of wanted()) if (saved.has(x.id) && !blobs.has(x.id)) await fromPhone(x);
  if (!current() || grabbing || Date.now() < graceUntil) return;
  for (const x of wanted()) if (x.lrc && opt.lyrics && !lrcs.has(x.lrc) && valid()) { await getLrc(x.lrc).catch(() => {}); if (grabbing) return; }
  if (audio.currentTime < 1.5 && blobs.has(current().id)) return;   // 連續快按時先別急著抓
  const list = wanted(), prev = queue[qi - 1];
  const it = list.find(x => !have(x) && x !== prev);
  if (it && !await grab(it)) graceUntil = Date.now() + 8000;
}
function prune() {
  const keep = [...wanted().map(x => x.id), onAir, current()?.id];
  for (const [id, url] of blobs) if (!keep.includes(id)) { URL.revokeObjectURL(url); blobs.delete(id); }
  if (grabbing && !keep.includes(grabbing.id)) grabbing.stop.abort();
}

function mix(list, firstId) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  if (firstId) { const k = a.findIndex(x => x.id === firstId); a.unshift(a.splice(k, 1)[0]); }
  return a;
}
let plain = [];
function playList(list, id) {
  unlock();
  fails = 0;
  plain = list;
  way = -1;
  { const s = list.filter(x => tape.can(x)), k = Math.max(0, s.findIndex(x => x.id === id)); list = [...s.slice(k), ...s.slice(0, k)].slice(0, 3); opt.shuffle = false; opt.loop = 'all'; id = list[0]?.id; }     // 測試用：只輪流播 3 首，都先載好
  queue = opt.shuffle ? mix(list, id) : list.slice();
  qi = id ? queue.findIndex(x => x.id === id) : off() ? Math.max(0, queue.findIndex(have)) : 0;
  const half = id && current().kind === 'video' ? store.get('pos', {})[id] : 0;
  start();
  if (half && valid()) {   // 從頭播，但提醒上次看到哪裡
    offer = half;
    $('resumeText').textContent = `上次看到 ${clock(half)}`;
    $('resumeBtn').textContent = '接著看';
    $('resumeBar').hidden = false;
  }
}
/* iPhone 規定要先「點一下」才准出聲；趁第一次點擊把另一個播放元件也解鎖，之後才能自動接播 */
function unlock() {
  if (unlocked) return;
  unlocked = true;
  const wav = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
  for (const m of [video, audio]) { m.dataset.quiet = '1'; m.src = wav; m.play().catch(() => {}); }
}
const source = it => blobs.get(it.id) || `${HERE}media/${encodeURIComponent(it.id)}?size=${it.size}`;
function start(at, now, keep) {
  const it = current();
  if (!it) return;
  if (document.hidden && !now && !blobs.has(it.id) && it.size <= BIG && (valid() || saved.has(it.id)) && onAir && !el.paused) return waitThenSwitch(it, at);
  hold = '';
  clearTimeout(skipTimer);
  wantPlay = true;
  if (!keep) { $('resumeBar').hidden = true; offer = 0; }
  if (navigator.onLine === false && !have(it)) { el.pause(); wantPlay = false; startAt = at ?? 0; paint(); return toast('沒有網路，這首還沒下載'); }
  if (!valid() && !have(it)) { startAt = at ?? 0; paint(); saveLast(); return needLogin(); }
  if (!blobs.has(it.id) && ((saved.has(it.id) && !now) || !navigator.serviceWorker?.controller || (it.size <= WHOLE && !now))) {   // 先整首抓好再播
    note('load ' + Math.round(it.size / 1e6) + 'MB');
    loading = it.id;
    loadAt = at;
    el.pause();
    video.pause();
    setBusy('media', `載入中…\n${title(it)}`);
    startAt = at ?? 0;
    paint();
    prune();
    render();
    return void grab(it).then(ok => {
      note('loaded ' + ok);
      if (loading !== it.id || current() !== it) return;
      loading = '';
      if (!wantPlay) return;
      if (ok || navigator.serviceWorker?.controller) start(loadAt, !ok, true);
      else { wantPlay = false; paint(); toast('載入失敗，請再按一次播放'); }
    });
  }
  const one = blobs.has(it.id) && tape.can(it);
  if (!one) el.pause();
  lastT = 0; tickT = -1; tickAt = Date.now(); stuckT = -1; stuckAt = Date.now();
  delete el.dataset.quiet;
  startAt = at ?? 0;
  setBusy('media', `載入中…\n${title(it)}`);
  loading = '';
  onAir = it.id;
  note('start ' + (one ? 'tape' : blobs.has(it.id) ? 'whole' : 'stream') + ' ' + Math.round(it.size / 1e6) + 'MB');
  if (!blobs.has(it.id) && it.size <= TEE) grab(it);   // 先開始下載，播放直接讀同一份
  if (one) {
    startAt = 0;
    manualAt = Date.now();
    tape.go(it, at || 0).then(ok => { if (!ok && current() === it && wantPlay) { note('tape no'); start(at, true, true); } });
  } else el.src = source(it);
  if (!one) el.play().catch(e => {
    note('play ' + e.name);
    if (document.hidden && e.name !== 'AbortError') for (const ms of [300, 1200, 4000]) setTimeout(() => { if (wantPlay && el.paused && onAir === it.id) el.play().catch(() => {}); }, ms);
    if (e.name === 'NotAllowedError' && !document.hidden) { wantPlay = false; paint(); toast('請按播放鍵開始'); } });
  picture(true);
  prune();
  paint();
  render();
  saveLast();
}
/* 接成一條的播放：換歌時只更新畫面，聲音不用停 */
const tape = new Tape(audio, {
  note,
  async bytes(it) {
    for (let k = 0; k < 2; k++) {
      if (!blobs.has(it.id)) await grab(it);
      if (blobs.has(it.id)) try { return await (await fetch(blobs.get(it.id))).arrayBuffer(); } catch {}
    }
    throw new TypeError('no data');
  },
  near: it => have(it) || (it === wanted()[1] && !grabbing && Date.now() > graceUntil),
  next(it) {                     // 這首之後該播哪首
    if (opt.loop === 'one') return it;
    let n = queue.findIndex(x => x.id === it.id), left = queue.length;
    if (n < 0) return null;
    do {
      if (++n >= queue.length) { if (opt.loop === 'off') return null; n = 0; }
    } while (off() && !have(queue[n]) && --left > 0);
    return queue[n];
  },
  cross(it) {
    note('cross');
    if (hold && hold !== it.id) { onAir = it.id; return paint(); }
    hold = '';
    const n = queue.findIndex(x => x.id === it.id);
    if (n >= 0) qi = n;
    onAir = it.id;
    way++;
    lastT = startAt = 0; fails = rescues = 0; retried = '';
    if (LY.at >= 0) { $('lyrics').children[LY.at]?.classList.remove('on'); LY.at = -1; }
    picture(); prune(); paint(); render(); saveLast(); mediaKeys(); refreshWay();
    preload();
  },
  landed(it) {
    lastT = 0; manualAt = Date.now();
    if (wantPlay && el.paused) el.play().catch(e => { note('play ' + e.name); if (e.name === 'NotAllowedError' && !document.hidden) { wantPlay = false; paint(); toast('請按播放鍵開始'); } });
    if (!el.paused && el.readyState > 2) { setBusy('media', ''); paint(); }
  },
  broken(it) { if (current() === it || onAir === it.id) { note('tape broken'); start(position(), true, true); } },
});
/* 鎖屏時下一首還沒抓好：現在這首先繼續播（一停 iPhone 就會讓網頁睡著），抓好立刻換 */
function waitThenSwitch(it, at) {
  hold = it.id;
  wantPlay = true;
  paint();
  prune();
  const go = () => {
    if (hold !== it.id || current() !== it) return;
    hold = '';
    if (wantPlay) start(at, true);
  };
  setTimeout(go, 15000);
  grab(it).then(go);
}
function step(d, auto) {
  note('step ' + d + (auto ? ' auto' : ''));
  if (!queue.length) return;
  if (auto && opt.loop === 'one') return start(0);
  rescues = 0; retried = '';
  let n = qi, left = queue.length;
  do {                             // 沒有網路時，跳過沒下載的
    n += d;
    if (n >= queue.length) {
      if (auto && opt.loop === 'off') { wantPlay = false; el.pause(); seekTo(0); paint(); return; }
      if (opt.shuffle) queue = mix(queue);
      n = 0;
    }
    if (n < 0) n = queue.length - 1;
  } while (off() && !have(queue[n]) && --left > 0);
  qi = n;
  start(0);
}
function toggle() {
  if (!current()) return;
  note('toggle');
  if (loading) { loading = ''; wantPlay = false; setBusy('media', ''); return paint(); }
  if (onAir !== current().id && onAir && el.getAttribute('src')) { hold = ''; return start(0, true); }
  if (!el.getAttribute('src') || el.dataset.quiet || el.error) { unlock(); return start(startAt); }
  if (el.paused) { if (!valid() && !have(current())) { startAt = el.currentTime; return needLogin(); } wantPlay = true; el.play().catch(() => {}); }
  else { wantPlay = false; el.pause(); }
}
async function failed() {
  if (tape.on) { const it = current(), at = position(); note('tape err ' + (el.error?.message || '')); tape.bad.add(it.id); return start(at, true, true); }
  const it = current(), at = position(), local = blobs.has(it?.id) && [3, 4].includes(el.error?.code);
  startAt = at;
  if (local) {                   // 檔案就在手機裡卻解不開：跟網路無關，丟掉這份重抓一次
    note('bad copy ' + it.size);
    if (retried !== it.id && navigator.onLine !== false) {
      retried = it.id;
      const had = saved.has(it.id);
      setBusy('media', `重新載入…\n${title(it)}`);
      URL.revokeObjectURL(blobs.get(it.id));
      blobs.delete(it.id);
      saved.delete(it.id);
      await box('readwrite', ['meta', 'data'], t => { t.objectStore('meta').delete(it.id); t.objectStore('data').delete(it.id); }).catch(() => {});
      if (!valid()) await renew();
      const ok = await fetchWhole(it);
      if (current() !== it) return;
      render();
      if (ok) { if (had) addDl([it]); return start(at); }
    }
    return giveUp(it, '這支手機讀不了這個檔案');
  }
  if (!valid() && !have(it) && !queue.some(x => saved.has(x.id))) return needLogin();
  try { await drive('about', { fields: 'user(emailAddress)' }); }
  catch (e) {
    if (e instanceof NeedLogin) return needLogin();
    if (e instanceof TypeError) {
      netDown = true;
      render();
      if (current() === it && queue.some(x => x !== it && saved.has(x.id))) { toast('沒有網路，改播已下載的'); return step(1, true); }
      wantPlay = false; paint(); return toast('網路中斷了，連線後再按播放');
    }
  }
  if (current() !== it) return;
  if (retried !== it.id) {       // 串流失敗就整首抓下來再試一次
    retried = it.id;
    if (!blobs.has(it.id)) { await grab(it); if (current() === it) start(at); return; }
  }
  giveUp(it, '播不了');
}
function giveUp(it, why) {
  setBusy('media', '');
  if (++fails >= Math.min(3, queue.length)) { wantPlay = false; paint(); return toast('連續幾個檔案都播不了，先停在這裡'); }
  toast(`「${title(it)}」${why}，換下一個`);
  skipTimer = setTimeout(() => step(1, true), document.hidden ? 0 : 1500);
}

let lastSave = 0;
for (const m of [video, audio]) {
  const mine = fn => () => { if (m === el && !m.dataset.quiet && m.getAttribute('src')) fn(); };
  m.addEventListener('loadedmetadata', mine(() => {
    if (startAt > 1 && startAt < m.duration - 1) seekTo(startAt);
    startAt = 0;
  }));
  m.addEventListener('waiting', mine(() => { if (!busy.media) setBusy('media', '緩衝中…'); }));
  m.addEventListener('playing', mine(() => { setBusy('media', ''); fails = 0; wantPlay = true; paint(); mediaKeys(); sync(); }));
  m.addEventListener('seeking', mine(() => { if (!hold && wrapped()) finish(); }));
  m.addEventListener('pause', mine(() => {
    saveLast(); paint(); sync();
    // 畫面動作把聲音擠掉時，馬上接回來（拔耳機、來電造成的暫停不會自己恢復）
    if (wantPlay && !document.hidden && !loading && Date.now() - lastOp < 2000) setTimeout(() => {
      if (wantPlay && !loading && el.paused && onAir === current()?.id) { note('rescue-play'); el.play().catch(() => {}); }
    }, 100);
  }));
  m.addEventListener('ended', mine(finish));
  m.addEventListener('pause', mine(() => { if (tape.on && wantPlay && !m.ended && m.currentTime > m.duration - .6) { note('stop at end'); setTimeout(() => { if (wantPlay && el.paused) { tape.pump(); el.play().catch(() => {}); } }, 50); } }));
  m.addEventListener('error', mine(failed));
  m.addEventListener('timeupdate', mine(() => {
    if (hold) return;
    if (wrapped()) return finish();
    lastT = m.currentTime;
    if (navigator.mediaSession?.setPositionState && isFinite(m.duration) && !(letter() === 'D' && sentPos)) try { sentPos = true; navigator.mediaSession.setPositionState({ duration: m.duration, position: Math.min(m.currentTime, m.duration), playbackRate: speed }); } catch {}
    if (SERVER && !valid(6e5) && navigator.onLine !== false && Date.now() - renewTry > 30000) { renewTry = Date.now(); renew(); }
    if (m.currentTime > 1.5) preload();
    drawTime();
    if (offer && el.currentTime > 12) { offer = 0; $('resumeBar').hidden = true; }
    if (busy.media && !el.seeking && el.readyState > 2 && el.currentTime !== tickT) setBusy('media', '');
    if (Date.now() - lastSave > 5000) { lastSave = Date.now(); saveLast(); }
  }));
  m.addEventListener('durationchange', mine(drawTime));
}
function setPos(it, s) {
  if (!it || it.kind !== 'video') return;
  const p = store.get('pos', {});
  delete p[it.id];
  if (s > 10) p[it.id] = Math.floor(s);
  const keys = Object.keys(p);
  if (keys.length > 300) delete p[keys[0]];
  store.set('pos', p);
}
function saveLast() {
  const it = current();
  if (!it || hold || (onAir && onAir !== it.id)) return;
  const live = el.getAttribute('src') && !el.dataset.quiet && !startAt;
  const t = live ? el.currentTime : startAt;
  if (live && !el.ended && el.currentTime > 0) setPos(it, el.duration - t < 10 ? 0 : t);
  const from = Math.max(0, qi - 100);
  store.set('last', { queue: queue.slice(from, from + 500), qi: qi - from, at: Math.floor(t) });
}

/* ---------- 歌詞 ---------- */
function parseLrc(text) {
  const by = new Map(), off = +(/\[offset:\s*([+-]?\d+)/i.exec(text) || [])[1] / 1000 || 0;
  for (const row of text.split(/\r?\n/)) {
    const words = row.replace(/\[[^\]]*\]/g, '').replace(/<\d+:[\d.:]+>/g, '').trim();
    for (const m of row.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)) {
      const t = Math.max(0, +m[1] * 60 + +m[2].replace(':', '.') - off);
      by.set(t, by.get(t) ? by.get(t) + '\n' + words : words);     // 同一個時間有兩句就是翻譯，放一起
    }
  }
  return [...by].map(([t, words]) => ({ t, words })).sort((x, y) => x.t - y.t);
}
const lrcs = new Map();
async function getLrc(id) {
  if (lrcs.has(id)) return lrcs.get(id);
  for (const m of saved.values()) if (m.it.lrc === id && m.lines) return m.lines;
  if (!valid(0)) await renew();
  const r = await fetch(`${API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: 'Bearer ' + token?.access } });
  if (!r.ok) throw new Error(r.status);
  const b = await r.arrayBuffer();
  let t;
  try { t = new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { t = new TextDecoder('gb18030').decode(b); }
  const lines = parseLrc(t);
  lrcs.set(id, lines);
  return lines;
}
function lyrics(again) {        // 換歌時換上這首的歌詞
  const it = current(), on = it?.kind === 'audio' && opt.lyrics;
  $('lyricBox').hidden = !on;
  if (!on) { LY.key = ''; LY.lines = []; if (document.body.classList.contains('lyfull')) lyFull(false); return; }
  const key = it.id + ' ' + (it.lrc || '');
  if (key === LY.key && !again) return;
  LY.key = key; LY.lines = []; LY.at = -1; LY.free = 0; LY.bad = false;
  $('lyricBox').classList.toggle('none', !it.lrc);
  lyMsg(it.lrc ? '歌詞載入中…' : '這首還沒有歌詞');
  if (!it.lrc) return;
  getLrc(it.lrc).then(lines => {
    if (LY.key !== key) return;
    if (!lines.length) return lyMsg('歌詞檔裡沒有時間標記');
    LY.lines = lines;
    $('lyrics').replaceChildren(...lines.map(l => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = l.words || '♪';
      b.onclick = () => { LY.free = 0; jumpTo(l.t); };
      return b;
    }));
    $('lyrics').scrollTop = 0;
    lyTick();
  }).catch(() => { if (LY.key === key) { LY.bad = true; lyMsg('歌詞載入失敗，點這裡再試一次'); } });
}
function lyMsg(t) { const p = document.createElement('p'); p.textContent = t; p.onclick = () => { if (LY.bad) lyrics(true); }; $('lyrics').replaceChildren(p); }
function jumpTo(t) {
  if (loading) loadAt = startAt = t;
  else if (!el.getAttribute('src') || el.dataset.quiet || el.error || !el.readyState) { unlock(); start(t); }
  else { startAt = 0; seekTo(t); drawTime(); lyTick(); }
}
function lyTick() {             // 唱到哪句就亮哪句
  if (!LY.lines.length || document.hidden || $('lyricBox').hidden) return;
  const t = position() + .2;
  let n = -1;
  while (n + 1 < LY.lines.length && LY.lines[n + 1].t <= t) n++;
  const rows = $('lyrics').children, back = LY.free && Date.now() > LY.free;
  if (n === LY.at && !back) return;
  if (n !== LY.at) { rows[LY.at]?.classList.remove('on'); rows[n]?.classList.add('on'); LY.at = n; }
  if (LY.free && !back) return;   // 手指正在翻歌詞，先不要搶
  LY.free = 0;
  center();
}
function center(now) {
  const box = $('lyrics'), r = box.children[Math.max(0, LY.at)];
  if (r) box.scrollTo({ top: r.offsetTop - (box.clientHeight - r.offsetHeight) / 2, behavior: now ? 'auto' : 'smooth' });
}
setInterval(lyTick, 150);
for (const t of ['touchmove', 'wheel']) $('lyrics').addEventListener(t, () => { LY.free = Date.now() + 4000; }, { passive: true });
function lyFull(on) {
  document.body.classList.toggle('lyfull', on);
  document.body.style.setProperty('--foot', $('player').offsetHeight + 'px');
  $('lyFs').setAttribute('aria-label', on ? '縮小歌詞' : '放大歌詞');
  $('lyFsPath').setAttribute('d', on ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5');
  if (LY.lines.length) center(true);
}
$('lyFs').onclick = () => lyFull(!document.body.classList.contains('lyfull'));
const LYSIZE = [18, 22, 27, 33];
function lySize(n) {
  const max = LYSIZE.length - 1;
  opt.lySize = n = Math.max(0, Math.min(max, n));
  store.set('lySize', n);
  $('lyrics').style.fontSize = LYSIZE[n] + 'px';
  $('lySmall').disabled = n === 0;
  $('lyBig').disabled = n === max;
  if (LY.lines.length) center(true);
}
function lyResize(d) {
  lySize(opt.lySize + d);
  const n = opt.lySize, max = LYSIZE.length - 1;
  toast(`字體 ${n + 1} / ${max + 1}${n === max ? '，已經最大' : n === 0 ? '，已經最小' : ''}`);
}
lySize(store.get('lySize', 1));
$('lySmall').onclick = () => lyResize(-1);
$('lyBig').onclick = () => lyResize(1);
addEventListener('resize', () => { if (!$('lyricBox').hidden) lyFull(document.body.classList.contains('lyfull')); });

/* ---------- 播放列 ---------- */
let dragging = false, infoTimers = [];
/* 鎖屏上的歌名：一律寫真正在出聲的那首；按了下一首但還沒載好時，寫在第二行 */
/* 測試：每次換歌輪流用一種辦法叫 iPhone 刷新鎖屏 */
let way = -1, sentPos = false;
const letter = () => way < 0 ? '開始' : 'ABCDEFG'[way % 7];
function refreshWay() {
  const L = letter(), ms = navigator.mediaSession, T = tape;
  note('way ' + L);
  sentPos = false;
  if (L === 'B') lockAgain();
  if (L === 'C') { ms.metadata = null; ms.playbackState = 'none'; setTimeout(() => { lockInfo(); ms.playbackState = 'playing'; }, 300); }
  if (L === 'E') { el.playbackRate = speed * 1.01; setTimeout(() => { el.playbackRate = speed; }, 300); }
  if (L === 'G') { el.pause(); el.play().catch(e => note('G ' + e.name)); }
}
function lockInfo() {
  const it = current(), air = hold && onAir !== it?.id ? queue.find(x => x.id === onAir) : null, now = air || it;
  if (!now) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: letter() + ' ' + title(now), artist: air ? `下一首載入中：${title(it)}` : now.by || path[path.length - 1]?.name || '', artwork: letter() === 'F' ? [] : [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
}
function lockAgain() {          // 換歌後再送兩次，免得 iPhone 漏掉
  infoTimers.forEach(clearTimeout);
  infoTimers = 'mediaSession' in navigator ? [1000, 4000].map(ms => setTimeout(lockInfo, ms)) : [];
}
function paint() {
  setBusy('media', busy.media);
  const it = current();
  $('player').hidden = !it;
  lyrics();
  if (!it) return;
  const on = wantPlay && !(!loading && el.paused && el.readyState > 2);
  $('nowTitle').textContent = letter() + ' ' + title(it) + (it.by ? ' - ' + it.by : '');
  $('nowPos').textContent = `${qi + 1} / ${queue.length}`;
  $('playPath').setAttribute('d', on ? 'M8 5v14M16 5v14' : 'M8 5l11 7-11 7z');
  $('playPath').setAttribute('stroke-width', on ? 4 : 2);
  $('play').setAttribute('aria-label', on ? '暫停' : '播放');
  $('vPlay').setAttribute('aria-label', on ? '暫停' : '播放');
  $('vPlayPath').setAttribute('d', $('playPath').getAttribute('d'));
  $('vPlayPath').setAttribute('stroke-width', on ? 4 : 2);
  $('vTitle').textContent = $('nowTitle').textContent;
  if (!on && full) wake();
  $('shuffle').setAttribute('aria-pressed', opt.shuffle);
  $('loop').classList.toggle('active', opt.loop !== 'off');
  $('loop').setAttribute('aria-label', '循環：' + { off: '關閉', all: '全部', one: '單曲' }[opt.loop]);
  $('loopOne').hidden = opt.loop !== 'one';
  if ('mediaSession' in navigator) {
    lockInfo();
    navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
  }
}
function drawTime() {
  const d = isFinite(el.duration) ? el.duration : 0;
  if (!dragging) { $('seek').value = d ? el.currentTime / d * 1000 : 0; $('tCur').textContent = clock(el.currentTime); }
  $('tDur').textContent = $('vDur').textContent = clock(d);
  if (!dragging) { $('vSeek').value = $('seek').value; $('vCur').textContent = $('tCur').textContent; }
}
/* iPhone 要在開始出聲後才認得這些按鍵，所以每次播放都重新登記 */
function mediaKeys() {
  if (!('mediaSession' in navigator)) return;
  const on = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
  on('play', () => { if (el.paused) toggle(); });
  on('pause', () => { wantPlay = false; el.pause(); paint(); });
  on('seekbackward', null); on('seekforward', null);
  on('previoustrack', () => step(-1)); on('nexttrack', () => step(1));
  on('seekto', e => { seekTo(e.seekTime); });
}
mediaKeys();
try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}

/* ---------- 鎖屏與解鎖 ---------- */
function screenOn() {    // 解鎖：聲音不動，只把畫面接回來；聲音真的停了才重播
  if (!current()) return;
  if (hold || (onAir && onAir !== current().id)) { hold = ''; return start(0, true); }
  if (LY.bad) lyrics(true);
  picture();
  if (!wantPlay) return;
  stuckAt = Date.now() - 9000;
  if (el.paused) el.play().catch(() => {});
}
setInterval(() => {      // 播到一半停住就顯示緩衝中（iPhone 不一定會通知，所以自己看時間有沒有在走）
  if (document.hidden || !wantPlay || !current() || el.paused || dragging) { tickAt = Date.now(); return; }
  if (el.currentTime !== tickT) {
    tickT = el.currentTime; tickAt = Date.now();
    if (busy.media === '緩衝中…' && !el.seeking) setBusy('media', '');
    return;
  }
  if (Date.now() - tickAt < 700) return;
  if (!busy.media) setBusy('media', '緩衝中…');
  if (blobs.has(current().id) && !el.src.startsWith('blob:')) start(position());   // 整首已抓好，直接換過去
}, 250);
setInterval(() => {      // 卡住 12 秒沒動就重新連線
  if (document.hidden || !wantPlay || !current() || offline()) { stuckAt = Date.now(); return; }
  if (el.currentTime !== stuckT) { stuckT = el.currentTime; stuckAt = Math.max(stuckAt, Date.now() - 9000); if (stuckT > 0 && !el.paused && el.readyState > 2) stuckAt = Date.now(); return; }
  if (Date.now() - stuckAt < 12000) return;
  stuckAt = Date.now();
  if (++rescues > 3) { rescues = 0; wantPlay = false; el.pause(); paint(); return toast('連線一直不順，請稍後再按播放'); }
  const it = current();
  if (rescues > 1 && grabbing) { grabbing.stop.abort(); grabbing = null; }
  grab(it).then(() => { if (current() === it && wantPlay) start(position()); });
}, 1000);
const offline = () => navigator.onLine === false;
$('seek').oninput = () => { dragging = true; $('tCur').textContent = clock($('seek').value / 1000 * (el.duration || 0)); };
$('seek').onchange = () => { dragging = false; if (isFinite(el.duration)) seekTo($('seek').value / 1000 * el.duration); };
$('play').onclick = toggle;
$('next').onclick = () => { unlock(); step(1); };
$('prev').onclick = () => { unlock(); if (el.currentTime > 5) seekTo(0); else step(-1); };
$('shuffle').onclick = () => {
  opt.shuffle = !opt.shuffle; store.set('shuffle', opt.shuffle);
  const it = current();
  if (it) { queue = opt.shuffle ? mix(queue, it.id) : (plain.some(x => x.id === it.id) ? plain.slice() : queue); qi = queue.findIndex(x => x.id === it.id); saveLast(); }
  paint(); toast(opt.shuffle ? '隨機播放' : '照順序播放');
};
$('loop').onclick = () => {
  opt.loop = { off: 'all', all: 'one', one: 'off' }[opt.loop]; store.set('loop', opt.loop);
  paint(); toast({ off: '不循環', all: '全部循環', one: '單曲循環' }[opt.loop]);
};
let toastTimer;
function toast(t) { $('toast').textContent = t; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2800); }

/* ---------- 全螢幕 ---------- */
// iPhone 內建的全螢幕不能加按鈕，所以自己把影片鋪滿畫面
let full = false, idleTimer = 0;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  if (full) idleTimer = setTimeout(() => { if (wantPlay && !busyText && !dragging) document.body.classList.add('idle'); else wake(); }, 3000);
}
function setFull(on) {
  if (on === full) return;
  full = on;
  document.body.classList.toggle('full', on);
  $('fsBtn').setAttribute('aria-label', on ? '離開全螢幕' : '全螢幕');
  $('fsPath').setAttribute('d', on ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5');
  
  if (on && document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
  if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  wake();
}
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) setFull(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') setFull(false); });
$('fsBtn').onclick = () => setFull(!full);
$('vPlay').onclick = () => { toggle(); wake(); };
$('vNext').onclick = () => { step(1); wake(); };
$('vPrev').onclick = () => { $('prev').onclick(); wake(); };
$('vSeek').oninput = () => { $('seek').value = $('vSeek').value; $('seek').oninput(); $('vCur').textContent = $('tCur').textContent; wake(); };
$('vSeek').onchange = () => { $('seek').value = $('vSeek').value; $('seek').onchange(); };
$('videoBox').onclick = e => {
  if (e.target.closest('button,input,select')) return;
  if (!full) return toggle();
  if (document.body.classList.contains('idle')) wake(); else if (wantPlay) { clearTimeout(idleTimer); document.body.classList.add('idle'); }
};

/* ---------- 登入到期 ---------- */
function needLogin() {
  if (SERVER) return void autoRenew();
  setFull(false);
  wantPlay = false;
  el.pause();
  paint();
  $('renewText').textContent = '登入到期了，重新登入就能接著播';
  $('renewBar').hidden = false;
}
async function autoRenew() {
  const it = current();
  setBusy('page', '重新連線…');
  const ok = await renew();
  setBusy('page', '');
  if (ok) { if (it && it === current()) start(position()); return; }
  if (renewWhy === 'denied') { el.pause(); wantPlay = false; show('login'); $('loginError').textContent = whyText(); $('loginError').hidden = false; return; }
  wantPlay = false; paint(); toast(whyText());
}
setInterval(() => {
  if ($('app').hidden || !token) return;
  if (netDown && !document.hidden) drive('about', { fields: 'user(emailAddress)' }).then(() => $('search').value ? render() : openPath(path)).catch(() => {});
  if (SERVER) { if (!valid(6e5) && navigator.onLine !== false) renew(); return; }
  const left = Math.ceil((token.exp - Date.now()) / 60000);
  if (left <= 10 && left > 0) { $('renewText').textContent = `登入再 ${left} 分鐘到期`; $('renewBar').hidden = false; }
}, 20000);

/* ---------- 按鈕與設定 ---------- */
$('upBtn').onclick = () => { if (path.length > 1) openPath(path.slice(0, -1)); };
$('search').oninput = render;
$('playAll').onclick = () => {
  const q = $('search').value.trim().toLowerCase();
  playList(items.filter(i => i.kind !== 'folder' && (i.name + ' ' + (i.by || '')).toLowerCase().includes(q)));
};
$('renewBtn').onclick = $('renew2').onclick = $('loginBtn').onclick = () => login(false);
$('resumeBtn').onclick = () => {
  if (!offer) { unlock(); return start(startAt); }
  if (loading) loadAt = offer;
  else if (el.readyState > 0) seekTo(offer); else startAt = offer;
  offer = 0;
  $('resumeBar').hidden = true;
};
$('menuBtn').onclick = () => { $('showLyrics').checked = opt.lyrics; $('dlInfo').textContent = savedText(); $('dlClear').hidden = !saved.size; $('account').textContent = SERVER ? '用通關密碼登入，會自動續期' : store.get('mail', '') && '目前帳號：' + store.get('mail', ''); $('folderError').hidden = true; $('menu').showModal(); };
for (const [n, m] of [['a', audio], ['v', video]])
  for (const t of ['play', 'pause', 'playing', 'waiting', 'stalled', 'error', 'ended', 'seeking'])
    m.addEventListener(t, () => (t !== 'stalled' || m.readyState < 3) && note(`${n}.${t} ${m.currentTime.toFixed(1)} rs${m.readyState}${m.error ? ' e' + m.error.code : ''}`));
document.addEventListener('visibilitychange', () => note(document.hidden ? 'HIDDEN' : 'VISIBLE'));
$('copyLog').onclick = async () => {
  const t = [VERSION + ' ' + (tape.managed ? 'managed ' : tape.MS ? 'plain ' : 'none ') + (tape.on ? 'tape ' : 'file ') + navigator.userAgent, `now a${audio.currentTime.toFixed(1)} ${audio.paused} v${video.currentTime.toFixed(1)} ${video.paused} blobs${blobs.size} loop=${opt.loop} ${qi + 1}/${queue.length}`, ...before, '--- 重新開啟 ---', ...logs].join('\n');
  try { await navigator.clipboard.writeText(t); toast('已複製，貼給 Claude 就可以'); } catch { toast('複製失敗，請再按一次'); }
};
$('closeMenu').onclick = () => $('menu').close();
$('showLyrics').onchange = e => { opt.lyrics = e.target.checked; store.set('lyrics', opt.lyrics); lyrics(); };
$('setHere').onclick = () => { const f = path[path.length - 1]; store.set('home', f); $('menu').close(); openPath([f]); addRoot(); toast(`首頁設成「${f.name}」`); };
$('folderForm').onsubmit = async e => {
  e.preventDefault();
  const v = $('folderInput').value.trim();
  const id = (/folders\/([\w-]{10,})/.exec(v) || /[?&]id=([\w-]{10,})/.exec(v) || /^([\w-]{10,})$/.exec(v) || [])[1];
  const bad = t => { $('folderError').textContent = t; $('folderError').hidden = false; };
  if (!id) return bad('這不是資料夾網址。請在 Drive 打開資料夾，複製網址再貼上。');
  try {
    const f = await drive('files/' + id, { fields: 'id,name,mimeType', supportsAllDrives: true });
    if (f.mimeType !== FOLDER) return bad('這是檔案，不是資料夾。');
    const home = { id: f.id, name: f.name };
    store.set('home', home); $('folderInput').value = ''; $('menu').close(); openPath([home]); addRoot();
  } catch (err) {
    if (err instanceof NeedLogin) { $('menu').close(); return needLogin(); }
    bad(err instanceof TypeError ? '連不上網路，請稍後再試。' : err.message);
  }
};
$('logout').onclick = async () => {
  hold = onAir = '';
  el.pause(); queue = []; qi = -1; token = null;
  await kv('readwrite', s => s.delete('token'));
  stopDl();
  await box('readwrite', ['lists'], t => t.objectStore('lists').clear()).catch(() => {});
  for (const k of ['last', 'path', 'home', 'mail', 'pos', 'key']) store.del(k);
  location.replace(HERE);
};
$('setupForm').onsubmit = e => {
  e.preventDefault();
  const v = $('clientInput').value.trim();
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(v)) {
    $('setupError').textContent = '格式不對。用戶端 ID 的結尾是 .apps.googleusercontent.com';
    $('setupError').hidden = false; return;
  }
  store.set('client', v); show('login');
};
$('passForm').onsubmit = async e => {
  e.preventDefault();
  const v = $('passInput').value.trim();
  if (!v) return;
  $('passBtn').disabled = true;
  $('loginError').hidden = true;
  setBusy('page', '確認中…');
  const ok = await renew(v);
  $('passBtn').disabled = false;
  if (!ok) { setBusy('page', ''); $('loginError').textContent = whyText(); $('loginError').hidden = false; return; }
  $('passInput').value = '';
  for (const k of ['path', 'home', 'mail', 'last']) store.del(k);
  boot();
};
$('resetBtn').onclick = () => { $('clientInput').value = clientId(); show('setup'); };
document.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => {
  try { await navigator.clipboard.writeText($(b.dataset.copy).textContent); b.textContent = '已複製'; setTimeout(() => { b.textContent = '複製'; }, 1500); }
  catch { getSelection().selectAllChildren($(b.dataset.copy)); }
});
function show(id) { setBusy('page', ''); for (const p of ['setup', 'login', 'app']) $(p).hidden = p !== id; }
addEventListener('pagehide', saveLast);
addEventListener('pageshow', e => { if (e.persisted) setBusy('page', ''); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { saveLast(); keepAwake(); } else screenOn(); });

const VERSION = '測試 3';
setInterval(() => {
  const b = document.querySelector('.beta'), n = queue.filter(have).length, on = tape.on && !el.paused;
  b.textContent = !on ? '測試版 3：點任何一首歌開始' : n < queue.length ? `準備中 ${n} / ${queue.length}，先不要鎖屏` : `可以鎖屏了。現在是「${letter()}」`;
  b.style.background = on && n === queue.length ? '#1f7a43' : '';
}, 500);
opt.loop = 'all';
$('ver').textContent = VERSION;
/* ---------- 啟動 ---------- */
(async () => {
  $('vOrigin').textContent = location.origin;
  $('vRedirect').textContent = HERE;
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  let err = '';
  try { err = await takeRedirect(); if (!token) token = await kv('readonly', s => s.get('token')); } catch { err = err || '這個瀏覽器不能儲存登入資料，請關閉無痕模式。'; }
  await loadSaved();
  if (SERVER) {
    $('passForm').hidden = false;
    $('loginBtn').hidden = $('resetBtn').hidden = $('renew2').hidden = true;
    $('loginNote').textContent = '輸入通關密碼就能聽，不用登入 Google。';
    if (!store.get('key', '')) { token = null; return show('login'); }
    if (saved.size) return boot();          // 有下載的歌就先打開，連線在背後做
    if (!valid(60000) && !await renew() && renewWhy === 'denied') { token = null; err = whyText(); show('login'); $('loginError').textContent = err; $('loginError').hidden = false; return; }
    return boot();
  }
  if (!clientId()) return show('setup');
  if (!valid()) {
    token = null;
    show('login');
    $('loginError').textContent = err; $('loginError').hidden = !err;
    return;
  }
  boot();
})();
function boot() {
  show('app');
  const last = store.get('last', null);
  if (last?.queue?.[last.qi]) {
    queue = plain = last.queue; qi = last.qi; startAt = last.at || 0;
    $('resumeText').textContent = `上次播到：${title(current())}${startAt ? ' ' + clock(startAt) : ''}`;
    $('resumeBar').hidden = false;
    $('tCur').textContent = clock(startAt);
    paint();
  }
  const home = store.get('home', ROOT);
  const p = store.get('path', null);
  const go = p?.length ? p : [home];
  openPath(SERVER && go.length > 1 && go[0].id === ROOT.id ? go.slice(1) : go);
  addRoot();
  if (!SERVER && !store.get('mail', '')) drive('about', { fields: 'user(emailAddress)' }).then(j => store.set('mail', j.user.emailAddress)).catch(() => {});
}
