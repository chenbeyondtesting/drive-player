/* 把整份清單接成一條不會斷的聲音（ManagedMediaSource / MediaSource）。
   只有一個播放元件；這首還在播時，下一首的資料就接在後面，手機不會因為換歌的空檔而休眠。
   對外看起來仍是「一首一首」：currentTime、duration 都換算成目前這首的。 */
'use strict';
const u32 = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
function boxes(b, s, e) {
  const out = [];
  while (s + 8 <= e) {
    let n = u32(b, s), h = 8;
    if (n === 1) { n = u32(b, s + 8) * 4294967296 + u32(b, s + 12); h = 16; }
    if (n === 0) n = e - s;
    if (n < h || s + n > e) break;
    out.push({ t: String.fromCharCode(b[s + 4], b[s + 5], b[s + 6], b[s + 7]), s, a: s + h, e: s + n });
    s += n;
  }
  return out;
}
const cat = list => { let n = 0; for (const x of list) n += x.length; const r = new Uint8Array(n); n = 0; for (const x of list) { r.set(x, n); n += x.length; } return r; };
const be = (...v) => { const r = new Uint8Array(v.length * 4); v.forEach((x, i) => { r[i * 4] = x >>> 24; r[i * 4 + 1] = x >>> 16; r[i * 4 + 2] = x >>> 8; r[i * 4 + 3] = x; }); return r; };
const mk = (t, ...parts) => { const d = cat(parts); return cat([be(d.length + 8), new Uint8Array([...t].map(c => c.charCodeAt(0))), d]); };
/* 讀 m4a 的目錄，切成約 4 秒一段。聲音資料原封不動，不重新壓縮 */
function parseM4a(buf) {
  const b = new Uint8Array(buf), top = boxes(b, 0, b.length), moov = top.find(x => x.t === 'moov');
  if (!moov || top.some(x => x.t === 'moof')) throw new Error('not plain m4a');
  const kid = (p, t) => boxes(b, p.a, p.e).find(x => x.t === t);
  let tr;
  for (const t of boxes(b, moov.a, moov.e).filter(x => x.t === 'trak')) {
    const mdia = kid(t, 'mdia'), hd = kid(mdia, 'hdlr');
    if (String.fromCharCode(...b.subarray(hd.a + 8, hd.a + 12)) === 'soun') { tr = mdia; break; }
  }
  if (!tr) throw new Error('no sound');
  const mdhd = kid(tr, 'mdhd'), scale = b[mdhd.a] === 1 ? u32(b, mdhd.a + 20) : u32(b, mdhd.a + 12);
  const stbl = kid(kid(tr, 'minf'), 'stbl'), tb = Object.fromEntries(boxes(b, stbl.a, stbl.e).map(x => [x.t, x]));
  const stsd = b.slice(tb.stsd.s, tb.stsd.e), entry = String.fromCharCode(...stsd.subarray(20, 24));
  if (entry !== 'mp4a') throw new Error('codec ' + entry);
  let k = -1;
  for (let i = 24; i < stsd.length - 4; i++) if (stsd[i] === 0x65 && stsd[i + 1] === 0x73 && stsd[i + 2] === 0x64 && stsd[i + 3] === 0x73) { k = i + 8; break; }
  let aot = 2;
  for (; k > 0 && k < stsd.length - 2;) {        // esds 裡一層層找到 AAC 的類型
    const tag = stsd[k++]; let n = 0, c;
    do { c = stsd[k++]; n = (n << 7) | (c & 127); } while (c & 128);
    if (tag === 3) { const f = stsd[k + 2]; k += 3 + (f & 128 ? 2 : 0) + (f & 64 ? 1 + stsd[k + 3] : 0) + (f & 32 ? 2 : 0); }
    else if (tag === 4) { if (stsd[k] !== 0x40) throw new Error('codec ' + stsd[k]); k += 13; }
    else if (tag === 5) { aot = stsd[k] >> 3; break; }
    else k += n;
  }
  const n = u32(b, tb.stsz.a + 8), one = u32(b, tb.stsz.a + 4), size = i => one || u32(b, tb.stsz.a + 12 + i * 4);
  const co = tb.stco || tb.co64, wide = !tb.stco, chunks = u32(b, co.a + 4);
  const at = i => wide ? u32(b, co.a + 8 + i * 8) * 4294967296 + u32(b, co.a + 12 + i * 8) : u32(b, co.a + 8 + i * 4);
  const off = new Float64Array(n), sc = tb.stsc.a, scn = u32(b, sc + 4);
  for (let i = 0, c = 0, r = 0; c < chunks; c++) {
    while (r + 1 < scn && u32(b, sc + 8 + (r + 1) * 12) <= c + 1) r++;
    let p = at(c);
    for (let j = u32(b, sc + 12 + r * 12); j-- && i < n; i++) { off[i] = p; p += size(i); }
  }
  const dur = new Uint32Array(n), ts = tb.stts.a;
  for (let i = 0, r = 0; r < u32(b, ts + 4); r++) for (let c = u32(b, ts + 8 + r * 8), d = u32(b, ts + 12 + r * 8); c-- && i < n; i++) dur[i] = d;
  if (!n || off[n - 1] + size(n - 1) > b.length) throw new Error('cut short');
  const frags = [];
  let from = 0, t0 = 0, t = 0;
  for (let i = 0; i < n; i++) {
    t += dur[i];
    if (t - t0 >= scale * 4 || i === n - 1) { frags.push({ from, to: i + 1, t0, a: t0 / scale, b: t / scale }); from = i + 1; t0 = t; }
  }
  const mat = be(65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000);
  const init = cat([
    mk('ftyp', new TextEncoder().encode('iso5'), be(512), new TextEncoder().encode('iso5iso6mp41')),
    mk('moov',
      mk('mvhd', be(0, 0, 0, scale, 0, 65536, 0x01000000, 0, 0), mat, be(0, 0, 0, 0, 0, 0, 2)),
      mk('trak', mk('tkhd', be(7, 0, 0, 1, 0, 0, 0, 0, 0, 0x01000000), mat, be(0, 0)),
        mk('mdia', mk('mdhd', be(0, 0, 0, scale, 0, 0x55c40000)), mk('hdlr', be(0, 0, 0x736f756e, 0, 0, 0), new Uint8Array(1)),
          mk('minf', mk('smhd', be(0, 0)), mk('dinf', mk('dref', be(0, 1), mk('url ', be(1)))),
            mk('stbl', stsd, mk('stts', be(0, 0)), mk('stsc', be(0, 0)), mk('stsz', be(0, 0, 0)), mk('stco', be(0, 0)))))),
      mk('mvex', mk('trex', be(0, 1, 1, 0, 0, 0)))),
  ]);
  let seq = 0;
  const cut = i => {
    const f = frags[i], c = f.to - f.from, rows = [], body = [];
    for (let j = f.from; j < f.to; j++) { rows.push(dur[j], size(j)); body.push(b.subarray(off[j], off[j] + size(j))); }
    const make = p => mk('moof', mk('mfhd', be(0, ++seq)), mk('traf', mk('tfhd', be(0x020020, 1, 0x02000000)), mk('tfdt', be(0x01000000, Math.floor(f.t0 / 4294967296), f.t0)), mk('trun', be(0x000301, c, p), be(...rows))));
    const m = make(0);
    return cat([make(m.length + 8), mk('mdat', ...body)]);
  };
  return { init, frags, cut, dur: t / scale, mime: `audio/mp4; codecs="mp4a.40.${aot}"` };
}

class Tape {
  constructor(el, app) {
    this.el = el; this.app = app;
    this.MS = self.ManagedMediaSource || self.MediaSource;
    this.managed = !!self.ManagedMediaSource;
    this.on = false; this.bad = new Set(); this.files = new Map(); this.reset();
    const P = HTMLMediaElement.prototype, T = this, nat = n => Object.getOwnPropertyDescriptor(P, n);
    const ct = this.ct = nat('currentTime'), du = nat('duration'), sr = nat('src');
    Object.defineProperty(el, 'currentTime', { get() { return T.on ? T.rel() : ct.get.call(el); }, set(v) { if (T.on) T.seek(v); else ct.set.call(el, v); } });
    Object.defineProperty(el, 'duration', { get() { return T.on ? T.cur ? T.cur.f.dur : NaN : du.get.call(el); } });
    Object.defineProperty(el, 'src', { get() { return T.on ? 'blob:tape' : sr.get.call(el); }, set(v) { T.close(); sr.set.call(el, v); } });
    el.getAttribute = n => n === 'src' && T.on ? 'blob:tape' : Element.prototype.getAttribute.call(el, n);
    this.setSrc = v => sr.set.call(el, v);
    el.addEventListener('timeupdate', () => this.tick());
    el.addEventListener('waiting', () => this.pump());
    setInterval(() => this.tick(), 1000);
  }
  reset() { this.segs = []; this.cur = null; this.ms = this.sb = this.init = this.land = null; this.busy = false; this.AHEAD = 90; this.tries = ''; this.tryN = 0; this.job = (this.job || 0) + 1; }
  can(it) { return !!this.MS && it.kind === 'audio' && /\.m4a$/i.test(it.name) && !this.bad.has(it.id); }
  now() { return this.ct.get.call(this.el); }
  rel() { return this.cur ? this.land ? this.land.at : Math.min(this.cur.f.dur, Math.max(0, this.now() - this.cur.start)) : 0; }
  /* 讀檔並切段；app.bytes 會從手機裡或記憶體拿整首 */
  open(it) {
    if (!this.files.has(it.id)) {
      const p = this.app.bytes(it).then(parseM4a).then(f => { const n = f.frags.findIndex(x => x.b >= 40); if (n >= 0) f.frags.length = n + 1; f.dur = f.frags[f.frags.length - 1].b; return f; });     // 測試用：每首只播 40 秒
      this.files.set(it.id, p);
      p.then(f => { p.ready = f; }, e => { this.app.note('parse ' + e.message); this.files.delete(it.id); if (e.name !== 'TypeError') this.bad.add(it.id); });
    }
    return this.files.get(it.id);
  }
  close() {
    if (!this.on) return;
    this.on = false;
    this.reset();
    this.files.clear();
    if (this.managed) this.el.srcObject = null;
    this.el.loop = true;
  }
  /* 從某一首的某個時間開始。正在播時不停下來：先把新的一段放到後面，再跳過去 */
  async go(it, at) {
    const near = this.on && !this.land && !at && this.segs.find((s, i) => i > this.segs.indexOf(this.cur) && s.it.id === it.id);
    if (near && this.has(near.start)) {
      near.it = it;                                   // 清單重新讀過，換成新的那份
      this.cur = near;
      this.ct.set.call(this.el, near.start + .001);
      this.app.note('tape skip');
      this.pump();
      return true;
    }
    const job = ++this.job;
    let f;
    try { f = await this.open(it); } catch { return job !== this.job; }
    if (job !== this.job) return true;                // 等的時候又換了一首
    if (at > f.dur - 1) at = 0;
    if (!this.MS.isTypeSupported(f.mime)) { this.bad.add(it.id); return false; }
    if (this.on && this.mime !== f.mime) this.close();
    if (!this.on) {
      this.reset();
      const mine = this.job;
      const ms = this.ms = new this.MS();
      this.on = true;
      this.mime = f.mime;
      this.el.loop = false;
      this.el.disableRemotePlayback = true;
      const open = new Promise((ok, no) => { ms.addEventListener('sourceopen', () => ok(), { once: true }); setTimeout(no, 6000, new Error('no open')); });
      if (this.managed) this.el.srcObject = ms; else { const u = URL.createObjectURL(ms); this.setSrc(u); open.then(() => URL.revokeObjectURL(u), () => {}); }
      this.el.play().catch(() => {});                 // 先表明要播，資料到了就出聲
      const s = this.cur = { it, f, start: 0, end: f.dur };
      this.segs = [s];
      this.land = { t: at, at, first: true };
      try { await open; if (mine !== this.job && this.ms !== ms) return true; this.sb = ms.addSourceBuffer(f.mime); }
      catch (e) { this.app.note('tape ' + e.message); if (this.ms === ms) { this.bad.add(it.id); return false; } return true; }
      if (this.managed) this.sb.addEventListener('bufferedchange', () => this.pump());
      this.app.note('tape open ' + (this.managed ? 'managed' : 'plain'));
    } else {
      let top = 0;
      const b = this.sb ? this.sb.buffered : null;
      if (b && b.length) top = b.end(b.length - 1);
      top = Math.ceil(Math.max(top, this.now(), ...this.segs.map(s => s.end)) + 1);
      const s = this.cur = { it, f, start: top, end: top + f.dur };
      this.segs = [s];
      this.land = { t: top + at, at };
    }
    this.pump();
    return true;
  }
  seek(v) {
    if (!this.cur) return;
    const at = Math.min(Math.max(0, v), Math.max(0, this.cur.f.dur - .3));
    if (this.land) { this.land.t = this.cur.start + at; this.land.at = at; }
    else if (this.has(this.cur.start + at)) this.ct.set.call(this.el, this.cur.start + at);
    else this.land = { t: this.cur.start + at, at };           // 還沒載入到那裡：先補好再跳
    this.pump();
  }
  has(t) { const b = this.sb?.buffered; for (let i = 0; b && i < b.length; i++) if (b.start(i) <= t + .1 && b.end(i) > t + .02) return b.end(i); return 0; }
  tick() {
    if (!this.on || this.land || !this.cur) return;
    const t = this.now(), i = this.segs.indexOf(this.cur);
    let k = i;
    while (k + 1 < this.segs.length && t >= this.segs[k + 1].start - .005) k++;
    if (k !== i) { this.cur = this.segs[k]; this.app.cross(this.cur.it); }
    this.pump();
  }
  wait(f) {
    const sb = this.sb;
    return new Promise((ok, no) => {
      const end = e => { sb.removeEventListener('updateend', end); sb.removeEventListener('error', end); e.type === 'error' ? no(new Error('append')) : ok(); };
      sb.addEventListener('updateend', end);
      sb.addEventListener('error', end);
      try { f(sb); } catch (e) { sb.removeEventListener('updateend', end); sb.removeEventListener('error', end); no(e); }
    });
  }
  async trim(keep) {
    const b = this.sb.buffered, t = this.now() - keep;
    if (b.length && b.start(0) < t - 1 && t > 0) { await this.wait(s => s.remove(0, t)); return true; }
    return false;
  }
  async pump() {
    if (this.busy) { this.again = true; return; }
    if (!this.on || !this.sb) return;
    this.busy = true;
    const ms = this.ms;
    try { do { this.again = false; while (this.ms === ms && await this.feed()); } while (this.again && this.ms === ms); }
    catch (e) {
      if (this.ms === ms && this.on) {
        this.app.note('tape ' + e.name + ' ' + e.message);
        if (e.name !== 'InvalidStateError' || ms.readyState === 'closed') { const it = this.cur.it; this.bad.add(it.id); this.app.broken(it); }
      }
    } finally { if (this.ms === ms) this.busy = false; }
  }
  /* 補一小段；回傳 true 代表還要繼續 */
  async feed() {
    const ms = this.ms, sb = this.sb, i = this.segs.indexOf(this.cur);
    // 循環、隨機或清單改了：後面已接好的如果不對就拿掉
    if (!this.land) for (let k = i + 1; k < this.segs.length; k++) {
      const want = this.app.next(this.segs[k - 1].it);
      if (want && want.id === this.segs[k].it.id) continue;
      const from = this.segs[k].start;
      this.app.note('tape replan');
      this.segs.length = k;
      if (sb.buffered.length && sb.buffered.end(sb.buffered.length - 1) > from) { await this.wait(s => s.remove(from, Infinity)); return this.ms === ms; }
      break;
    }
    const pos = this.land ? this.land.t : this.now(), e = this.has(pos) || pos;
    if (this.land && (e > pos + .5 || e >= this.cur.end - .1)) {      // 新的一段準備好了，跳過去
      const l = this.land;
      this.land = null;
      if (!l.first || l.at) this.ct.set.call(this.el, l.t + .001);
      this.app.landed(this.cur.it);
      return true;
    }
    if (e - pos >= this.AHEAD) return this.ms === ms && ms.readyState === 'open' && await this.trim(25);
    let s = this.segs.find(x => e + .04 < x.end && e + .04 >= x.start) || (e < this.segs[0].start ? this.segs[0] : null);
    if (!s) {
      const last = this.segs[this.segs.length - 1], it = this.land ? null : this.app.next(last.it);
      if (it && this.can(it)) {
        if (!this.files.has(it.id) && !this.app.near(it) && last.end - pos > .4) return false;     // 還太遠，晚點再接
        const p = this.open(it);
        if (p.ready && p.ready.mime === this.mime) {
          if (this.segs.length > 2 && this.segs[0] !== this.cur) this.segs.shift();
          this.segs.push({ it, f: p.ready, start: last.end, end: last.end + p.ready.dur });
          for (const id of this.files.keys()) if (!this.segs.some(x => x.it.id === id)) this.files.delete(id);
          return true;
        }
        if (!p.ready) { p.then(() => this.pump(), () => {}); if (last.end - pos > .4) return false; }
      }
      if (!this.land && ms.readyState === 'open') { this.app.note('tape end'); ms.endOfStream(); }
      return false;
    }
    let n = s.f.frags.findIndex(x => s.start + x.b > e + .04);
    const key = s.start + ':' + n;
    if (key === this.tries) { if (++this.tryN > 2) { this.app.note('tape hole'); throw new Error('no progress'); } } else { this.tries = key; this.tryN = 0; }
    try {
      if (this.init !== s) { await this.wait(x => x.appendBuffer(s.f.init)); if (this.ms !== ms) return false; this.init = s; }
      if (sb.timestampOffset !== s.start) sb.timestampOffset = s.start;
      await this.wait(x => x.appendBuffer(s.f.cut(n)));
    } catch (err) {
      if (err.name !== 'QuotaExceededError') throw err;
      this.tries = '';
      this.AHEAD = Math.max(12, (e - pos) * .8);
      this.app.note('tape full, ahead ' + this.AHEAD.toFixed(0));
      return await this.trim(3) && this.ms === ms;
    }
    return this.ms === ms;
  }
}
