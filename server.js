const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const page = fs.readFileSync(path.join(__dirname, 'index.html'));
const PORT = process.env.PORT || 3000;
// Kept in memory only: cleared when the server restarts or sleeps
const messages = new Map();

function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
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
      for (const key of ['n', 'm', 't', 'f', 'a', 'bg', 'fg', 'nc', 'font']) {
        doc[key] = String(body[key] || '').slice(0, 600);
      }
      doc.p = String(body.p || '').startsWith('data:image/jpeg;base64,') ? body.p : '';
      messages.set(id, doc);
      if (messages.size > 100) messages.delete(messages.keys().next().value);
      return send(res, 201, { id });
    }
    if (url.startsWith('/api/messages/')) {
      const doc = messages.get(url.split('/').pop());
      return doc ? send(res, 200, doc) : send(res, 404, { error: 'not found' });
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
  } catch (err) {
    console.error(err.message);
    send(res, 500, { error: 'server error' });
  }
}).listen(PORT, '0.0.0.0', () => console.log('Server running on port ' + PORT));
