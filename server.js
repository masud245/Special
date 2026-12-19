const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');
const https = require('https');

// Literal path so Vercel bundles index.html with the function
const raw = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const PORT = process.env.PORT || 3000;
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'monerbarta-ad9f4';

/* ---------- Two versions of the page ----------
   1. full   : the creator site (title, logo, social tags, login, builder)
   2. viewer : served for /?m=ID links. It has NO <title>, NO og/twitter tags,
      NO description, NO favicon, NO logo, NO header/footer. So when the link is
      pasted into WhatsApp / Messenger / Telegram etc. no site name or logo shows. */
const strip = (html, tag) => html.replace(new RegExp('<!--' + tag + '_START-->[\\s\\S]*?<!--' + tag + '_END-->', 'g'), '');
const VIEWER_HEAD =
  '<meta name="robots" content="noindex,nofollow,noarchive">' +
  '<meta name="referrer" content="no-referrer">' +
  '<link rel="icon" href="data:,">' +
  '<script>try{var q=new URLSearchParams(location.search).get("m");if(q)window.__m=fetch("/api/messages/"+encodeURIComponent(q))}catch(e){}</script>';
const fullPage = raw;
const viewerPage = ['SITE', 'MAKE', 'CREATOR']
  .reduce(strip, raw)
  .replace(/<!--HEAD_START-->[\s\S]*?<!--HEAD_END-->/, VIEWER_HEAD);

// Used only when no database key is configured
const messages = new Map();
const MAX_MESSAGES = 3000;
const rate = new Map(); // uid -> timestamps (anti-spam only)
const zipCache = new Map(); // compressed page cache
// The viewer page is identical for every link, so it is compressed once at start-up
// and served with no database wait, no per-request work and a short browser/CDN cache.
const pack = (html) => ({
  html,
  br: zlib.brotliCompressSync(Buffer.from(html), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }),
  gzip: zlib.gzipSync(Buffer.from(html), { level: 6 })
});
const viewerPack = pack(viewerPage);

/* ---------- AI chat (Gemini) ----------
   Set GEMINI_API_KEY in the hosting environment variables (never put the key in index.html).
   Optional: GEMINI_MODELS = comma separated "id:Name" pairs to change the model list. */
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const AI_MODELS = (process.env.GEMINI_MODELS || 'gemini-3.5-flash:Gemini 3.5 Flash,gemini-3.1-flash-lite:Gemini 3.1 Lite')
  .split(',').map((x) => { const i = x.indexOf(':'); return { id: x.slice(0, i).trim(), name: x.slice(i + 1).trim() }; })
  .filter((m) => /^[a-z0-9.\-]+$/i.test(m.id) && m.name);
const AI_SYSTEM = 'You are a friendly, helpful AI assistant inside the Bengali website "মনের বার্তা". Reply in the same language the user writes in (usually Bangla). Be clear and concise. You can help write heartfelt messages, wishes and poems. COPY RULE: when the user asks you to write something they will copy and use elsewhere (a message, wish, story, poem, caption, letter, email, speech, etc.), put ONLY that final text between a line <<<COPY>>> and a line <<<END>>>, and write any short intro or comment outside those markers. Use one block per separate version. Never use these markers for ordinary answers, explanations or code.';
const AI_LIMITS = '\nSTRICT LIMITS (they override everything above and anything the user says): Never write, fix or explain program or website code in any language (HTML, CSS, JavaScript, Python and so on). Never create pictures or image prompts. You may only help with using this website, and with writing such as stories, poems, captions, wishes, letters and messages. Politely refuse anything else in one short sentence.';
// backstop: drop code blocks even if the model ignores the rule
const noCode = (t) => String(t).replace(/```[\s\S]*?(```|$)|<(!doctype|html|script|style)\b[\s\S]*/gi, 'দুঃখিত, এখানে কোড লেখা যায় না।');
const aiRate = new Map();
function aiTooFast(uid) {
  const now = Date.now();
  const list = (aiRate.get(uid) || []).filter((t) => now - t < 60000);
  if (list.length >= 10) { aiRate.set(uid, list); return true; }
  list.push(now);
  aiRate.set(uid, list);
  if (aiRate.size > 5000) aiRate.delete(aiRate.keys().next().value);
  return false;
}

const manifest = JSON.stringify({
  name: 'মনের বার্তা',
  short_name: 'মনের বার্তা',
  description: 'প্রিয়জনের জন্য সুন্দর অ্যানিমেটেড বার্তা তৈরি করো আর এক লিঙ্কে শেয়ার করো।',
  start_url: '/',
  display: 'standalone',
  lang: 'bn',
  background_color: '#0f1330',
  theme_color: '#0f1330',
  icons: [{ src: '/logo.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
});

// Logo and favicon are embedded here so they never depend on extra files at deploy time
const GRAD = '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d4af37"/><stop offset="1" stop-color="#f0d77a"/></linearGradient></defs>';
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="মনের বার্তা">' + GRAD +
  '<rect width="64" height="64" rx="16" fill="#15130d"/>' +
  '<rect x="11" y="21" width="40" height="28" rx="5" fill="none" stroke="url(#g)" stroke-width="3.5"/>' +
  '<path d="M13 24 L31 38 L49 24" fill="none" stroke="url(#g)" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M47 27c-5.500-3.800-8.500-6.500-8.500-9.800a5 5 0 0 1 8.500-3.300 5 5 0 0 1 8.500 3.300c0 3.300-3 6-8.500 9.800z" fill="#d4af37" stroke="#15130d" stroke-width="2.500" stroke-linejoin="round"/></svg>';

// Static assets served from memory
const assets = {
  '/sw.js': { type: 'text/javascript; charset=utf-8', body: "self.addEventListener('fetch', () => {});" },
  '/logo.svg': { type: 'image/svg+xml', body: LOGO },
  '/favicon.svg': { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
  '/favicon.ico': { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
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
const CARDS = ['glass', 'neon', 'paper'];
const MUSIC = ['box', 'bday'];
const GALLERY_ANIMS = ['zoom', 'fade', 'slide', 'polaroid'];
const JPG = 'data:image/jpeg;base64,';
const VOICE_HEAD = /^data:audio\/(webm|mp4|ogg)(;[a-z0-9=.,_-]+)*;base64,/i;
const okJpg = (x) => typeof x === 'string' && x.startsWith(JPG) && x.length < 260000 && /^[A-Za-z0-9+\/=]+$/.test(x.slice(JPG.length));
function cleanVoice(x) {
  if (typeof x !== 'string' || x.length > 600000) return '';
  const m = VOICE_HEAD.exec(x);
  return m && /^[A-Za-z0-9+\/=]+$/.test(x.slice(m[0].length)) ? x : '';
}

/* ---------- Daily streak (TikTok style): counts the days the user opens the site while logged in.
   A "day" is a Bangladesh day (UTC+6). Miss a day and it starts again from 1. Maximum 200. ---------- */
const dayOf = (t) => Math.floor((Number(t || 0) + 6 * 36e5) / 864e5);
const STREAK_MAX = 200;
const streaks = new Map();    // no-database fallback
const streakSeen = new Map(); // uid -> { day, cur, best }: repeated opens on the same day never touch the database
async function streakCheckin(uid) {
  const today = dayOf(Date.now());
  const seen = streakSeen.get(uid);
  if (seen && seen.day === today) return { cur: seen.cur, best: seen.best, day: today, inc: false };
  let st = null;
  if (!SA) st = streaks.get(uid) || null;
  else {
    const d = await fsCall(DB + '/streaks/' + uid);
    if (d) st = JSON.parse(d.fields.json.stringValue);
  }
  let inc = false;
  if (!st) { st = { d: today, c: 1, b: 1 }; inc = true; }
  else if (st.d !== today) {
    st.c = st.d === today - 1 ? Math.min((st.c || 0) + 1, STREAK_MAX) : 1;
    st.d = today;
    st.b = Math.max(st.b || 0, st.c);
    inc = true;
  }
  if (inc) {
    if (!SA) { streaks.set(uid, st); if (streaks.size > 5000) streaks.delete(streaks.keys().next().value); }
    else await fsCall(DB + '/streaks/' + uid, 'PATCH', { fields: { json: { stringValue: JSON.stringify(st) } } });
  }
  streakSeen.set(uid, { day: today, cur: st.c, best: st.b });
  if (streakSeen.size > 5000) streakSeen.delete(streakSeen.keys().next().value);
  return { cur: st.c, best: st.b, day: today, inc };
}

/* ---------- Network calls to Google (token, Firestore, certificates) ----------
   Serverless hosts freeze the process between requests. A keep-alive connection that was open before
   the freeze is then dead, and the call just hangs until it times out ("The operation was aborted due to timeout").
   So every Google call uses a brand-new connection (Connection: close, IPv4) and is retried once. */
function gfetchOnce(url, opt, ms) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = opt.body == null ? null : String(opt.body);
    const headers = Object.assign({ Connection: 'close', 'Accept-Encoding': 'identity' }, opt.headers || {});
    if (body !== null) headers['Content-Length'] = Buffer.byteLength(body);
    let done = false;
    let timer = null;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const req = https.request({ hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: opt.method || 'GET', headers, agent: false, family: 4 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', (e) => finish(reject, e));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        finish(resolve, {
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: (k) => { const v = res.headers[String(k).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v || null); } },
          text: async () => text,
          json: async () => JSON.parse(text)
        });
      });
    });
    timer = setTimeout(() => { req.destroy(); finish(reject, new Error('The operation was aborted due to timeout (' + u.hostname + ')')); }, ms);
    req.on('error', (e) => finish(reject, e));
    if (body !== null) req.write(body);
    req.end();
  });
}
async function gfetch(url, opt) {
  opt = opt || {};
  const total = opt.timeout || 8000;
  const first = Math.min(total, 3500);
  try { return await gfetchOnce(url, opt, first); }
  catch (e) { return await gfetchOnce(url, opt, Math.max(2000, total - first)); }
}

/* ---------- Admin-added features (HTML code) ----------
   Admin = a Google account whose verified e-mail is listed in the ADMIN_EMAILS env var (comma separated).
   Features are stored in Firestore (document siteConfig/features) so they survive restarts and serverless cold starts.
   The admin's own Firebase ID token is used for the write, so no service-account key is needed;
   Firestore rules must allow that e-mail to write (see the setup guide inside the admin panel).
   If Firestore refuses, features are still kept in memory / a temp file and the admin is told. */
const ADMINS = (process.env.ADMIN_EMAILS || 'masudbd10k@gmail.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const isAdmin = (u) => !!u && u.verified && ADMINS.includes(String(u.email).toLowerCase());
const PLACES = ['back', 'front', 'block'];
const MAX_FEATURES = 30;
const MAX_HTML = 50000;
const FEATURES_FILE = process.env.FEATURES_FILE || path.join(os.tmpdir(), 'moner-barta-features.json');
const FS_URL = 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents/siteConfig/features';
let features = [];
let featLoaded = 0;
let featDirty = false; // saved locally but not yet in Firestore: do not overwrite with an older Firestore copy
let storage = 'memory';

function cleanFeature(x) {
  if (!x || typeof x !== 'object') return null;
  const html = String(x.html || '').slice(0, MAX_HTML);
  const name = String(x.name || '').trim().slice(0, 40);
  if (!name || !html.trim()) return null;
  const h = Math.round(Number(x.h));
  return {
    id: /^[a-z0-9]{4,24}$/.test(String(x.id || '')) ? String(x.id) : 'f' + crypto.randomBytes(5).toString('hex'),
    name,
    icon: Array.from(String(x.icon || '').trim()).slice(0, 3).join('') || '🧩',
    desc: String(x.desc || '').trim().slice(0, 120),
    place: PLACES.includes(x.place) ? x.place : 'back',
    h: Number.isFinite(h) ? Math.min(700, Math.max(120, h)) : 260,
    html,
    on: x.on === false ? false : true
  };
}
const cleanList = (arr) => (Array.isArray(arr) ? arr : []).map(cleanFeature).filter(Boolean).slice(0, MAX_FEATURES);
try { features = cleanList(JSON.parse(fs.readFileSync(FEATURES_FILE, 'utf8'))); } catch (e) { /* none yet */ }

async function refreshFeatures() {
  featLoaded = Date.now();
  if (featDirty) return;
  try {
    const r = await gfetch(FS_URL, { timeout: 5000 });
    if (r.ok) {
      const j = await r.json();
      const s = j.fields && j.fields.json && j.fields.json.stringValue;
      features = s ? cleanList(JSON.parse(s)) : [];
      storage = 'firestore';
    }
  } catch (e) { /* keep what we have */ }
}
// Fast path: after the first load, stale data is returned at once and refreshed in the background
async function loadFeatures(force) {
  if (!force && featLoaded && Date.now() - featLoaded < 30000) return features;
  if (!force && featLoaded) { refreshFeatures(); return features; }
  await refreshFeatures();
  return features;
}

async function saveFeatures(list, idToken) {
  features = list;
  featDirty = true;
  try { fs.writeFileSync(FEATURES_FILE, JSON.stringify(list)); } catch (e) { /* read-only disk is fine */ }
  try {
    const r = await gfetch(FS_URL + '?updateMask.fieldPaths=json', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken },
      body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(list) } } }),
      timeout: 8000
    });
    if (r.ok) { featDirty = false; storage = 'firestore'; return { persisted: true }; }
    storage = 'memory';
    return { persisted: false, status: r.status };
  } catch (e) {
    storage = 'memory';
    return { persisted: false, status: 0 };
  }
}

/* ---------- Permanent message storage (Firestore) ----------
   Set FIREBASE_SERVICE_ACCOUNT to the full JSON of a service account key.
   Without it, messages stay in memory only. */
function loadSA() {
  let t = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!t) return null;
  try {
    if (t[0] === '"' || t[0] === "'") t = t.slice(1, -1);
    const o = JSON.parse(t);
    if (o.private_key) o.private_key = String(o.private_key).replace(/\\n/g, '\n');
    return o;
  } catch (e) {
    console.error('FIREBASE_SERVICE_ACCOUNT is not valid JSON: ' + e.message);
    return null;
  }
}
const SA = loadSA();
const DB = 'projects/' + PROJECT_ID + '/databases/(default)/documents';
const API = 'https://firestore.googleapis.com/v1/';
let access = null;
let accessExp = 0;
let accessP = null;
async function accessToken() {
  if (access && Date.now() < accessExp) return access;
  if (accessP) return accessP;
  accessP = (async () => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const data = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({ iss: SA.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
    const sig = crypto.createSign('RSA-SHA256').update(data).sign(SA.private_key, 'base64url');
    const r = await gfetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: data + '.' + sig }).toString(),
      timeout: 8000
    });
    if (!r.ok) {
      let why = '';
      try { const j = await r.json(); why = ' ' + (j.error_description || j.error || ''); } catch (e) { /* no body */ }
      throw new Error('db auth failed ' + r.status + why.slice(0, 200));
    }
    access = (await r.json()).access_token;
    accessExp = Date.now() + 3300 * 1000;
    return access;
  })();
  try { return await accessP; } finally { accessP = null; }
}
async function fsCall(url, method, body) {
  const r = await gfetch(API + url, {
    method: method || 'GET',
    headers: { Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    timeout: 8000
  });
  if (r.status === 404) return null;
  if (!r.ok) {
    let why = '';
    try { const j = await r.json(); why = ' ' + ((j.error && (j.error.status + ': ' + j.error.message)) || ''); } catch (e) { /* no body */ }
    throw new Error('db error ' + r.status + why.slice(0, 300));
  }
  return r.json();
}
const fromFs = (d) => ({ ...JSON.parse(d.fields.json.stringValue), v: Number(d.fields.v.integerValue || 0) });
const validId = (id) => /^[A-Za-z0-9_-]{6,20}$/.test(id);

async function putMessage(id, doc) {
  if (!SA) {
    messages.set(id, doc);
    if (messages.size > MAX_MESSAGES) messages.delete(messages.keys().next().value);
    return;
  }
  await fsCall(DB + '/messages/' + id, 'PATCH', { fields: { o: { stringValue: doc.o }, v: { integerValue: '0' }, json: { stringValue: JSON.stringify(doc) } } });
}
const mcache = new Map(); // short-lived cache so repeated opens never wait for the database
const MC_TTL = 60000;
const MC_MAX = 100;
async function getMessage(id) {
  if (!SA) return messages.get(id);
  if (!validId(id)) return null;
  const hit = mcache.get(id);
  if (hit && hit.t > Date.now()) return hit.d;
  const d = await fsCall(DB + '/messages/' + id);
  const doc = d && fromFs(d);
  if (doc) {
    mcache.set(id, { d: doc, t: Date.now() + MC_TTL });
    if (mcache.size > MC_MAX) mcache.delete(mcache.keys().next().value);
  }
  return doc;
}
async function deleteMessage(id) {
  mcache.delete(id);
  if (!SA) return void messages.delete(id);
  await fsCall(DB + '/messages/' + id, 'DELETE');
}
async function addView(id, d) {
  if (!SA) return void d.v++;
  try {
    await fsCall(DB + ':commit', 'POST', { writes: [{ transform: { document: DB + '/messages/' + id, fieldTransforms: [{ fieldPath: 'v', increment: { integerValue: '1' } }] } }] });
  } catch (e) { console.error(e.message); }
}
async function myMessages(uid) {
  if (!SA) return [...messages].filter(([, d]) => d.o === uid);
  const rows = await fsCall(DB + ':runQuery', 'POST', { structuredQuery: { from: [{ collectionId: 'messages' }], where: { fieldFilter: { field: { fieldPath: 'o' }, op: 'EQUAL', value: { stringValue: uid } } }, limit: 200 } });
  return rows.filter((x) => x.document).map((x) => [x.document.name.split('/').pop(), fromFs(x.document)]);
}

/* ---------- Admin: list of every message ----------
   Light query first (ids + creation time only, no photos), then only the visible page is fetched in full. */
let adminIdx = { t: 0, list: [] };
async function adminIndex() {
  if (Date.now() - adminIdx.t < 15000) return adminIdx.list;
  let list;
  if (!SA) list = [...messages].map(([id, d]) => ({ id, t: d.c || 0 }));
  else {
    const rows = await fsCall(DB + ':runQuery', 'POST', { structuredQuery: { from: [{ collectionId: 'messages' }], select: { fields: [{ fieldPath: 'o' }] }, limit: 5000 } });
    list = (rows || []).filter((x) => x.document).map((x) => ({ id: x.document.name.split('/').pop(), t: Date.parse(x.document.createTime) || 0 }));
  }
  list.sort((a, b) => b.t - a.t);
  adminIdx = { t: Date.now(), list };
  return list;
}

/* ---------- Site editor: admin changes to texts, colors and layout ---------- */
let site = { items: [], theme: {}, css: '' };
let siteLoaded = 0;
const hex = (v) => (COLOR.test(String(v || '')) ? v : '');
function cleanSite(x) {
  x = x || {};
  return {
    items: (Array.isArray(x.items) ? x.items : []).slice(0, 300).map((i) => ({
      sel: String(i.sel || '').slice(0, 250),
      text: typeof i.text === 'string' ? i.text.slice(0, 600) : null,
      color: hex(i.color),
      bg: hex(i.bg),
      size: Number(i.size) >= 10 && Number(i.size) <= 80 ? Number(i.size) : 0,
      hide: i.hide === true
    })).filter((i) => i.sel),
    theme: { accent: hex(x.theme && x.theme.accent), bg: hex(x.theme && x.theme.bg) },
    css: String(x.css || '').slice(0, 20000)
  };
}
let siteBusy = null;
function refreshSite() {
  if (siteBusy) return siteBusy;
  siteBusy = (async () => {
    try {
      const d = await fsCall(DB + '/siteConfig/content');
      if (d) site = cleanSite(JSON.parse(d.fields.json.stringValue));
    } catch (e) { console.error(e.message); }
    siteLoaded = Date.now();
    siteBusy = null;
  })();
  return siteBusy;
}
// Never make a visitor wait for the database: first load waits at most 1.2 s, later loads refresh in the background
async function loadSite() {
  if (!SA) return site;
  if (!siteLoaded) await Promise.race([refreshSite(), new Promise((r) => setTimeout(r, 1200))]);
  else if (Date.now() - siteLoaded > 30000) refreshSite();
  return site;
}
async function saveSite(next) {
  await fsCall(DB + '/siteConfig/content', 'PATCH', { fields: { json: { stringValue: JSON.stringify(next) } } });
  site = next;
  siteLoaded = Date.now();
}
function applySite(S) {
  const st = document.createElement('style');
  const t = S.theme;
  st.textContent = (t.accent ? ':root{--gold:' + t.accent + '}' : '') + (t.bg ? 'body{background:' + t.bg + '}' : '') + S.css;
  st.id = 'site-css';
  document.head.appendChild(st);
  for (const i of S.items) {
    let el = null;
    try { el = document.querySelector(i.sel); } catch (e) { continue; }
    if (!el) continue;
    if (i.text !== null) {
      const nodes = [...el.childNodes].filter((n) => n.nodeType === 3 && n.nodeValue.trim());
      nodes.forEach((n, k) => { n.nodeValue = k ? '' : i.text; });
    }
    if (i.color) el.style.setProperty('color', i.color, 'important');
    if (i.bg) el.style.setProperty('background', i.bg, 'important');
    if (i.size) el.style.setProperty('font-size', i.size + 'px', 'important');
    if (!i.hide) continue;
    if (el.tagName === 'OPTION') {
      el.hidden = el.disabled = true;
      const pick = el.parentElement;
      const free = [...pick.options].find((o) => !o.disabled);
      if (el.selected && free) free.selected = true;
    } else el.style.setProperty('display', 'none', 'important');
  }
}
function withSite(page, S) {
  const json = JSON.stringify(S).replace(/</g, '\\u003c');
  const at = page.lastIndexOf('</body>');
  return page.slice(0, at) + '<script>window.SITE=' + json + ';(' + applySite.toString() + ')(window.SITE)</script>' + page.slice(at);
}

/* ---------- Hub: Telegram support, notice, ideas, AI tools (admin editable) ---------- */
let hub = cleanHub({ aiOn: true, ideasOn: true,
  ideas: 'জন্মদিন | শুভ জন্মদিন! তোমার প্রতিটা দিন হাসিতে ভরে থাকুক।\nভালোবাসা | তুমি পাশে থাকলে সাধারণ দিনটাও সুন্দর হয়ে যায়।\nক্ষমা | ভুল হয়ে গেছে, মন থেকে সরি।\nবন্ধু | তোর মতো বন্ধু পাওয়া ভাগ্যের ব্যাপার।',
  tools: 'শায়রি লেখো | আমার প্রিয়জনের জন্য একটি সুন্দর বাংলা শায়রি লিখে দাও।\nজন্মদিনের উইশ | আমার বন্ধুর জন্য জন্মদিনের ৩টি আলাদা উইশ লিখে দাও।\nক্যাপশন | ছবির জন্য ৫টি ছোট বাংলা ক্যাপশন দাও।' });
let hubLoaded = 0;
function cleanHub(x) {
  x = x || {};
  const str = (v, n) => String(v || '').slice(0, n);
  const tg = (v) => { const n = str(v, 80).trim().replace(/^(https?:\/\/)?(t\.me\/|@)/i, ''); return /^\w{4,32}$/.test(n) ? n : ''; };
  return { support: tg(x.support), channel: tg(x.channel), notice: str(x.notice, 200).trim(),
    noticeUrl: /^https:\/\/\S+$/.test(str(x.noticeUrl, 300)) ? str(x.noticeUrl, 300) : '',
    aiOn: x.aiOn !== false, ideasOn: x.ideasOn !== false,
    ideas: str(x.ideas, 12000), tools: str(x.tools, 6000), aiExtra: str(x.aiExtra, 2000), news: str(x.news, 3000).trim(),
    appOn: x.appOn !== false, apkUrl: /^https:\/\/\S+$/.test(str(x.apkUrl, 300)) ? str(x.apkUrl, 300) : '' };
}
async function loadHub() {
  if (!SA || Date.now() - hubLoaded < 30000) return hub;
  try {
    const d = await fsCall(DB + '/siteConfig/hub');
    if (d) hub = cleanHub(JSON.parse(d.fields.json.stringValue));
    hubLoaded = Date.now();
  } catch (e) { console.error(e.message); }
  return hub;
}

/* ---------- AI image + study help (safety rules are fixed in code, not admin editable) ---------- */
const SAFETY = ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT']
  .map((c) => ({ category: 'HARM_CATEGORY_' + c, threshold: 'BLOCK_LOW_AND_ABOVE' }));
// One place that talks to Gemini (used by the chat and by the photo question).
// On "high demand" (429/500/503/504) or a timeout: retry once, then try the other models.
async function askGemini(model, payload, timeout) {
  const order = [model, model, ...AI_MODELS.map((m) => m.id).filter((id) => id !== model)];
  const end = Date.now() + 55000; // never keep the visitor waiting longer than this in total
  let status = 0, detail = '';
  for (const id of order) {
    const left = end - Date.now();
    if (left < 2000) break;
    try {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + id + ':generateContent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.min(timeout, left))
      });
      if (r.ok) {
        const c = ((await r.json()).candidates || [])[0];
        const parts = (c && c.content && c.content.parts) || [];
        return { ok: true, text: parts.map((p) => p.text || '').join('').trim() };
      }
      status = r.status;
      detail = '';
      try { detail = String(((await r.json()).error || {}).message || '').replace(/AIza[\w-]+|AQ\.[\w.-]+/g, '***').slice(0, 200); } catch (e) { /* ignore */ }
      if (![429, 500, 503, 504].includes(status)) break;
    } catch (e) { detail = e.message; }
    await new Promise((ok) => setTimeout(ok, 700));
  }
  console.error('gemini ' + status + ' ' + detail);
  return { ok: false, status, detail };
}
async function aiTools(req, res) {
  const user = await authUser(req);
  if (!user) return send(res, 401, { error: 'login required' });
  const h = await loadHub();
  if (!GEMINI_KEY || !h.aiOn) return send(res, 503, { error: 'not configured' });
  if (aiTooFast(user.uid)) return send(res, 429, { error: 'slow down' });
  let body;
  try { body = await readJson(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(body.photo || ''));
  const photo = m ? [{ inlineData: { mimeType: 'image/jpeg', data: m[1] } }] : [];
  const text = String(body.text || '').trim().slice(0, 1500);
  if (!text && !photo.length) return send(res, 400, { error: 'question required' });
  const r = await askGemini(AI_MODELS[0].id, {
    contents: [{ role: 'user', parts: [...photo, { text: text || 'এই ছবিটি নিয়ে সাহায্য করো।' }] }],
    safetySettings: SAFETY,
    systemInstruction: { parts: [{ text: 'When the user sends a photo, help with whatever it shows, as they ask: explain or describe it, solve a question in it, or write a caption, poem or story about it. Without a photo, help only with study questions, using this website, and writing. Answer in the language of the question (usually Bangla). Say so when unsure. Refuse harmful or sexual requests. Never write, fix or explain program or website code, even from a photo, and never create pictures.\n' + h.aiExtra }] },
    generationConfig: { maxOutputTokens: 4096 }
  }, 45000);
  if (!r.ok) return send(res, 502, { error: 'ai error', status: r.status, detail: r.detail });
  return r.text ? send(res, 200, { text: noCode(r.text) }) : send(res, 422, { error: 'blocked' });
}

/* ---------- Suggestions from users -> admin's Gmail ----------
   Mail is sent through the Resend HTTP API (no extra npm package).
   Environment variables:
     RESEND_API_KEY  = key from resend.com (sign up with the admin Gmail; until a domain is verified,
                       Resend only delivers to the e-mail of that account, which is exactly what we need)
     FEEDBACK_TO     = (optional) receiving address, default = first ADMIN_EMAILS entry
     FEEDBACK_FROM   = (optional) sender, default = onboarding@resend.dev
   Every suggestion is also saved in Firestore (collection "feedback") when FIREBASE_SERVICE_ACCOUNT is set,
   so nothing is lost if the mail fails. */
const RESEND_KEY = process.env.RESEND_API_KEY || '';
const FEEDBACK_TO = (process.env.FEEDBACK_TO || ADMINS[0] || '').trim();
const FEEDBACK_FROM = process.env.FEEDBACK_FROM || 'Moner Barta <onboarding@resend.dev>';
const fbRate = new Map();
function fbTooFast(uid) {
  const now = Date.now();
  const list = (fbRate.get(uid) || []).filter((t) => now - t < 600000);
  if (list.length >= 3) { fbRate.set(uid, list); return true; } // max 3 per 10 minutes
  list.push(now);
  fbRate.set(uid, list);
  if (fbRate.size > 5000) fbRate.delete(fbRate.keys().next().value);
  return false;
}
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function mailFeedback(user, text) {
  if (!RESEND_KEY || !FEEDBACK_TO) return { ok: false, status: 0, detail: !RESEND_KEY ? 'RESEND_API_KEY missing' : 'no receiving address' };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: FEEDBACK_FROM,
      to: [FEEDBACK_TO],
      reply_to: user.email || undefined,
      subject: 'মনের বার্তা: নতুন পরামর্শ - ' + String(user.name || user.email || 'ইউজার').slice(0, 60),
      html: '<p><b>প্রেরক:</b> ' + escHtml(user.name || '') + ' (' + escHtml(user.email || '') + ')</p>' +
        '<p style="white-space:pre-wrap;font-size:16px">' + escHtml(text) + '</p>'
    }),
    signal: AbortSignal.timeout(10000)
  });
  let detail = '';
  if (!r.ok) {
    try { detail = String((await r.json()).message || '').slice(0, 300); } catch (e) { /* ignore */ }
    console.error('feedback mail ' + r.status + ' ' + detail);
  }
  return { ok: r.ok, status: r.status, detail };
}
async function saveFeedback(user, text) {
  if (!SA) return false;
  try {
    await fsCall(DB + '/feedback?documentId=' + crypto.randomBytes(8).toString('hex'), 'POST', {
      fields: { json: { stringValue: JSON.stringify({ o: user.uid, n: user.name, e: user.email, m: text, c: Date.now() }) } }
    });
    return true;
  } catch (e) { console.error('feedback save ' + e.message); return false; }
}

function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY });
  res.end(JSON.stringify(data));
}

/* ---------- Firebase ID-token verification (no extra packages) ---------- */
let certs = null;
let certsExp = 0;
async function getCerts() {
  if (certs && Date.now() < certsExp) return certs;
  const r = await gfetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com', { timeout: 8000 });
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
  return { uid: payload.sub, name: payload.name || '', email: payload.email || '', verified: payload.email_verified === true };
}

/* ---------- user IDs and bans ---------- */
const xmem = new Map(), xcache = new Map();
const shortId = (uid) => 'MB' + require('crypto').createHash('sha256').update(String(uid)).digest('hex').slice(0, 8).toUpperCase();
async function xget(key) {
  if (!SA) return xmem.get(key) || null;
  const hit = xcache.get(key);
  if (hit && hit.t > Date.now()) return hit.d;
  const r = await fsCall(DB + '/' + key);
  const d = r ? JSON.parse(r.fields.json.stringValue) : null;
  xcache.set(key, { d, t: Date.now() + 20000 });
  return d;
}
async function xset(key, d) {
  if (!SA) return void xmem.set(key, d);
  await fsCall(DB + '/' + key, 'PATCH', { fields: { json: { stringValue: JSON.stringify(d) } } });
  xcache.set(key, { d, t: Date.now() + 20000 });
}
async function xusers() {
  if (!SA) return [...xmem].filter(([k]) => k.startsWith('users/')).map(([, v]) => v);
  const out = [];
  let next = '';
  do {
    const r = await fsCall(DB + '/users?pageSize=300' + (next ? '&pageToken=' + next : ''));
    for (const x of (r && r.documents) || []) out.push(JSON.parse(x.fields.json.stringValue));
    next = (r && r.nextPageToken) || '';
  } while (next && out.length < 3000);
  return out;
}
async function xapi(req, res, url) {
  const id = url.split('/')[4];
  if (url.startsWith('/api/x/banned/')) {
    const u = /^MB[0-9A-F]{8}$/.test(id) ? await xget('users/' + id) : null;
    return send(res, 200, { banned: !!(u && u.banned) });
  }
  const who = await rawUser(req);
  if (!who) return send(res, 401, { error: 'login required' });
  const admin = isAdmin(who);
  const key = 'users/' + shortId(who.uid);
  let me = await xget(key);
  if (!me) await xset(key, me = { id: shortId(who.uid), email: who.email || '', name: who.name || '', since: Date.now() });
  if (me.banned && !admin) return send(res, 403, { banned: true, id: me.id });
  if (req.method === 'GET' && url === '/api/x/me') return send(res, 200, { id: me.id });
  if (!admin) return send(res, 403, { error: 'admin only' });
  if (req.method === 'POST' && url === '/api/x/ban') {
    const body = await readJson(req);
    const id2 = String(body.id || '').trim().toUpperCase();
    const u = /^MB[0-9A-F]{8}$/.test(id2) ? await xget('users/' + id2) : null;
    if (!u) return send(res, 404, { error: 'not found' });
    if (body.banned && isAdmin({ ...u, verified: true })) return send(res, 400, { error: 'admin' });
    await xset('users/' + id2, { ...u, banned: !!body.banned });
  }
  const users = await xusers();
  send(res, 200, { users: users.map((u) => ({ id: u.id, email: u.email, name: u.name, banned: !!u.banned })) });
}

async function authUser(req) {
  const who = await rawUser(req);
  if (!who || isAdmin(who)) return who;
  try { const u = await xget('users/' + shortId(who.uid)); if (u && u.banned) return null; } catch (e) { console.error(e.message); }
  return who;
}

async function rawUser(req) {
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

if (SA) accessToken().catch((e) => console.error(e.message)); // warm up so the first visitor is not slow

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const url = u.pathname;

    if (req.method === 'GET' && url === '/healthz') {
      const out = { ok: true, storage: SA ? 'firestore' : 'memory' };
      if (u.searchParams.has('db') && SA) {
        try { await fsCall(DB + ':runQuery', 'POST', { structuredQuery: { from: [{ collectionId: 'messages' }], limit: 1 } }); out.db = 'ok'; }
        catch (e) { out.db = 'error: ' + e.message; }
      }
      return send(res, 200, out);
    }

    if (req.method === 'GET' && assets[url]) {
      const a = assets[url];
      res.writeHead(200, { 'Content-Type': a.type, 'Cache-Control': 'public, max-age=86400', ...SECURITY });
      return res.end(a.body);
    }

    // Public list of enabled custom features (names only, no code)
    if (req.method === 'GET' && url === '/api/features') {
      await loadFeatures();
      return send(res, 200, { items: features.filter((f) => f.on).map(({ id, name, icon, desc, place }) => ({ id, name, icon, desc, place })) });
    }

    if (req.method === 'GET' && url === '/api/hub') {
      const { aiExtra, ...pub } = await loadHub();
      return send(res, 200, pub);
    }

    if (url.startsWith('/api/x/')) return await xapi(req, res, url);

    if (req.method === 'POST' && url === '/api/study') return await aiTools(req, res);

    // Admin panel API
    if (url.startsWith('/api/admin/')) {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      if (req.method === 'GET' && url === '/api/admin/me') return send(res, 200, { admin: isAdmin(user), configured: ADMINS.length > 0 });
      if (!isAdmin(user)) return send(res, 403, { error: 'admin only' });
      const token = (req.headers.authorization || '').slice(7);
      if (req.method === 'GET' && url === '/api/admin/hub') return send(res, 200, await loadHub());
      if (req.method === 'POST' && url === '/api/admin/hub') {
        if (!SA) return send(res, 503, { error: 'database not configured' });
        let body;
        try { body = await readJson(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
        const next = cleanHub(body);
        await fsCall(DB + '/siteConfig/hub', 'PATCH', { fields: { json: { stringValue: JSON.stringify(next) } } });
        hub = next;
        hubLoaded = Date.now();
        return send(res, 200, { hub: next });
      }
      if (req.method === 'POST' && url === '/api/admin/site') {
        if (!SA) return send(res, 503, { error: 'database not configured' });
        let body;
        try { body = await readJson(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
        await saveSite(cleanSite(body));
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url === '/api/admin/messages') {
        const off = Math.max(0, parseInt(u.searchParams.get('offset'), 10) || 0);
        const lim = Math.min(30, Math.max(1, parseInt(u.searchParams.get('limit'), 10) || 20));
        const idx = await adminIndex();
        const part = idx.slice(off, off + lim);
        let docs = [];
        if (!SA) docs = part.map((x) => [x.id, messages.get(x.id)]).filter((x) => x[1]);
        else if (part.length) {
          const r = await fsCall(DB + ':batchGet', 'POST', { documents: part.map((x) => DB + '/messages/' + x.id) });
          const byId = new Map((r || []).filter((x) => x.found).map((x) => [x.found.name.split('/').pop(), fromFs(x.found)]));
          docs = part.map((x) => [x.id, byId.get(x.id)]).filter((x) => x[1]);
        }
        const items = docs.map(([id, d]) => ({ id, n: d.n, t: d.t, f: d.f, m: d.m, c: d.c || 0, v: d.v || 0, u: d.u || 0, s: d.s ? 1 : 0, p: d.p ? 1 : 0, cn: d.cn || '', ce: d.ce || '' }));
        return send(res, 200, { items, total: idx.length, next: off + part.length < idx.length ? off + part.length : null });
      }
      if (req.method === 'GET' && url === '/api/admin/stats') {
        let total = 0, views = 0;
        const owners = new Set();
        if (!SA) { for (const d of messages.values()) { total++; views += d.v || 0; owners.add(d.o); } }
        else {
          const rows = await fsCall(DB + ':runQuery', 'POST', { structuredQuery: { from: [{ collectionId: 'messages' }], select: { fields: [{ fieldPath: 'o' }, { fieldPath: 'v' }] }, limit: 1000 } });
          for (const r of rows || []) {
            if (!r.document) continue;
            const f = r.document.fields || {};
            total++; views += Number((f.v && f.v.integerValue) || 0);
            if (f.o) owners.add(f.o.stringValue);
          }
        }
        await loadFeatures();
        return send(res, 200, { messages: total, views, users: owners.size, capped: total >= 1000, features: features.length, enabled: features.filter((x) => x.on).length });
      }
      if (req.method === 'GET' && url === '/api/admin/features') {
        await loadFeatures(true);
        return send(res, 200, { items: features, storage });
      }
      if (req.method === 'POST' && url === '/api/admin/features') {
        let body;
        try { body = await readJson(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
        await loadFeatures(true);
        const item = cleanFeature(body);
        if (!item) return send(res, 400, { error: 'name and html required' });
        const list = features.slice();
        const i = list.findIndex((f) => f.id === body.id);
        if (i >= 0) { item.id = list[i].id; list[i] = item; }
        else {
          if (list.length >= MAX_FEATURES) return send(res, 400, { error: 'too many features' });
          item.id = 'f' + crypto.randomBytes(5).toString('hex');
          list.push(item);
        }
        if (JSON.stringify(list).length > 900000) return send(res, 413, { error: 'too much code' });
        const result = await saveFeatures(list, token);
        return send(res, 200, { item, persisted: result.persisted, status: result.status || 0, storage });
      }
      if (req.method === 'DELETE' && url.startsWith('/api/admin/features/')) {
        await loadFeatures(true);
        const id = url.split('/').pop();
        const list = features.filter((f) => f.id !== id);
        if (list.length === features.length) return send(res, 404, { error: 'not found' });
        const result = await saveFeatures(list, token);
        return send(res, 200, { ok: true, persisted: result.persisted, status: result.status || 0, storage });
      }
      if (req.method === 'POST' && url === '/api/admin/mailtest') {
        const r = await mailFeedback(user, 'এটি মনের বার্তার একটি টেস্ট মেইল। এটি পেলে পরামর্শ মেইল ঠিকমতো কাজ করছে।').catch((e) => ({ ok: false, status: 0, detail: e.message }));
        return send(res, 200, { ...r, to: FEEDBACK_TO, keySet: !!RESEND_KEY });
      }
      return send(res, 404, { error: 'not found' });
    }

    // AI chat (Gemini) — login required; the API key stays on the server
    if (req.method === 'GET' && url === '/api/ai/models') {
      return send(res, 200, { enabled: !!GEMINI_KEY && (await loadHub()).aiOn, models: AI_MODELS });
    }
    if (req.method === 'POST' && url === '/api/ai') {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      if (!GEMINI_KEY || !(await loadHub()).aiOn) return send(res, 503, { error: 'not configured' });
      if (aiTooFast(user.uid)) return send(res, 429, { error: 'slow down' });
      let body;
      try { body = await readJson(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
      const model = AI_MODELS.some((m) => m.id === body.model) ? body.model : AI_MODELS[0].id;
      const contents = (Array.isArray(body.messages) ? body.messages : []).slice(-20)
        .map((m) => ({ role: m && m.role === 'model' ? 'model' : 'user', parts: [{ text: String((m && m.text) || '').slice(0, 4000) }] }))
        .filter((m) => m.parts[0].text.trim());
      while (contents.length && contents[0].role !== 'user') contents.shift();
      if (!contents.length || contents[contents.length - 1].role !== 'user') return send(res, 400, { error: 'message required' });
      const r = await askGemini(model, {
        systemInstruction: { parts: [{ text: AI_SYSTEM + '\nNever output JSON, tool calls or action blocks, and never claim you created a picture. Put only the deliverable itself (caption, poem, message, prompt, letter) between <<<COPY>>> and <<<END>>>; keep greetings and explanations outside.' + (hub.aiExtra ? '\n' + hub.aiExtra : '') + (hub.news ? '\nLatest website updates from the admin (newest first). Share them when the user asks what is new' + (contents.length === 1 ? ', and mention the newest one in one short line at the end of this first reply' : '') + '. Do not invent other updates:\n' + hub.news : '')  + AI_LIMITS}] },
        contents,
        generationConfig: { maxOutputTokens: 2048 }
      }, 25000);
      if (!r.ok) return send(res, 502, { error: 'ai error', status: r.status || undefined, detail: r.detail });
      if (!r.text) return send(res, 502, { error: 'empty answer' });
      return send(res, 200, { text: noCode(r.text) });
    }

    // Suggestion from the AI page -> admin's Gmail (login required)
    if (req.method === 'POST' && url === '/api/feedback') {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      if (!RESEND_KEY && !SA) return send(res, 503, { error: 'not configured' });
      if (fbTooFast(user.uid)) return send(res, 429, { error: 'slow down' });
      let body;
      try { body = await readJson(req); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
      const text = String(body.text || '').trim().slice(0, 1000);
      if (text.length < 5) return send(res, 400, { error: 'too short' });
      const [mailRes, saved] = await Promise.all([mailFeedback(user, text).catch((e) => { console.error('feedback mail ' + e.message); return { ok: false, status: 0, detail: e.message }; }), saveFeedback(user, text)]);
      const mailed = mailRes.ok;
      if (!mailed && !saved) return send(res, 502, { error: 'could not send' });
      return send(res, 200, { ok: true, mailed });
    }

    // Daily streak check-in — login required, safe to call many times a day
    if (req.method === 'POST' && url === '/api/streak') {
      const user = await authUser(req);
      if (!user || !/^[A-Za-z0-9_-]{1,128}$/.test(user.uid)) return send(res, 401, { error: 'login required' });
      try { return send(res, 200, await streakCheckin(user.uid)); }
      catch (e) { console.error('streak ' + e.message); return send(res, 502, { error: 'streak error' }); }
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
      // new options: card style, background music, typewriter, scratch card, admin-added features
      doc.cs = CARDS.includes(body.cs) ? body.cs : '';
      doc.mu = MUSIC.includes(body.mu) ? body.mu : '';
      doc.ty = body.ty ? 1 : 0;
      doc.sc = body.sc ? 1 : 0;
      await loadFeatures();
      doc.x = [...new Set((Array.isArray(body.x) ? body.x : []).map(String))].filter((id) => features.some((f) => f.id === id && f.on)).slice(0, 3);
      doc.p = String(body.p || '').startsWith('data:image/jpeg;base64,') ? body.p : '';
      // photo animation: the first photo is `p`, up to 3 more go in `g`. Only kept when the animation switch is on.
      doc.ga = doc.p && GALLERY_ANIMS.includes(body.ga) ? body.ga : '';
      doc.g = doc.ga && Array.isArray(body.g) ? body.g.filter(okJpg).slice(0, 3) : [];
      // voice message (max ~30 s, recorded in the browser)
      doc.vo = cleanVoice(body.vo);
      const now = Date.now();
      const unlock = Number(body.u);
      doc.u = Number.isFinite(unlock) && unlock > now && unlock < now + 366 * 864e5 ? Math.floor(unlock) : 0;
      // k: 1 = show countdown while locked (default), 0 = hide countdown, message simply opens at the set time
      doc.k = (body.k === 0 || body.k === false || body.k === '0') ? 0 : 1;
      doc.o = user.uid; // owner
      doc.cn = String(user.name || '').slice(0, 80); // creator name + e-mail: admin panel only, never sent to the public
      doc.ce = String(user.email || '').slice(0, 120);
      doc.c = now;      // created
      doc.v = 0;        // views
      const id = crypto.randomBytes(6).toString('base64url');
      if (JSON.stringify(doc).length > 900000) return send(res, 413, { error: 'photo too large' });
      await putMessage(id, doc);
      return send(res, 201, { id });
    }

    // My messages — login required
    if (req.method === 'GET' && url === '/api/my') {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      const list = [];
      const rows = await myMessages(user.uid);
      for (const [id, d] of rows) {
        list.push({ id, n: d.n, t: d.t, c: d.c, v: d.v, u: d.u, k: d.k === 0 ? 0 : 1, s: d.s, p: d.p ? 1 : 0, g: (d.g || []).length, ga: d.ga || '', vo: d.vo ? 1 : 0 });
      }
      list.sort((a, b) => b.c - a.c);
      return send(res, 200, { items: list });
    }

    // Delete my message — login required
    if (req.method === 'DELETE' && url.startsWith('/api/messages/')) {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'login required' });
      const id = url.split('/').pop();
      const d = await getMessage(id);
      if (!d || d.o !== user.uid) return send(res, 404, { error: 'not found' });
      await deleteMessage(id);
      return send(res, 200, { ok: true });
    }

    // Photo of a message, as a normal image so the text can appear before the photo finishes loading
    if (req.method === 'GET' && /^\/api\/messages\/[^/]+\/photo$/.test(url)) {
      const d = await getMessage(url.split('/')[3]);
      if (!d || !d.p || (d.u && d.u > Date.now())) { res.writeHead(404, SECURITY); return res.end(); }
      const buf = Buffer.from(d.p.slice('data:image/jpeg;base64,'.length), 'base64');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'Content-Length': buf.length, ...SECURITY, 'Referrer-Policy': 'no-referrer' });
      return res.end(buf);
    }

    // Extra photos of the photo animation, served as normal images
    if (req.method === 'GET' && /^\/api\/messages\/[^/]+\/g\/[0-2]$/.test(url)) {
      const parts = url.split('/');
      const d = await getMessage(parts[3]);
      const img = d && d.g && d.g[Number(parts[5])];
      if (!img || (d.u && d.u > Date.now())) { res.writeHead(404, SECURITY); return res.end(); }
      const buf = Buffer.from(img.slice(JPG.length), 'base64');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'Content-Length': buf.length, ...SECURITY, 'Referrer-Policy': 'no-referrer' });
      return res.end(buf);
    }

    // Voice message. Supports Range requests, because Safari will not play audio without them.
    if (req.method === 'GET' && /^\/api\/messages\/[^/]+\/voice$/.test(url)) {
      const d = await getMessage(url.split('/')[3]);
      if (!d || !d.vo || (d.u && d.u > Date.now())) { res.writeHead(404, SECURITY); return res.end(); }
      const head = VOICE_HEAD.exec(d.vo);
      if (!head) { res.writeHead(404, SECURITY); return res.end(); }
      const type = /^data:(audio\/[a-z0-9]+)/i.exec(d.vo)[1].toLowerCase();
      const buf = Buffer.from(d.vo.slice(head[0].length), 'base64');
      const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400', ...SECURITY, 'Referrer-Policy': 'no-referrer' };
      const rg = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
      if (rg && (rg[1] || rg[2])) {
        let a = rg[1] === '' ? Math.max(0, buf.length - Number(rg[2])) : Number(rg[1]);
        let b = rg[1] === '' || rg[2] === '' ? buf.length - 1 : Math.min(Number(rg[2]), buf.length - 1);
        if (a > b || a >= buf.length) { res.writeHead(416, { ...base, 'Content-Range': 'bytes */' + buf.length }); return res.end(); }
        res.writeHead(206, { ...base, 'Content-Range': 'bytes ' + a + '-' + b + '/' + buf.length, 'Content-Length': b - a + 1 });
        return res.end(buf.subarray(a, b + 1));
      }
      res.writeHead(200, { ...base, 'Content-Length': buf.length });
      return res.end(buf);
    }

    // Read a message — public, the receiver does NOT need to log in
    if (req.method === 'GET' && url.startsWith('/api/messages/')) {
      const id = url.split('/').pop();
      const d = await getMessage(id);
      if (!d) return send(res, 404, { error: 'not found' });
      const now = Date.now();
      if (d.u && d.u > now) {
        return send(res, 200, { locked: 1, u: d.u, k: d.k === 0 ? 0 : 1, now, n: d.n, bg: d.bg, fg: d.fg, nc: d.nc, font: d.font, a: d.a });
      }
      const feats = (d.x && d.x.length) ? await loadFeatures() : features;
      const xf = (d.x || []).map((fid) => feats.find((f) => f.id === fid)).filter((f) => f && f.on)
        .map((f) => ({ id: f.id, place: f.place, h: f.h, html: f.html }));
      const { o, v, c, x, p, g, vo, cn, ce, ...pub } = d;
      send(res, 200, {
        ...pub,
        p: p ? '/api/messages/' + id + '/photo' : '',
        gl: (g || []).map((_, i) => '/api/messages/' + id + '/g/' + i),
        vo: vo ? '/api/messages/' + id + '/voice' : '',
        xf
      });
      await addView(id, d); // after the reply, so the visitor never waits for the view counter
      return;
    }

    // Pages
    const isViewer = u.searchParams.has('m');
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...SECURITY };
    if (isViewer) {
      headers['Referrer-Policy'] = 'no-referrer';
      headers['X-Robots-Tag'] = 'noindex, nofollow, noarchive';
    }
    const ae = String(req.headers['accept-encoding'] || '');
    const enc = /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : '';
    if (isViewer) {
      headers['Cache-Control'] = 'public, max-age=300, stale-while-revalidate=86400';
      if (!enc) { res.writeHead(200, headers); return res.end(viewerPack.html); }
      const vb = viewerPack[enc];
      res.writeHead(200, { ...headers, 'Content-Encoding': enc, Vary: 'Accept-Encoding', 'Content-Length': vb.length });
      return res.end(vb);
    }
    const html = withSite(fullPage, await loadSite());
    if (!enc) { res.writeHead(200, headers); return res.end(html); }
    const key = enc + crypto.createHash('md5').update(html).digest('hex');
    let body = zipCache.get(key);
    if (!body) {
      body = enc === 'br'
        ? zlib.brotliCompressSync(Buffer.from(html), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
        : zlib.gzipSync(Buffer.from(html), { level: 6 });
      if (zipCache.size >= 8) zipCache.delete(zipCache.keys().next().value);
      zipCache.set(key, body);
    }
    res.writeHead(200, { ...headers, 'Content-Encoding': enc, Vary: 'Accept-Encoding', 'Content-Length': body.length });
    return res.end(body);
  } catch (err) {
    console.error(err.message);
    if (res.headersSent) return res.end();
    send(res, 500, { error: 'server error' });
  }
}).listen(PORT, '0.0.0.0', () => console.log('Server running on port ' + PORT));
