// server.js — PDFAura (session auto-revive, HTTPS/Render safe)
const http = require('http');
const fs = require('fs');
const QRCode = require('qrcode');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;

// token -> { pages: [], createdAt: number, done: boolean }
const sessions = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.ico':  'image/x-icon',
  '.txt':  'text/plain; charset=utf-8',
  '.xml':  'application/xml; charset=utf-8'
};

function getLanIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(body);
}

// ✅ Auto-revive session: Render restart / sleep / cleanup ke baad bhi
// phone aur laptop same token se connect rehte hain.
function getSession(token) {
  if (!token || typeof token !== 'string' || token.length > 64) return null;
  let s = sessions.get(token);
  if (!s) {
    s = { pages: [], createdAt: Date.now(), done: false };
    sessions.set(token, s);
  }
  return s;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;

  // ====== QR image ======
  if (req.method === 'GET' && pathname === '/api/qr') {
    const text = url.searchParams.get('text');
    if (!text) return sendJSON(res, 400, { error: 'Missing text' });

    QRCode.toBuffer(text, { type: 'png', width: 240, margin: 1 }, (err, buffer) => {
      if (err) return sendJSON(res, 500, { error: 'QR generation failed' });
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      });
      res.end(buffer);
    });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end();
    return;
  }

  // ====== Create session ======
  if (req.method === 'POST' && pathname === '/api/session') {
    const token = crypto.randomBytes(8).toString('hex');
    sessions.set(token, { pages: [], createdAt: Date.now(), done: false });

    const proto = (req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http'))
                  .split(',')[0].trim();
    const host = req.headers.host || ('localhost:' + PORT);
    const isLocalhost = host.startsWith('localhost') || host.startsWith('127.');
    const baseHost = isLocalhost ? (getLanIP() + ':' + PORT) : host;
    const phoneUrl = proto + '://' + baseHost + '/phone.html?session=' + token;

    return sendJSON(res, 200, { token, phoneUrl });
  }

  // ====== Upload page from phone ======
  if (req.method === 'POST' && pathname === '/api/upload') {
    const token = url.searchParams.get('session');
    const s = getSession(token); // auto-revive
    if (!s) return sendJSON(res, 400, { error: 'Invalid session' });
    if (s.pages.length >= 10) return sendJSON(res, 400, { error: 'Max 10 pages allowed' });

    let body = '';
    let tooBig = false;
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 50 * 1024 * 1024) { tooBig = true; req.destroy(); }
    });
    req.on('end', () => {
      if (tooBig) return sendJSON(res, 413, { error: 'Payload too large' });
      try {
        const data = JSON.parse(body);
        if (!data || !data.image) return sendJSON(res, 400, { error: 'Missing image' });
        s.pages.push({
          image: data.image,
          width: data.width || 0,
          height: data.height || 0,
          ts: Date.now()
        });
        sendJSON(res, 200, { ok: true, count: s.pages.length });
      } catch (e) {
        sendJSON(res, 400, { error: 'Bad JSON' });
      }
    });
    return;
  }

  // ====== Phone done ======
  if (req.method === 'POST' && pathname === '/api/done') {
    const token = url.searchParams.get('session');
    const s = getSession(token); // auto-revive
    if (!s) return sendJSON(res, 400, { error: 'Invalid session' });
    s.done = true;
    return sendJSON(res, 200, { ok: true });
  }

  // ====== Poll pages on laptop ======
  if (req.method === 'GET' && pathname === '/api/pages') {
    const token = url.searchParams.get('session');
    const s = getSession(token); // auto-revive
    if (!s) return sendJSON(res, 400, { error: 'Invalid session' });
    return sendJSON(res, 200, { pages: s.pages, count: s.pages.length, done: s.done });
  }

  // ====== End session (manual close) ======
  if (req.method === 'POST' && pathname === '/api/end') {
    const token = url.searchParams.get('session');
    if (token) sessions.delete(token);
    return sendJSON(res, 200, { ok: true });
  }

  // ====== Static files ======
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.join(ROOT, filePath);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found: ' + pathname);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
});

// Cleanup: 2 hours baad hi purani sessions delete
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [token, s] of sessions) {
    if (s.createdAt < cutoff) sessions.delete(token);
  }
}, 10 * 60 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n✅ PDFAura server running on port ' + PORT);
});
