// মনের বার্তা – সার্ভার (Express + Firebase Admin)
// Environment Variable: FIREBASE_SERVICE_ACCOUNT = সার্ভিস অ্যাকাউন্টের পুরো JSON
const express = require('express');
const admin = require('firebase-admin');
const crypto = require('crypto');
const path = require('path');

let db = null;
try {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || 'null');
  if (sa) { admin.initializeApp({ credential: admin.credential.cert(sa) }); db = admin.firestore(); }
  else console.warn('⚠️ FIREBASE_SERVICE_ACCOUNT সেট করা নেই');
} catch (e) { console.error('সার্ভিস অ্যাকাউন্ট JSON ঠিক নেই:', e.message); }

const app = express();
app.use(express.json({ limit: '1mb' }));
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

const clean = b => ({
  name: S(b.name, 40), age: S(b.age, 3), from: S(b.from, 40),
  reasons: A(b.reasons, 5).map(x => S(x, 120)),
  balloons: A(b.balloons, 4).map(x => S(x, 120)),
  letter: S(b.letter, 1500), sign: S(b.sign, 40),
  photos: A(b.photos, 6)
    .filter(p => p && typeof p.src === 'string' && p.src.startsWith('data:image/'))
    .map(p => ({ src: p.src, cap: S(p.cap, 80) })),
  audio: typeof b.audio === 'string' && b.audio.startsWith('data:audio/') ? b.audio : ''
});

app.post('/api/cards', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  const data = clean(req.body || {});
  if (!data.name) return res.status(400).json({ error: 'নাম দিন' });
  if (JSON.stringify(data).length > 900000) return res.status(413).json({ error: 'ছবি/ভয়েস বেশি বড়, কয়েকটি কমান' });
  const pin = S(req.body.pin, 12);
  let lock = null;
  if (pin) {
    if (pin.length < 4) return res.status(400).json({ error: 'পিন কমপক্ষে ৪ অক্ষরের হবে' });
    const salt = crypto.randomBytes(8).toString('hex');
    lock = { salt, hash: hash(pin, salt).toString('hex') };
  }
  try {
    const id = crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();
    await col().doc(id).set({ data, lock, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'সেভ হয়নি, আবার চেষ্টা করুন' }); }
});

app.get('/api/cards/:id', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  try {
    const s = await col().doc(req.params.id).get();
    if (!s.exists) return res.status(404).json({ error: 'পাওয়া যায়নি' });
    const { data, lock } = s.data();
    res.json(lock ? { locked: true, name: data.name } : data);
  } catch (e) { res.status(500).json({ error: 'সমস্যা হয়েছে' }); }
});

app.post('/api/cards/:id/open', async (req, res) => {
  if (!db) return res.status(503).json({ error: 'ডাটাবেস সেটআপ করা নেই' });
  const key = req.params.id + req.ip;
  if (limited(key)) return res.status(429).json({ error: 'অনেকবার ভুল হয়েছে, কিছুক্ষণ পরে চেষ্টা করুন' });
  try {
    const s = await col().doc(req.params.id).get();
    if (!s.exists) return res.status(404).json({ error: 'পাওয়া যায়নি' });
    const { data, lock } = s.data();
    if (lock) {
      const got = hash(S(req.body.pin, 12), lock.salt), want = Buffer.from(lock.hash, 'hex');
      if (!crypto.timingSafeEqual(got, want)) { bad.get(key).push(Date.now()); return res.status(401).json({ error: 'পিন ঠিক নয়' }); }
    }
    res.json(data);
  } catch (e) { res.status(500).json({ error: 'সমস্যা হয়েছে' }); }
});

// ---- অ্যাডমিনকে পরামর্শ: Firestore-এ জমা + Resend দিয়ে মেইল ----
// Environment: RESEND_API_KEY (দরকারি), ADMIN_EMAIL (ঐচ্ছিক, ডিফল্ট masudbd10k@gmail.com), MAIL_FROM (ঐচ্ছিক)
const fbHits = new Map();
app.post('/api/feedback', async (req, res) => {
  const b = req.body || {}, text = S(b.text, 1000).trim();
  if (text.length < 5) return res.status(400).json({ error: 'কয়েকটি শব্দ লিখুন' });
  const k = req.ip, t = Date.now(), hits = (fbHits.get(k) || []).filter(x => t - x < 6e5);
  if (hits.length >= 5) return res.status(429).json({ error: 'একটু পরে আবার পাঠান' });
  hits.push(t); fbHits.set(k, hits);
  const type = ['আইডিয়া', 'সমস্যা', 'শুভেচ্ছা'].includes(b.type) ? b.type : 'আইডিয়া';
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
          subject: ('মনের বার্তা: নতুন ' + type).slice(0, 100),
          text: `ধরন: ${type}\nনাম: ${f.name || '—'}\nযোগাযোগ: ${f.contact || '—'}\n\n${text}`
        })
      });
      mailed = r.ok;
      if (!r.ok) console.error('Resend ত্রুটি', r.status, await r.text());
    } catch (e) { console.error('মেইল যায়নি:', e.message); }
  }
  saved || mailed ? res.json({ ok: true }) : res.status(503).json({ error: 'এখন পাঠানো যাচ্ছে না' });
});

app.get('/', page);
app.get('/c/:id', page);
app.listen(process.env.PORT || 3000, () => console.log('মনের বার্তা চালু হয়েছে'));
