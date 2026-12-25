// server.js — PDFAura (passport uploads are tagged separately)
const http = require('http');
const fs = require('fs');
const QRCode = require('qrcode');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const sessions = new Map();

const MIME = {
  '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8',
  '.svg':'image/svg+xml', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg',
  '.ico':'image/x-icon', '.txt':'text/plain; charset=utf-8', '.xml':'application/xml', '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.pdf':'application/pdf', '.webp':'image/webp'
};

function getLanIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) for (const net of nets[name] || [])
    if (net.family === 'IPv4' && !net.internal) return net.address;
  return 'localhost';
}

function sendJSON(res, code, obj) {
  res.writeHead(code, {
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma':'no-cache', 'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Headers':'Content-Type',
    'Access-Control-Allow-Methods':'GET, POST, OPTIONS'
  });
  res.end(JSON.stringify(obj));
}

const SESSION_TTL_MS = 2 * 60 * 1000;
const ALLOWED_STATUS = new Set([
  'phone_connected','photos_selected','photo_captured','id_front_captured',
  'id_back_captured','uploading','complete'
]);

function getSession(token) {
  if (!token || typeof token !== 'string' || !/^[a-f0-9]{16}$/.test(token)) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expiresAt && Date.now() >= s.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return s;
}

// ── PDFAura WiFi Print: one-time QR sessions and byte-preserving uploads ──
const wifiPrintSessions = new Map();
const WIFI_PRINT_MAX_BYTES = 50 * 1024 * 1024;
const WIFI_PRINT_TTL_MS = 20 * 60 * 1000;
const WIFI_PRINT_TYPES = new Set(['application/pdf','image/jpeg','image/png','image/webp']);

function getWifiPrintSession(token) {
  if (!token || !/^[a-f0-9]{24}$/.test(token)) return null;
  const s = wifiPrintSessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) { wifiPrintSessions.delete(token); return null; }
  return s;
}

function safePrintFilename(name) {
  return String(name || 'document').replace(/[\\/\0\r\n]/g, '_').replace(/[<>:"|?*]/g, '_').slice(0, 140) || 'document';
}

const server = http.createServer((req,res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;

  // Create a fresh QR pairing session when the laptop turns WiFi Print ON.
  if (req.method === 'POST' && pathname === '/api/wifi-print/session') {
    const token = crypto.randomBytes(12).toString('hex');
    const proto = (req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
    const host = req.headers.host || ('localhost:' + PORT);
    const session = { token, createdAt: Date.now(), expiresAt: Date.now() + WIFI_PRINT_TTL_MS, connected: false, connectedAt: null, file: null };
    wifiPrintSessions.set(token, session);
    const phoneUrl = proto + '://' + host + '/wifi-send.html?session=' + token;
    return sendJSON(res, 200, { ok: true, token, phoneUrl, expiresAt: session.expiresAt });
  }

  if (req.method === 'GET' && pathname === '/api/wifi-print/status') {
    const s = getWifiPrintSession(url.searchParams.get('session'));
    if (!s) return sendJSON(res, 410, { error: 'QR session expired. Turn WiFi Print OFF and ON again.' });
    return sendJSON(res, 200, {
      ok: true, connected: s.connected, connectedAt: s.connectedAt,
      file: s.file ? { name: s.file.name, size: s.file.data.length, type: s.file.type, uploadedAt: s.file.uploadedAt } : null,
      expiresAt: s.expiresAt
    });
  }

  if (req.method === 'POST' && pathname === '/api/wifi-print/connect') {
    const s = getWifiPrintSession(url.searchParams.get('session'));
    if (!s) return sendJSON(res, 410, { error: 'QR session expired.' });
    s.connected = true;
    s.connectedAt = Date.now();
    return sendJSON(res, 200, { ok: true, connected: true });
  }

  // The phone sends the raw file body. No image/PDF conversion or recompression occurs.
  if (req.method === 'POST' && pathname === '/api/wifi-print/upload') {
    const s = getWifiPrintSession(url.searchParams.get('session'));
    if (!s) return sendJSON(res, 410, { error: 'QR session expired. Scan a fresh code.' });
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!WIFI_PRINT_TYPES.has(type)) return sendJSON(res, 415, { error: 'Only PDF, JPG, PNG and WEBP files are supported.' });
    const filename = safePrintFilename(url.searchParams.get('name') || 'document');
    const chunks = []; let total = 0; let tooLarge = false;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > WIFI_PRINT_MAX_BYTES) { tooLarge = true; }
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return sendJSON(res, 413, { error: 'Maximum file size is 50 MB.' });
      if (!total) return sendJSON(res, 400, { error: 'The uploaded file is empty.' });
      const data = Buffer.concat(chunks, total);
      s.file = { name: filename, type, data, uploadedAt: Date.now() };
      return sendJSON(res, 201, { ok: true, name: filename, size: data.length, type });
    });
    req.on('error', () => { if (!res.headersSent) sendJSON(res, 400, { error: 'Upload interrupted.' }); });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/wifi-print/file') {
    const s = getWifiPrintSession(url.searchParams.get('session'));
    if (!s || !s.file) return sendJSON(res, 404, { error: 'No file is available.' });
    const f = s.file;
    res.writeHead(200, {
      'Content-Type': f.type,
      'Content-Length': f.data.length,
      'Content-Disposition': 'inline; filename="' + f.name.replace(/["\\]/g, '_') + '"',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.end(f.data);
  }

  if (req.method === 'POST' && pathname === '/api/wifi-print/cancel') {
    const s = getWifiPrintSession(url.searchParams.get('session'));
    if (!s) return sendJSON(res, 410, { error: 'QR session expired.' });
    s.file = null;
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/wifi-print/end') {
    const token = url.searchParams.get('session');
    if (token) wifiPrintSessions.delete(token);
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204,{
      'Access-Control-Allow-Origin':'*',
      'Access-Control-Allow-Headers':'Content-Type',
      'Access-Control-Allow-Methods':'GET, POST, OPTIONS'
    });
    return res.end();
  }

  if (req.method === 'GET' && pathname === '/api/qr') {
    const text = url.searchParams.get('text');

    if (!text)
      return sendJSON(res,400,{error:'Missing text'});

    QRCode.toBuffer(text,{
      type:'png',width:240,margin:2,errorCorrectionLevel:'H'
    },(err,buffer) => {
      if (err)
        return sendJSON(res,500,{error:'QR generation failed'});

      res.writeHead(200,{
        'Content-Type':'image/png',
        'Cache-Control':'no-store'
      });

      res.end(buffer);
    });

    return;
  }

  if (req.method === 'POST' && pathname === '/api/session') {
    const token = crypto.randomBytes(8).toString('hex');

    sessions.set(token,{
      pages:[],createdAt:Date.now(),activatedAt:null,
      expiresAt:null,done:false,statusEvents:[]
    });

    const proto = (
      req.headers['x-forwarded-proto'] ||
      (req.socket.encrypted?'https':'http')
    ).split(',')[0].trim();

    const host = req.headers.host || ('localhost:'+PORT);
    const local = host.startsWith('localhost') || host.startsWith('127.');
    const baseHost = local ? getLanIP()+':'+PORT : host;

    return sendJSON(res,200,{
      token,
      phoneUrl:proto+'://'+baseHost+'/phone.html?session='+token
    });
  }

  if (req.method === 'POST' && pathname === '/api/activate') {
    const token = url.searchParams.get('session');
    const s = token && /^[a-f0-9]{16}$/.test(token) ? sessions.get(token) : null;

    if (!s || (s.expiresAt && Date.now() >= s.expiresAt)) {
      if (token) sessions.delete(token);
      return sendJSON(res,410,{
        error:'Session expired. Please scan a new QR code.'
      });
    }

    if (!s.activatedAt) {
      s.activatedAt = Date.now();
      s.expiresAt = s.activatedAt + SESSION_TTL_MS;
    }

    const remainingMs = Math.max(0, s.expiresAt - Date.now());

    return sendJSON(res,200,{ok:true,expiresAt:s.expiresAt,remainingMs});
  }

  // Phone-side live activity events displayed in the laptop QR modal.
  if (req.method === 'POST' && pathname === '/api/status') {
    const s = getSession(url.searchParams.get('session'));

    if (!s)
      return sendJSON(res,410,{error:'Session expired or invalid.'});

    let body = '';

    req.on('data', chunk => {
      body += chunk;

      if (body.length > 4096) {
        sendJSON(res,413,{error:'Status payload too large'});
        req.destroy();
      }
    });

    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');

        if (!data || !ALLOWED_STATUS.has(data.type))
          return sendJSON(res,400,{error:'Invalid status event'});

        const event = {
          type:data.type,
          detail:typeof data.detail === 'string' ? data.detail.slice(0,80) : '',
          ts:Date.now()
        };

        const previous = s.statusEvents[s.statusEvents.length-1];

        if (!previous || previous.type !== event.type || previous.detail !== event.detail) {
          s.statusEvents.push(event);
          if (s.statusEvents.length > 30) s.statusEvents.shift();
        }

        return sendJSON(res,200,{ok:true});
      } catch (_) {
        return sendJSON(res,400,{error:'Bad JSON'});
      }
    });

    return;
  }

  if (req.method === 'POST' && pathname === '/api/upload') {
    const s = getSession(url.searchParams.get('session'));

    if (!s)
      return sendJSON(res,410,{
        error:'Session expired or invalid. Please scan a new QR code.'
      });

    if (s.pages.length >= 10)
      return sendJSON(res,400,{error:'Max 10 pages allowed'});

    let body = '', tooBig = false;

    req.on('data',chunk => {
      body += chunk;

      if (body.length > 50*1024*1024) {
        tooBig = true;
        res.writeHead(413,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:'Payload too large'}));
        req.destroy();
      }
    });

    req.on('end',() => {
      if (tooBig) return;

      try {
        const data = JSON.parse(body);

        if (
          !data ||
          typeof data.image !== 'string' ||
          !/^data:image\/(jpeg|png|webp);base64,/i.test(data.image)
        ) {
          return sendJSON(res,400,{
            error:'A valid JPEG, PNG, or WebP image is required'
          });
        }

        s.pages.push({
          image:data.image,
          width:data.width||0,
          height:data.height||0,
          kind:data.kind === 'passport' ? 'passport' : 'document',
          ts:Date.now()
        });

        return sendJSON(res,200,{ok:true,count:s.pages.length});
      } catch (_) {
        return sendJSON(res,400,{error:'Bad JSON'});
      }
    });

    return;
  }

  if (req.method === 'POST' && pathname === '/api/done') {
    const s = getSession(url.searchParams.get('session'));

    if (!s)
      return sendJSON(res,410,{
        error:'Session expired or invalid. Please scan a new QR code.'
      });

    s.done = true;
    return sendJSON(res,200,{ok:true});
  }

  if (req.method === 'GET' && pathname === '/api/pages') {
    const s = getSession(url.searchParams.get('session'));

    if (!s)
      return sendJSON(res,410,{
        error:'Session expired or invalid. Please scan a new QR code.'
      });

    return sendJSON(res,200,{
      pages:s.pages,
      count:s.pages.length,
      done:s.done,
      expiresAt:s.expiresAt,
      statusEvents:s.statusEvents
    });
  }

  if (req.method === 'POST' && pathname === '/api/end') {
    const token = url.searchParams.get('session');
    if (token) sessions.delete(token);
    return sendJSON(res,200,{ok:true});
  }

  const filePath = pathname === '/'
    ? path.join(ROOT,'index.html')
    : path.resolve(ROOT,'.'+pathname);

  if (!filePath.startsWith(ROOT + path.sep) && filePath !== path.join(ROOT,'index.html')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath,(err,content) => {
    if (err) {
      res.writeHead(404,{'Content-Type':'text/plain'});
      return res.end('Not found: '+pathname);
    }

    res.writeHead(200,{
      'Content-Type':MIME[path.extname(filePath).toLowerCase()]||'application/octet-stream',
      'Cache-Control':'no-cache'
    });

    res.end(content);
  });
});

setInterval(() => {
  const now = Date.now();

  for (const [token,s] of wifiPrintSessions) {
    if (now >= s.expiresAt) wifiPrintSessions.delete(token);
  }

  for (const [token,s] of sessions) {
    // Unopened QR sessions are discarded after 10 minutes; opened sessions expire after 2 minutes.
    if (
      (s.expiresAt && now >= s.expiresAt) ||
      (!s.expiresAt && now - s.createdAt > 10*60*1000)
    ) {
      sessions.delete(token);
    }
  }
},10*1000);

server.listen(PORT,'0.0.0.0',() =>
  console.log('\n✅ PDFAura server running on port '+PORT)
);
