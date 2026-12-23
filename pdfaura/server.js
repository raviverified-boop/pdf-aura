
// server.js — PDFAura
// Passport uploads are tagged separately from document uploads.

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
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml'
};

function getLanIP() {
  const nets = os.networkInterfaces();

  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }

  return 'localhost';
}

function sendJSON(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });

  res.end(JSON.stringify(obj));
}

function getSession(token) {
  if (!token || typeof token !== 'string' || token.length > 64) {
    return null;
  }

  let session = sessions.get(token);

  if (!session) {
    session = {
      pages: [],
      createdAt: Date.now(),
      done: false
    };

    sessions.set(token, session);
  }

  return session;
}

const server = http.createServer((req, res) => {
  const url = new URL(
    req.url,
    'http://' + (req.headers.host || 'localhost')
  );

  const pathname = url.pathname;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });

    return res.end();
  }

  // Generate QR code
  if (req.method === 'GET' && pathname === '/api/qr') {
    const text = url.searchParams.get('text');

    if (!text) {
      return sendJSON(res, 400, {
        error: 'Missing text'
      });
    }

    QRCode.toBuffer(
      text,
      {
        type: 'png',
        width: 240,
        margin: 1
      },
      (err, buffer) => {
        if (err) {
          return sendJSON(res, 500, {
            error: 'QR generation failed'
          });
        }

        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store'
        });

        res.end(buffer);
      }
    );

    return;
  }

  // Create session
  if (req.method === 'POST' && pathname === '/api/session') {
    const token = crypto.randomBytes(8).toString('hex');

    sessions.set(token, {
      pages: [],
      createdAt: Date.now(),
      done: false
    });

    const proto = (
      req.headers['x-forwarded-proto'] ||
      (req.socket.encrypted ? 'https' : 'http')
    ).split(',')[0].trim();

    const host = req.headers.host || ('localhost:' + PORT);

    const local =
      host.startsWith('localhost') ||
      host.startsWith('127.');

    const baseHost = local
      ? getLanIP() + ':' + PORT
      : host;

    return sendJSON(res, 200, {
      token,
      phoneUrl:
        proto + '://' + baseHost +
        '/phone.html?session=' + token
    });
  }

  // Upload image
  if (req.method === 'POST' && pathname === '/api/upload') {
    const session = getSession(
      url.searchParams.get('session')
    );

    if (!session) {
      return sendJSON(res, 400, {
        error: 'Invalid session'
      });
    }

    if (session.pages.length >= 10) {
      return sendJSON(res, 400, {
        error: 'Max 10 pages allowed'
      });
    }

    let body = '';
    let tooBig = false;

    req.on('data', chunk => {
      body += chunk;

      if (body.length > 50 * 1024 * 1024) {
        tooBig = true;

        res.writeHead(413, {
          'Content-Type': 'application/json'
        });

        res.end(JSON.stringify({
          error: 'Payload too large'
        }));

        req.destroy();
      }
    });

    req.on('end', () => {
      if (tooBig) return;

      try {
        const data = JSON.parse(body);

        if (!data || !data.image) {
          return sendJSON(res, 400, {
            error: 'Missing image'
          });
        }

        session.pages.push({
          image: data.image,
          width: data.width || 0,
          height: data.height || 0,

          // Passport photo is kept separate.
          kind: data.kind === 'passport'
            ? 'passport'
            : 'document',

          ts: Date.now()
        });

        return sendJSON(res, 200, {
          ok: true,
          count: session.pages.length
        });

      } catch (error) {
        return sendJSON(res, 400, {
          error: 'Bad JSON'
        });
      }
    });

    return;
  }

  // Mark session as done
  if (req.method === 'POST' && pathname === '/api/done') {
    const session = getSession(
      url.searchParams.get('session')
    );

    if (!session) {
      return sendJSON(res, 400, {
        error: 'Invalid session'
      });
    }

    session.done = true;

    return sendJSON(res, 200, {
      ok: true
    });
  }

  // Get uploaded images
  if (req.method === 'GET' && pathname === '/api/pages') {
    const session = getSession(
      url.searchParams.get('session')
    );

    if (!session) {
      return sendJSON(res, 400, {
        error: 'Invalid session'
      });
    }

    return sendJSON(res, 200, {
      pages: session.pages,
      count: session.pages.length,
      done: session.done
    });
  }

  // End session
  if (req.method === 'POST' && pathname === '/api/end') {
    const token = url.searchParams.get('session');

    if (token) {
      sessions.delete(token);
    }

    return sendJSON(res, 200, {
      ok: true
    });
  }

  // Serve website files
  const filePath = pathname === '/'
    ? path.join(ROOT, 'index.html')
    : path.resolve(ROOT, '.' + pathname);

  if (
    !filePath.startsWith(ROOT + path.sep) &&
    filePath !== path.join(ROOT, 'index.html')
  ) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, {
        'Content-Type': 'text/plain'
      });

      return res.end('Not found: ' + pathname);
    }

    res.writeHead(200, {
      'Content-Type':
        MIME[path.extname(filePath).toLowerCase()] ||
        'application/octet-stream',
      'Cache-Control': 'no-cache'
    });

    res.end(content);
  });
});

// Remove expired sessions every 10 minutes
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;

  for (const [token, session] of sessions) {
    if (session.createdAt < cutoff) {
      sessions.delete(token);
    }
  }
}, 10 * 60 * 1000);

// Start server
server.listen(PORT, '0.0.0.0', () => {
  console.log(
    '\n✅ PDFAura server running on port ' + PORT
  );
});
