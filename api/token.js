// 免登入小程式：核對通關密碼，換一張約 1 小時的 Google Drive「唯讀」通行證。
// 需要在 Vercel 設定兩個環境變數（不要寫在這裡，也不要放上 GitHub）：
//   GOOGLE_KEY  服務帳號金鑰檔的完整內容（JSON）
//   PASSCODE    自己訂的通關密碼，至少 8 個字
const crypto = require('crypto');

const ALLOWED = ['https://chenbeyondtesting.github.io'];
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const sha = s => crypto.createHash('sha256').update(s).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(String(a)), sha(String(b)));
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');

let cached = null;
const misses = new Map();

async function googleToken(key, fresh) {
  if (!fresh && cached && cached.exp - Date.now() > 20 * 60000) return cached;
  const now = Math.floor(Date.now() / 1000);
  const body = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: key.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const jwt = body + '.' + crypto.createSign('RSA-SHA256').update(body).sign(key.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!r.ok) throw new Error('google ' + r.status);
  const j = await r.json();
  cached = { access: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached;
}

module.exports = async (req, res) => {
  const origin = req.headers.origin || '';
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
  if (ALLOWED.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });

  const pass = process.env.PASSCODE || '';
  let key;
  try { key = JSON.parse(process.env.GOOGLE_KEY || ''); } catch {}
  if (!key || !key.private_key || !key.client_email) return res.status(500).json({ error: 'setup_key' });
  if (pass.length < 8) return res.status(500).json({ error: 'setup_passcode' });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0];
  const m = misses.get(ip);
  if (m && m.n >= 10 && Date.now() - m.at < 15 * 60000) return res.status(429).json({ error: 'too_many' });

  // 每支手機存的是由密碼算出來的鑰匙，不是密碼本身；改密碼後舊鑰匙就全部失效
  const device = crypto.createHmac('sha256', sha(key.private_key)).update('device:' + pass).digest('base64url');
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const ok = typeof body.key === 'string' ? same(body.key, device) : typeof body.pass === 'string' && same(body.pass.trim(), pass.trim());
  if (!ok) {
    if (typeof body.pass === 'string') misses.set(ip, { n: (m && Date.now() - m.at < 15 * 60000 ? m.n : 0) + 1, at: Date.now() });
    await new Promise(r => setTimeout(r, 700));
    return res.status(401).json({ error: 'denied' });
  }
  misses.delete(ip);
  try {
    const t = await googleToken(key, body.fresh === true);
    return res.status(200).json({ access: t.access, expires_in: Math.floor((t.exp - Date.now()) / 1000), key: device });
  } catch (e) {
    console.error('token failed:', e.message);
    return res.status(502).json({ error: 'google' });
  }
};
