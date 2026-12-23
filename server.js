// মনের বার্তা – সার্ভার (Express + Firebase Admin)
// Environment Variable: FIREBASE_SERVICE_ACCOUNT = সার্ভিস অ্যাকাউন্টের পুরো JSON
// ঐচ্ছিক: HOURLY_LIMIT (ঘণ্টায় মোট লিঙ্ক, ডিফল্ট 30), REST_MINUTES (বিশ্রাম, ডিফল্ট 20), IP_HOURLY_LIMIT (একজনের ঘণ্টায় সীমা, ডিফল্ট 5)
// কাউন্টডাউন: openAt পর্যন্ত লিঙ্ক বন্ধ থাকে; maxViews (১–৩) বার দেখা হলে ডকুমেন্ট সার্ভার থেকে মুছে যায়।
// ঐচ্ছিক ক্লিনআপ: Firestore TTL policy → কালেকশন wishCards, ফিল্ড expireAt (খোলার ৩০ দিন পর নিজে মুছবে)।
// গোপনীয়তা: ভিডিও ও ভয়েস সেভ হয় না। ছবি শুধু ব্রাউজারে এনক্রিপ্ট হয়ে আসে (চাবি লিঙ্কের # অংশে থাকে, সার্ভারে আসে না), তাই সার্ভার ছবি পড়তে পারে না।
const express = require('express');
const admin = require('firebase-admin');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

let db = null;
try {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || 'null');
  if (sa) { admin.initializeApp({ credential: admin.credential.cert(sa) }); db = admin.firestore(); }
  else console.warn('⚠️ FIREBASE_SERVICE_ACCOUNT সেট করা নেই');
} catch (e) { console.error('সার্ভিস অ্যাকাউন্ট JSON ঠিক নেই:', e.message); }

const app = express();
app.set('trust proxy', 1); // হোস্টিংয়ের প্রক্সির পেছনে প্রকৃত IP পেতে (সীমা ও রেটিংয়ের জন্য জরুরি)
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' }); next(); });
app.use(express.json({ limit: '1200kb' }));
const page = (req, res) => res.sendFile(path.join(__dirname, 'index.html'));
const col = () => db.collection('wishCards');
const S = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const A = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
const hash = (p, salt) => crypto.scryptSync(p, salt, 32);
const bad = new Map();
const limited = k => {
  const t = Date.now(), a = (bad.get(k) || []).filter(x => t - x < 6e5);
  bad.set(k, a); return a.length >= 8;
};

// ---- বিশ্রাম ব্যবস্থা: ঘণ্টায় সীমা পেরোলে লিঙ্ক বানানো কিছুক্ষণ বন্ধ ----
const LIMIT = +process.env.HOURLY_LIMIT || 30, REST = +process.env.REST_MINUTES || 20, IPLIM = +process.env.IP_HOURLY_LIMIT || 5;
let made = [], sleepUntil = 0;
const ipMade = new Map(), HOUR = 36e5;
const sleepMinutes = () => {
  const t = Date.now();
  if (t < sleepUntil) return Math.ceil((sleepUntil - t) / 6e4);
  if (sleepUntil) { sleepUntil = 0; made = []; }
  return 0;
};
const recent = ip => (ipMade.get(ip) || []).filter(x => Date.now() - x < HOUR);
const record = ip => {
  const t = Date.now();
  made = made.filter(x => t - x < HOUR); made.push(t);
  ipMade.set(ip, [...recent(ip), t]);
  if (made.length >= LIMIT) sleepUntil = t + REST * 6e4;
};
app.get('/api/status', (req, res) => { const m = sleepMinutes(); res.json({ sleeping: m > 0, minutes: m }); });

const OCC = ['birthday', 'eid', 'newyear', 'wedding', 'love', 'congrats', 'thanks', 'wish', 'sorry', 'exam', 'custom'];
const clean = b => ({
  occ: OCC.includes(b.occ) ? b.occ : 'birthday', title: S(b.title, 40), sub: S(b.sub, 60), pre: S(b.pre, 60),
  theme: Array.isArray(b.theme) && b.theme.length === 3 && b.theme.every(c => /^#[0-9a-fA-F]{6}$/.test(c)) ? b.theme : null,
  enc: typeof b.enc === 'string' && b.enc.length <= 900000 && /^[A-Za-z0-9_-]*$/.test(b.enc) ? b.enc : '',
  music: Number.isInteger(b.music) && b.music >= 0 && b.music < 6 ? b.music : -1,
  name: S(b.name, 40), age: S(b.age, 3), from: S(b.from, 40),
  reasons: A(b.reasons, 5).map(x => S(x, 120)),
  balloons: A(b.balloons, 4).map(x => S(x, 120)),
  letter: S(b.letter, 1500), sign: S(b.sign, 40),
  cake: b.cake === true, style: ['cine', 'letter'].includes(b.style) ? b.style : '', last: S(b.last, 120),
  songs: A(b.songs, 4).filter(x => /^[A-Za-z0-9]{22}$/.test(x)), salami: S(b.salami, 80), wheel: A(b.wheel, 6).map(x => S(x, 40)).filter(Boolean)
});

app.post('/api/cards', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  const m = sleepMinutes();
  if (m) return res.status(503).json({ sleeping: true, minutes: m, error: `ওয়েবসাইট এখন বিশ্রামে আছে, প্রায় ${m} মিনিট পরে আবার চেষ্টা করুন` });
  if (recent(req.ip).length >= IPLIM) return res.status(429).json({ error: `এক ঘণ্টায় সর্বোচ্চ ${IPLIM}টি লিঙ্ক বানানো যায়, একটু পরে চেষ্টা করুন` });
  const data = clean(req.body || {});
  if (!data.name) return res.status(400).json({ error: 'নাম দিন' });
  const now = Date.now();
  let openAt = Number(req.body.openAt) || 0;
  if (openAt <= now + 3e4) openAt = 0;
  if (openAt > now + 366 * 864e5) return res.status(400).json({ error: 'এক বছরের বেশি দূরের তারিখ দেওয়া যায় না' });
  const maxViews = Math.min(10, Math.max(1, parseInt(req.body.maxViews) || 3));
  const pin = S(req.body.pin, 12);
  let lock = null;
  if (pin) {
    if (pin.length < 4) return res.status(400).json({ error: 'পিন কমপক্ষে ৪ অক্ষরের হবে' });
    const salt = crypto.randomBytes(8).toString('hex');
    lock = { salt, hash: hash(pin, salt).toString('hex') };
  }
  try {
    const id = crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();
    await col().doc(id).set({ data, lock, openAt, maxViews, views: 0, expireAt: new Date((openAt || now) + 30 * 864e5), createdAt: admin.firestore.FieldValue.serverTimestamp() });
    record(req.ip);
    // রিঅ্যাকশন আলাদা থাকে, কার্ড মুছে গেলেও প্রেরক দেখতে পায়
    let k = secret();
    try { await db.collection('reactions').doc(id).set({ name: data.name, key: sha(k), counts: {}, total: 0, expireAt: new Date((openAt || now) + 30 * 864e5) }); }
    catch (e) { console.error('reaction ডকুমেন্ট হয়নি:', e.message); k = ''; }
    res.json({ id, k });
  } catch (e) { console.error(e); res.status(500).json({ error: 'সেভ হয়নি, আবার চেষ্টা করুন' }); }
});

const waitInfo = d => ({ wait: true, openAt: d.openAt, now: Date.now(), name: d.data.name, occ: d.data.occ, theme: d.data.theme, style: d.data.style });
// একবার দেখানো: সময় হয়েছে কি না দেখা, পিন মেলানো, দেখার সংখ্যা গোনা, সীমা পূর্ণ হলে ডকুমেন্ট মুছে ফেলা
const take = (id, pin) => db.runTransaction(async tx => {
  const ref = col().doc(id), s = await tx.get(ref);
  if (!s.exists) return { code: 404 };
  const d = s.data();
  if (d.openAt && Date.now() < d.openAt) return { code: 425, body: waitInfo(d) };
  if (d.lock) {
    const got = hash(pin, d.lock.salt), want = Buffer.from(d.lock.hash, 'hex');
    if (!crypto.timingSafeEqual(got, want)) return { code: 401 };
  }
  const views = (d.views || 0) + 1, left = Math.max(0, (d.maxViews || 1) - views);
  if (left === 0) tx.delete(ref); else tx.update(ref, { views });
  return { code: 200, body: { ...d.data, left } };
});
const send = (res, r) => res.status(r.code).json(r.body || { error: r.code === 401 ? 'পিন ঠিক নয়' : 'পাওয়া যায়নি' });

app.get('/api/cards/:id', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  try {
    const s = await col().doc(req.params.id).get();
    if (!s.exists) return res.status(404).json({ error: 'পাওয়া যায়নি' });
    const d = s.data();
    if (d.openAt && Date.now() < d.openAt) return res.json(waitInfo(d));
    if (d.lock) return res.json({ locked: true, name: d.data.name, occ: d.data.occ, theme: d.data.theme, style: d.data.style });
    send(res, await take(req.params.id, ''));
  } catch (e) { console.error(e); res.status(500).json({ error: 'সমস্যা হয়েছে' }); }
});

app.post('/api/cards/:id/open', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  const key = req.params.id + req.ip;
  if (limited(key)) return res.status(429).json({ error: 'অনেকবার ভুল হয়েছে, কিছুক্ষণ পরে চেষ্টা করুন' });
  try {
    const r = await take(req.params.id, S(req.body.pin, 12));
    if (r.code === 401) bad.get(key).push(Date.now());
    send(res, r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'সমস্যা হয়েছে' }); }
});

// ---- মতামত, পরামর্শ ও অভিযোগ: Firestore-এ জমা + Resend দিয়ে আপনার ইমেইলে স্বয়ংক্রিয় মেইল ----
// Environment: RESEND_API_KEY (দরকারি), ADMIN_EMAIL (আপনার ব্যক্তিগত ইমেইল, ডিফল্ট masudbd10k@gmail.com), MAIL_FROM (ঐচ্ছিক)
const fbHits = new Map(), TYPES = ['মতামত', 'আইডিয়া', 'সমস্যা', 'অভিযোগ', 'শুভেচ্ছা'], MAILRE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
app.post('/api/feedback', async (req, res) => {
  const b = req.body || {}, text = S(b.text, 1000).trim();
  if (b.hp) return res.json({ ok: true });                                   // বট-ফাঁদ: লুকানো ঘর ভরা থাকলে চুপচাপ বাদ
  if (!(Number(b.t) >= 1500)) return res.status(400).json({ error: 'একটু সময় নিয়ে লিখে পাঠান' }); // খুব দ্রুত পাঠানো = বট
  if (text.length < 5) return res.status(400).json({ error: 'কয়েকটি শব্দ লিখুন' });
  const k = req.ip, t = Date.now(), hits = (fbHits.get(k) || []).filter(x => t - x < 6e5);
  if (hits.length >= 5) return res.status(429).json({ error: 'একটু পরে আবার পাঠান' });
  hits.push(t); fbHits.set(k, hits);
  const type = TYPES.includes(b.type) ? b.type : 'মতামত';
  const f = { text, type, name: S(b.name, 40).trim(), contact: S(b.contact, 80).trim() };
  let saved = false, mailed = false;
  if (db) {
    try { await db.collection('feedback').add({ ...f, createdAt: admin.firestore.FieldValue.serverTimestamp() }); saved = true; }
    catch (e) { console.error('feedback সেভ হয়নি:', e.message); }
  }
  const key = process.env.RESEND_API_KEY;
  if (key) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: process.env.MAIL_FROM || 'মনের বার্তা <onboarding@resend.dev>',
          to: [process.env.ADMIN_EMAIL || 'masudbd10k@gmail.com'],
          reply_to: MAILRE.test(f.contact) ? f.contact : undefined,
          subject: ((type === 'অভিযোগ' ? '[অভিযোগ] ' : '') + 'মনের বার্তা: নতুন ' + type).slice(0, 100),
          text: `ধরন: ${type}\nনাম: ${f.name || '—'}\nযোগাযোগ: ${f.contact || '—'}\n\n${text}`   // শুধু সাধারণ লেখা, HTML নয়
        })
      });
      mailed = r.ok;
      if (!r.ok) console.error('Resend ত্রুটি', r.status, await r.text());
    } catch (e) { console.error('মেইল যায়নি:', e.message); }
  }
  saved || mailed ? res.json({ ok: true }) : res.status(503).json({ error: 'এখন পাঠানো যাচ্ছে না' });
});

// ---- রেটিং: ১–৫ স্টার, একজনের (IP-র হ্যাশ) একটি ভোট (একবার দিলে আর বদলানো যায় না), মোট ও গড় সবাই দেখতে পাবে ----
// Environment (ঐচ্ছিক): HASH_SALT = যেকোনো গোপন লেখা (IP হ্যাশ করার জন্য)
const SALT = process.env.HASH_SALT || 'mon-er-barta', rtHits = new Map();
const vid = req => crypto.createHash('sha256').update(SALT + '|' + req.ip).digest('hex').slice(0, 40);
const pubRating = d => { const c = d.count || 0; return { count: c, avg: c ? Math.round(d.sum / c * 10) / 10 : 0, dist: d.dist || [0, 0, 0, 0, 0] }; };
app.get('/api/rating', async (req, res) => {
  if (!db) return res.json(pubRating({}));
  try { const s = await db.collection('meta').doc('rating').get(); res.json(pubRating(s.exists ? s.data() : {})); }
  catch (e) { res.json(pubRating({})); }
});
app.post('/api/rating', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'এখন রেটিং নেওয়া যাচ্ছে না' });
  const stars = parseInt(req.body && req.body.stars);
  if (!(stars >= 1 && stars <= 5)) return res.status(400).json({ error: '১ থেকে ৫ স্টার দিন' });
  const k = req.ip, t = Date.now(), hits = (rtHits.get(k) || []).filter(x => t - x < HOUR);
  if (hits.length >= 6) return res.status(429).json({ error: 'একটু পরে আবার চেষ্টা করুন' });
  hits.push(t); rtHits.set(k, hits);
  try {
    const out = await db.runTransaction(async tx => {
      const rr = db.collection('meta').doc('rating'), vr = db.collection('ratingVoters').doc(vid(req));
      const rs = await tx.get(rr), vs = await tx.get(vr);
      const d = rs.exists ? rs.data() : { sum: 0, count: 0, dist: [0, 0, 0, 0, 0] }, dist = (d.dist || [0, 0, 0, 0, 0]).slice();
      let sum = d.sum || 0, count = d.count || 0;
      if (vs.exists) return null; // আগে রেটিং দেওয়া হয়েছে
      count++; sum += stars; dist[stars - 1]++;
      tx.set(rr, { sum, count, dist }); tx.set(vr, { stars, at: admin.firestore.FieldValue.serverTimestamp() });
      return { sum, count, dist };
    });
    if (!out) return res.status(409).json({ error: 'এই ইন্টারনেট সংযোগ থেকে আগেই রেটিং দেওয়া হয়েছে' });
    res.json(pubRating(out));
  } catch (e) { console.error(e); res.status(500).json({ error: 'রেটিং সেভ হয়নি' }); }
});

// ---- ভিজিটর গণনা: একই ইন্টারনেট সংযোগ (IP) একবারই গোনা হয়; আসল IP নয়, শুধু হ্যাশ জমা থাকে ----
app.post('/api/visit', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  try {
    const total = await db.runTransaction(async tx => {
      const vr = db.collection('visitors').doc(vid(req)), cr = db.collection('meta').doc('visits');
      const v = await tx.get(vr), c = await tx.get(cr);
      let n = c.exists ? c.data().count || 0 : 0;
      if (!v.exists) { n++; tx.set(vr, { at: admin.firestore.FieldValue.serverTimestamp() }); tx.set(cr, { count: n }); }
      return n;
    });
    res.json({ count: total });
  } catch (e) { console.error(e); res.status(500).json({ error: 'সমস্যা হয়েছে' }); }
});

// সেটআপ ঠিক আছে কি না দেখার জন্য (ইমেইল ঠিকানা আংশিক ঢাকা থাকে)
app.get('/api/health', (req, res) => res.json({ db: !!db, mail: !!process.env.RESEND_API_KEY, to: (process.env.ADMIN_EMAIL || 'masudbd10k@gmail.com').replace(/^(.).*(@.+)$/, '$1***$2') }));

// ---- রিঅ্যাকশন ও বন্ধুদের দেয়াল ----
const REACT = ['love', 'happy', 'wow', 'touched'], hitMap = new Map();
const tooMany = (k, max) => {
  const t = Date.now(), a = (hitMap.get(k) || []).filter(x => t - x < HOUR);
  if (a.length >= max) return true;
  a.push(t); hitMap.set(k, a); return false;
};
const secret = () => crypto.randomBytes(12).toString('hex');
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const okId = v => /^[a-z0-9]{4,20}$/.test(v);
const expired = d => d.expireAt && (d.expireAt.toMillis ? d.expireAt.toMillis() : +new Date(d.expireAt)) < Date.now();
const api = fn => async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  if (!okId(req.params.id || 'none')) return res.status(404).json({ error: 'পাওয়া যায়নি' });
  try { await fn(req, res); } catch (e) { console.error(e); res.status(500).json({ error: 'সমস্যা হয়েছে' }); }
};
const gone = res => res.status(404).json({ error: 'পাওয়া যায়নি' });

app.post('/api/react/:id', api(async (req, res) => {
  const r = req.body.r;
  if (!REACT.includes(r)) return res.status(400).json({ error: 'ভুল রিঅ্যাকশন' });
  if (tooMany('rx' + req.params.id + req.ip, 3)) return res.status(429).json({ error: 'একটু পরে চেষ্টা করুন' });
  const ref = db.collection('reactions').doc(req.params.id);
  const ok = await db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists || expired(s.data()) || (s.data().total || 0) >= 30) return false;
    const d = s.data();
    tx.update(ref, { counts: { ...d.counts, [r]: (d.counts[r] || 0) + 1 }, total: (d.total || 0) + 1 });
    return true;
  });
  ok ? res.json({ ok: true }) : gone(res);
}));
app.post('/api/react/:id/view', api(async (req, res) => {
  const s = await db.collection('reactions').doc(req.params.id).get();
  if (!s.exists || expired(s.data()) || s.data().key !== sha(req.body.k)) return gone(res);
  res.json({ name: s.data().name, counts: s.data().counts });
}));

const walls = () => db.collection('walls');
app.post('/api/walls', api(async (req, res) => {
  const name = S(req.body.name, 40).trim();
  if (!name) return res.status(400).json({ error: 'নাম দিন' });
  if (tooMany('wall' + req.ip, 3)) return res.status(429).json({ error: 'এক ঘণ্টায় সর্বোচ্চ ৩টি দেয়াল বানানো যায়' });
  const id = crypto.randomBytes(8).toString('hex'), k = secret();
  await walls().doc(id).set({ name, title: S(req.body.title, 60).trim(), key: sha(k), entries: [], expireAt: new Date(Date.now() + 30 * 864e5) });
  res.json({ id, k });
}));
app.get('/api/walls/:id', api(async (req, res) => {
  const s = await walls().doc(req.params.id).get();
  if (!s.exists || expired(s.data())) return gone(res);
  const { name, title, entries } = s.data();
  res.json({ name, title, entries });
}));
app.post('/api/walls/:id', api(async (req, res) => {
  const n = S(req.body.n, 40).trim(), m = S(req.body.m, 200).trim();
  if (!n || !m) return res.status(400).json({ error: 'নাম ও বার্তা দিন' });
  if (tooMany('we' + req.params.id + req.ip, 5)) return res.status(429).json({ error: 'একটু পরে আবার লিখুন' });
  const ref = walls().doc(req.params.id);
  const code = await db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists || expired(s.data())) return 404;
    const entries = s.data().entries || [];
    if (entries.length >= 50) return 409;
    tx.update(ref, { entries: [...entries, { i: secret(), n, m }] });
    return 200;
  });
  code === 200 ? res.json({ ok: true }) : code === 409 ? res.status(409).json({ error: 'দেয়াল ভরে গেছে (৫০টি)' }) : gone(res);
}));
app.delete('/api/walls/:id/:entry', api(async (req, res) => {
  const ref = walls().doc(req.params.id);
  const ok = await db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists || s.data().key !== sha(req.body.k)) return false;
    tx.update(ref, { entries: s.data().entries.filter(e => e.i !== req.params.entry) });
    return true;
  });
  ok ? res.json({ ok: true }) : res.status(403).json({ error: 'অনুমতি নেই' });
}));

// ---- পালানো "না" বাটন ও বন্ধুত্ব কুইজ (সঠিক উত্তর শুধু সার্ভারে থাকে) ----
const fun = () => db.collection('funLinks');
app.post('/api/fun', api(async (req, res) => {
  const b = req.body, type = b.type === 'quiz' ? 'quiz' : 'ask', from = S(b.from, 40).trim();
  const q = S(b.q, 120).trim();
  const qs = A(b.qs, 10).map(x => ({ q: S(x && x.q, 120).trim(), o: A(x && x.o, 3).map(v => S(v, 60).trim()), a: [0, 1, 2].includes(x && x.a) ? x.a : 0 }))
    .filter(x => x.q && x.o.length === 3 && x.o.every(Boolean));
  if (!from || (type === 'ask' ? !q : !qs.length)) return res.status(400).json({ error: 'সব ঘর পূরণ করুন' });
  if (tooMany('fun' + req.ip, 6)) return res.status(429).json({ error: 'একটু পরে আবার বানান' });
  const id = crypto.randomBytes(8).toString('hex'), k = secret();
  await fun().doc(id).set({ type, from, q, qs, key: sha(k), results: [], expireAt: new Date(Date.now() + 30 * 864e5) });
  res.json({ id, k });
}));
app.get('/api/fun/:id', api(async (req, res) => {
  const s = await fun().doc(req.params.id).get();
  if (!s.exists || expired(s.data())) return gone(res);
  const d = s.data();
  res.json({ type: d.type, from: d.from, q: d.q, qs: d.qs.map(x => ({ q: x.q, o: x.o })) });
}));
app.post('/api/fun/:id/answer', api(async (req, res) => {
  const n = S(req.body.name, 40).trim(), picks = A(req.body.picks, 10);
  if (!n) return res.status(400).json({ error: 'নাম দিন' });
  if (tooMany('ans' + req.params.id + req.ip, 5)) return res.status(429).json({ error: 'একটু পরে চেষ্টা করুন' });
  const ref = fun().doc(req.params.id);
  const out = await db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists || expired(s.data())) return null;
    const d = s.data(), score = d.qs.filter((x, i) => x.a === picks[i]).length;
    if (d.results.length < 100) tx.update(ref, { results: [...d.results, { n, s: score }] });
    return { score, total: d.qs.length };
  });
  out ? res.json(out) : gone(res);
}));
app.post('/api/fun/:id/view', api(async (req, res) => {
  const s = await fun().doc(req.params.id).get();
  if (!s.exists || expired(s.data()) || s.data().key !== sha(req.body.k)) return gone(res);
  const d = s.data();
  res.json({ type: d.type, total: d.qs.length, results: d.results });
}));

// ---- অ্যাপের মতো ইনস্টল (PWA) ----
app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(JSON.stringify({
  name: 'মনের বার্তা', short_name: 'মনের বার্তা', lang: 'bn', start_url: '/', scope: '/', display: 'standalone',
  background_color: '#6a11cb', theme_color: '#e91e8c',
  icons: [192, 512].map(z => ({ src: `/icon-${z}.png`, sizes: `${z}x${z}`, type: 'image/png', purpose: 'any maskable' }))
})));
[192, 512].forEach(z => app.get(`/icon-${z}.png`, (req, res) => res.sendFile(path.join(__dirname, `icon-${z}.png`))));
// শুধু হোমপেজ অফলাইনে রাখা হয়; বার্তার লিঙ্ক ও API কখনও ক্যাশ হয় না
const SW = `self.addEventListener('install',e=>{e.waitUntil(caches.open('mb1').then(c=>c.add('/')));self.skipWaiting()});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.mode!=='navigate'||u.pathname!=='/')return;
e.respondWith(fetch(e.request).then(r=>{if(r.ok){const c=r.clone();caches.open('mb1').then(x=>x.put('/',c))}return r}).catch(()=>caches.match('/')))});`;
app.get('/sw.js', (req, res) => res.type('application/javascript').send(SW));

app.get('/', page);
app.get('/r/:id', page);
app.get('/w/:id', page);
app.get('/f/:id', page);
// গোপন চিঠির লিঙ্ক শেয়ার করলে আলাদা শিরোনাম দেখায় (নাম বা লেখা প্রকাশ পায় না)
app.get('/c/:id', async (req, res) => {
  try {
    const s = db && await col().doc(req.params.id).get();
    if (s && s.exists && s.data().data.style === 'letter') {
      const t = 'তোমার জন্য — একটি তালা দেওয়া চিঠি';
      return res.type('html').send(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
        .replace(/<title>[^<]*<\/title>/, `<title>${t}</title><meta property="og:title" content="${t}">`));
    }
  } catch (e) { console.error(e); }
  page(req, res);
});
app.listen(process.env.PORT || 3000, () => console.log('মনের বার্তা চালু হয়েছে'));
