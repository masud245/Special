const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Literal path so Vercel bundles index.html with the function
const raw = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const PORT = process.env.PORT || 3000;
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'studyzone-a067d';

/* ---------- Two versions of the page ----------
   1. full   : the creator site (title, logo, social tags, login, builder)
   2. viewer : served for /?m=ID links. It has NO <title>, NO og/twitter tags,
      NO description, NO favicon, NO logo, NO header/footer. So when the link is
      pasted into WhatsApp / Messenger / Telegram etc. no site name or logo shows. */
const strip = (html, tag) => html.replace(new RegExp('<!--' + tag + '_START-->[\\s\\S]*?<!--' + tag + '_END-->', 'g'), '');
const VIEWER_HEAD =
  '<meta name="robots" content="noindex,nofollow,noarchive">' +
  '<meta name="referrer" content="no-referrer">' +
  '<link rel="icon" href="data:,">';
const fullPage = raw;
const viewerPage = ['SITE', 'MAKE', 'CREATOR']
  .reduce(strip, raw)
  .replace(/<!--HEAD_START-->[\s\S]*?<!--HEAD_END-->/, VIEWER_HEAD);

// Kept in memory only: cleared when the server restarts or sleeps
const messages = new Map();
const MAX_MESSAGES = 3000;
const rate = new Map(); // uid -> timestamps (anti-spam only)

const manifest = JSON.stringify({
  name: 'মনের বার্তা',
  short_name: 'মনের বার্তা',
  description: 'প্রিয়জনের জন্য সুন্দর অ্যানিমেটেড বার্তা তৈরি করো আর এক লিঙ্কে শেয়ার করো।',
  start_url: '/',
  display: 'standalone',
  lang: 'bn',
  background_color: '#0f1330',
  theme_color: '#0f1330',
  icons: [{ src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
});

// Logo and favicon are embedded here so they never depend on extra files at deploy time
const GRAD = '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff7aa8"/><stop offset="1" stop-color="#ffc857"/></linearGradient></defs>';
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="মনের বার্তা">' + GRAD +
  '<rect width="64" height="64" rx="16" fill="#1d2250"/>' +
  '<rect x="11" y="21" width="40" height="28" rx="5" fill="none" stroke="url(#g)" stroke-width="3.5"/>' +
  '<path d="M13 24 L31 38 L49 24" fill="none" stroke="url(#g)" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M47 27c-5.500-3.800-8.500-6.500-8.500-9.800a5 5 0 0 1 8.500-3.300 5 5 0 0 1 8.500 3.300c0 3.300-3 6-8.500 9.800z" fill="#ff7aa8" stroke="#1d2250" stroke-width="2.500" stroke-linejoin="round"/></svg>';
const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' + GRAD +
  '<rect width="64" height="64" rx="14" fill="#1d2250"/>' +
  '<rect x="9" y="20" width="42" height="30" rx="6" fill="none" stroke="url(#g)" stroke-width="5"/>' +
  '<path d="M12 24 L30 38 L48 24" fill="none" stroke="url(#g)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M46 28c-6-4-9-7-9-10.500a5.500 5.500 0 0 1 9-3.500 5.500 5.500 0 0 1 9 3.500c0 3.500-3 6.500-9 10.500z" fill="#ff7aa8" stroke="#1d2250" stroke-width="3" stroke-linejoin="round"/></svg>';

// Static assets served from memory
const assets = {
  '/logo.svg': { type: 'image/svg+xml', body: LOGO },
  '/favicon.svg': { type: 'image/svg+xml', body: FAVICON },
  '/favicon.ico': { type: 'image/svg+xml', body: FAVICON },
  '/site.webmanifest': { type: 'application/manifest+json', body: manifest },
  '/robots.txt': { type: 'text/plain; charset=utf-8', body: 'User-agent: *\nAllow: /\nDisallow: /*?m=\n' }
};

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN'
};

const COLOR = /^#[0-9a-f]{6}$/i;
const FONTS = ['Hind Siliguri', 'Galada', 'Atma', 'Tiro Bangla'];
const ANIMS = ['heart', 'balloon', 'flower', 'star', 'party', 'fireworks', 'petals', 'snow', 'fireflies', 'aurora'];

function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY });
  res.end(JSON.stringify(data));
}

/* ---------- Firebase ID-token verification (no extra packages) ---------- */
let certs = null;
let certsExp = 0;
async function getCerts() {
  if (certs && Date.now() < certsExp) return certs;
  const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!r.ok) throw new Error('certs unavailable');
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  certs = await r.json();
  certsExp = Date.now() + (m ? Number(m[1]) : 3600) * 1000;
  return certs;
}
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

async function verifyToken(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('bad token');
  const header = b64json(parts[0]);
  const payload = b64json(parts[1]);
  if (header.alg !== 'RS256') throw new Error('bad alg');
  const cert = (await getCerts())[header.kid];
  if (!cert) throw new Error('unknown key');
  const ok = crypto.createVerify('RSA-SHA256')
    .update(parts[0] + '.' + parts[1])
    .verify(cert, Buffer.from(parts[2], 'base64url'));
  const now = Math.floor(Date.now() / 1000);
  if (!ok ||
      payload.aud !== PROJECT_ID ||
      payload.iss !== 'https://securetoken.google.com/' + PROJECT_ID ||
      !payload.sub || payload.exp <= now || payload.iat > now + 300 ||
      !payload.firebase || payload.firebase.sign_in_provider !== 'google.com') {
    throw new Error('invalid token');
  }
  return { uid: payload.sub, name: payload.name || '', email: payload.email || '' };
}

async function authUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try { return await verifyToken(h.slice(7)); } catch (e) { return null; }
}

function tooFast(uid) {
  const now = Date.now();
  const list = (rate.get(uid) || []).filter((t) => now - t < 60000);
  if (list.length >= 12) { rate.set(uid, list); return true; }
  list.push(now);
  rate.set(uid, list);
  if (rate.size > 5000) rate.delete(rate.keys().next().value);
  return false;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2e6) { const e = new Error('too large'); e.code = 413; throw e; }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch (e) { const err = new Error('bad json'); err.code = 400; throw err; }
}

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const url = u.pathname;

    if (req.method === 'GET' && url === '/healthz') return send(res, 200, { ok: true });

    if (req.method === 'GET' && assets[url]) {
      const a = assets[url];
      res.writeHead(200, { 'Content-Type': a.type, 'Cache-Control': 'public, max-age=86400', ...SECURITY });
      return res.end(a.body);
    }

    // Create a message — login required
    if (req.method === 'POST' && url === '/api/messages') {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      if (tooFast(user.uid)) return send(res, 429, { error: 'slow down' });
      let body;
      try { body = await readJson(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
      const doc = {};
      for (const key of ['n', 'm', 't', 'f']) doc[key] = String(body[key] || '').slice(0, 600);
      if (!doc.n.trim() || !doc.m.trim()) return send(res, 400, { error: 'name and message required' });
      for (const key of ['bg', 'fg', 'nc']) {
        const v = String(body[key] || '');
        doc[key] = COLOR.test(v) ? v : '';
      }
      doc.font = FONTS.includes(body.font) ? body.font : '';
      doc.a = ANIMS.includes(body.a) ? body.a : 'heart';
      doc.s = body.s ? 1 : 0;
      doc.p = String(body.p || '').startsWith('data:image/jpeg;base64,') ? body.p : '';
      const now = Date.now();
      const unlock = Number(body.u);
      doc.u = Number.isFinite(unlock) && unlock > now && unlock < now + 366 * 864e5 ? Math.floor(unlock) : 0;
      // k: 1 = show countdown while locked (default), 0 = hide countdown, message simply opens at the set time
      doc.k = (body.k === 0 || body.k === false || body.k === '0') ? 0 : 1;
      doc.o = user.uid; // owner
      doc.c = now;      // created
      doc.v = 0;        // views
      const id = crypto.randomBytes(6).toString('base64url');
      messages.set(id, doc);
      if (messages.size > MAX_MESSAGES) messages.delete(messages.keys().next().value);
      return send(res, 201, { id });
    }

    // My messages — login required
    if (req.method === 'GET' && url === '/api/my') {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      const list = [];
      for (const [id, d] of messages) {
        if (d.o === user.uid) list.push({ id, n: d.n, t: d.t, c: d.c, v: d.v, u: d.u, k: d.k === 0 ? 0 : 1, s: d.s, p: d.p ? 1 : 0 });
      }
      list.sort((a, b) => b.c - a.c);
      return send(res, 200, { items: list });
    }

    // Delete my message — login required
    if (req.method === 'DELETE' && url.startsWith('/api/messages/')) {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      const id = url.split('/').pop();
      const d = messages.get(id);
      if (!d || d.o !== user.uid) return send(res, 404, { error: 'not found' });
      messages.delete(id);
      return send(res, 200, { ok: true });
    }

    // Read a message — public, the receiver does NOT need to log in
    if (req.method === 'GET' && url.startsWith('/api/messages/')) {
      const d = messages.get(url.split('/').pop());
      if (!d) return send(res, 404, { error: 'not found' });
      const now = Date.now();
      if (d.u && d.u > now) {
        return send(res, 200, { locked: 1, u: d.u, k: d.k === 0 ? 0 : 1, now, n: d.n, bg: d.bg, fg: d.fg, nc: d.nc, font: d.font, a: d.a });
      }
      d.v++;
      const { o, v, c, ...pub } = d;
      return send(res, 200, pub);
    }

    // Pages
    const isViewer = u.searchParams.has('m');
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...SECURITY };
    if (isViewer) {
      headers['Referrer-Policy'] = 'no-referrer';
      headers['X-Robots-Tag'] = 'noindex, nofollow, noarchive';
    }
    res.writeHead(200, headers);
    res.end(isViewer ? viewerPage : fullPage);
  } catch (err) {
    console.error(err.message);
    send(res, 500, { error: 'server error' });
  }
}).listen(PORT, '0.0.0.0', () => console.log('Server running on port ' + PORT));
