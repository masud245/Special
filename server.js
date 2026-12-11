const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Literal path so Vercel bundles index.html with the function
const page = fs.readFileSync(path.join(__dirname, 'index.html'));
const PORT = process.env.PORT || 3000;
// Kept in memory only: cleared when the server restarts or sleeps
const messages = new Map();

const manifest = JSON.stringify({
  name: 'মনের বার্তা',
  short_name: 'মনের বার্তা',
  description: 'প্রিয়জনের জন্য সুন্দর অ্যানিমেটেড বার্তা তৈরি করো আর এক লিঙ্কে শেয়ার করো।',
  start_url: '/',
  display: 'standalone',
  lang: 'bn',
  background_color: '#1d2250',
  theme_color: '#1d2250',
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
  '/robots.txt': { type: 'text/plain; charset=utf-8', body: 'User-agent: *\nAllow: /\n' }
};

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN'
};

const COLOR = /^#[0-9a-f]{6}$/i;
const FONTS = ['Hind Siliguri', 'Galada', 'Atma', 'Tiro Bangla'];
const ANIMS = ['heart', 'balloon', 'flower', 'star', 'party'];

function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY });
  res.end(JSON.stringify(data));
}

http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];

    if (req.method === 'GET' && url === '/healthz') return send(res, 200, { ok: true });

    if (req.method === 'GET' && assets[url]) {
      const a = assets[url];
      res.writeHead(200, { 'Content-Type': a.type, 'Cache-Control': 'public, max-age=86400', ...SECURITY });
      return res.end(a.body);
    }

    if (req.method === 'POST' && url === '/api/messages') {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2e6) return send(res, 413, { error: 'too large' });
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const id = crypto.randomBytes(6).toString('base64url');
      const doc = {};
      for (const key of ['n', 'm', 't', 'f']) {
        doc[key] = String(body[key] || '').slice(0, 600);
      }
      for (const key of ['bg', 'fg', 'nc']) {
        const v = String(body[key] || '');
        doc[key] = COLOR.test(v) ? v : '';
      }
      doc.font = FONTS.includes(body.font) ? body.font : '';
      doc.a = ANIMS.includes(body.a) ? body.a : 'heart';
      doc.s = body.s ? 1 : 0;
      doc.p = String(body.p || '').startsWith('data:image/jpeg;base64,') ? body.p : '';
      messages.set(id, doc);
      if (messages.size > 100) messages.delete(messages.keys().next().value);
      return send(res, 201, { id });
    }

    if (req.method === 'GET' && url.startsWith('/api/messages/')) {
      const doc = messages.get(url.split('/').pop());
      return doc ? send(res, 200, doc) : send(res, 404, { error: 'not found' });
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY });
    res.end(page);
  } catch (err) {
    console.error(err.message);
    send(res, 500, { error: 'server error' });
  }
}).listen(PORT, '0.0.0.0', () => console.log('Server running on port ' + PORT));
