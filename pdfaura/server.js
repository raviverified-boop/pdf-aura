
// server.js — PDFAura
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
  '.xml': 'application/xml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf': 'application/pdf',
  '.webp': 'image/webp'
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

const SESSION_TTL_MS = 2 * 60 * 1000;

const ALLOWED_STATUS = new Set([
  'phone_connected',
  'photos_selected',
  'photo_captured',
  'id_front_captured',
  'id_back_captured',
  'uploading',
  'complete'
]);

function getSession(token) {
  if (
    !token ||
    typeof token !== 'string' ||
    !/^[a-f0-9]{16}$/.test(token)
  ) {
    return null;
  }

  const s = sessions.get(token);

  if (!s) return null;

  if (s.expiresAt && Date.now() >= s.expiresAt) {
    sessions.delete(token);
    return null;
  }

  return s;
}

// ======================================
// WIFI PRINT CONFIGURATION
// ======================================

const WIFI_PRINT_TOKEN =
  process.env.WIFI_PRINT_TOKEN ||
  '9d2c8a71f4b603e5a9c0d7b2e6f1834a5c8d1e7b3f9026a4';

const WIFI_PRINT_MAX_BYTES = 50 * 1024 * 1024;
const WIFI_PRINT_IDLE_MS = 60 * 60 * 1000;
const WIFI_HEARTBEAT_TIMEOUT_MS = 15 * 1000;

const WIFI_PRINT_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp'
]);

const wifiPrintState = {
  enabled: false,
  file: null,
  connected: false,
  lastUploadAt: 0,
  heartbeatAt: 0
};

function validWifiPrintToken(value) {
  return typeof value === 'string' &&
    value === WIFI_PRINT_TOKEN;
}

function safePrintFilename(name) {
  return String(name || 'document')
    .replace(/[\\/\0\r\n]/g, '_')
    .replace(/[<>:"|?*]/g, '_')
    .slice(0, 140) || 'document';
}

function wifiPrintOff() {
  wifiPrintState.enabled = false;
  wifiPrintState.file = null;
  wifiPrintState.connected = false;
  wifiPrintState.heartbeatAt = 0;
}

function checkWifiPrintHeartbeat() {
  if (
    wifiPrintState.enabled &&
    (
      !wifiPrintState.heartbeatAt ||
      Date.now() - wifiPrintState.heartbeatAt >
      WIFI_HEARTBEAT_TIMEOUT_MS
    )
  ) {
    wifiPrintOff();

    console.log(
      'WiFi Print AUTO OFF: laptop dashboard heartbeat lost'
    );
  }
}

function readSmallJSON(req, res, callback) {
  let raw = '';

  req.on('data', chunk => {
    raw += chunk;

    if (raw.length > 4096) {
      sendJSON(res, 413, {
        error: 'Request too large'
      });

      req.destroy();
    }
  });

  req.on('end', () => {
    try {
      callback(JSON.parse(raw || '{}'));
    } catch (_) {
      sendJSON(res, 400, {
        error: 'Invalid JSON'
      });
    }
  });
}

// ======================================
// MAIN SERVER
// ======================================

const server = http.createServer((req, res) => {
  const url = new URL(
    req.url,
    'http://' + (req.headers.host || 'localhost')
  );

  const pathname = url.pathname;

  // IMPORTANT:
  // Do not check stale heartbeat before processing a new heartbeat.
  // Preview and dashboard both send heartbeat every 5 seconds.

  if (
    pathname.startsWith('/api/wifi-print/') &&
    pathname !== '/api/wifi-print/heartbeat' &&
    pathname !== '/api/wifi-print/config' &&
    pathname !== '/api/wifi-print/toggle'
  ) {
    checkWifiPrintHeartbeat();
  }

  // ======================================
  // PERMANENT WIFI PRINT QR CONFIG
  // ======================================

  if (
    req.method === 'GET' &&
    pathname === '/api/wifi-print/config'
  ) {
    const proto = (
      req.headers['x-forwarded-proto'] ||
      (req.socket.encrypted ? 'https' : 'http')
    ).split(',')[0].trim();

    const host = req.headers.host || ('localhost:' + PORT);

    const phoneUrl =
      proto +
      '://' +
      host +
      '/wifi-send.html?token=' +
      encodeURIComponent(WIFI_PRINT_TOKEN);

    return sendJSON(res, 200, {
      ok: true,
      phoneUrl,
      enabled: wifiPrintState.enabled
    });
  }

  // ======================================
  // WIFI PRINT STATUS
  // ======================================

  if (
    req.method === 'GET' &&
    pathname === '/api/wifi-print/status'
  ) {
    const token = url.searchParams.get('token');

    if (!validWifiPrintToken(token)) {
      return sendJSON(res, 403, {
        error: 'Invalid permanent QR token.'
      });
    }

    return sendJSON(res, 200, {
      ok: true,
      enabled: wifiPrintState.enabled,
      connected: wifiPrintState.connected,

      file: wifiPrintState.file
        ? {
            name: wifiPrintState.file.name,
            size: wifiPrintState.file.data.length,
            type: wifiPrintState.file.type,
            uploadedAt: wifiPrintState.file.uploadedAt
          }
        : null,

      idleMsRemaining: wifiPrintState.enabled
        ? Math.max(
            0,
            WIFI_PRINT_IDLE_MS -
            (Date.now() - wifiPrintState.lastUploadAt)
          )
        : 0
    });
  }

  // ======================================
  // WIFI PRINT ON / OFF
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/toggle'
  ) {
    return readSmallJSON(req, res, d => {
      if (typeof d.enabled !== 'boolean') {
        return sendJSON(res, 400, {
          error: 'enabled must be boolean'
        });
      }

      if (d.enabled) {
        wifiPrintState.enabled = true;
        wifiPrintState.connected = false;
        wifiPrintState.file = null;
        wifiPrintState.lastUploadAt = Date.now();
        wifiPrintState.heartbeatAt = Date.now();
      } else {
        wifiPrintOff();
      }

      return sendJSON(res, 200, {
        ok: true,
        enabled: wifiPrintState.enabled
      });
    });
  }

  // ======================================
  // DASHBOARD + PREVIEW HEARTBEAT
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/heartbeat'
  ) {
    if (!wifiPrintState.enabled) {
      return sendJSON(res, 409, {
        error: 'Print station is OFF.'
      });
    }

    // Refresh heartbeat immediately.
    wifiPrintState.heartbeatAt = Date.now();

    return sendJSON(res, 200, {
      ok: true,
      enabled: true
    });
  }

  // ======================================
  // MANUAL PAGE CLOSED
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/page-closed'
  ) {
    wifiPrintOff();

    return sendJSON(res, 200, {
      ok: true,
      enabled: false
    });
  }

  // ======================================
  // PHONE CONNECT
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/connect'
  ) {
    if (
      !validWifiPrintToken(
        url.searchParams.get('token')
      )
    ) {
      return sendJSON(res, 403, {
        error: 'Invalid permanent QR token.'
      });
    }

    if (!wifiPrintState.enabled) {
      return sendJSON(res, 403, {
        error: 'Laptop WiFi Print is OFF. Upload is blocked.'
      });
    }

    wifiPrintState.connected = true;

    return sendJSON(res, 200, {
      ok: true,
      connected: true
    });
  }

  // ======================================
  // PHONE DISCONNECT
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/disconnect'
  ) {
    if (
      !validWifiPrintToken(
        url.searchParams.get('token')
      )
    ) {
      return sendJSON(res, 403, {
        error: 'Invalid permanent QR token.'
      });
    }

    wifiPrintState.connected = false;

    return sendJSON(res, 200, {
      ok: true,
      connected: false
    });
  }

  // ======================================
  // PHONE FILE UPLOAD
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/upload'
  ) {
    if (
      !validWifiPrintToken(
        url.searchParams.get('token')
      )
    ) {
      return sendJSON(res, 403, {
        error: 'Invalid permanent QR token.'
      });
    }

    if (!wifiPrintState.enabled) {
      return sendJSON(res, 403, {
        error: 'Laptop WiFi Print is OFF. Upload is blocked.'
      });
    }

    if (wifiPrintState.file) {
      return sendJSON(res, 409, {
        error: 'A file is already waiting on the laptop. Print or cancel it first.'
      });
    }

    const type = String(
      req.headers['content-type'] || ''
    ).split(';')[0].trim().toLowerCase();

    if (!WIFI_PRINT_TYPES.has(type)) {
      return sendJSON(res, 415, {
        error: 'Only PDF, JPG, PNG and WEBP files are supported.'
      });
    }

    const filename = safePrintFilename(
      url.searchParams.get('name') || 'document'
    );

    const chunks = [];
    let total = 0;
    let tooLarge = false;

    req.on('data', chunk => {
      total += chunk.length;

      if (total > WIFI_PRINT_MAX_BYTES) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });

    req.on('end', () => {
      if (tooLarge) {
        return sendJSON(res, 413, {
          error: 'Maximum file size is 50 MB.'
        });
      }

      if (!total) {
        return sendJSON(res, 400, {
          error: 'The uploaded file is empty.'
        });
      }

      // Recheck before accepting completed upload.
      checkWifiPrintHeartbeat();

      if (!wifiPrintState.enabled) {
        return sendJSON(res, 403, {
          error: 'Laptop WiFi Print was turned OFF during upload.'
        });
      }

      if (wifiPrintState.file) {
        return sendJSON(res, 409, {
          error: 'Another file is already waiting. Print or cancel it first.'
        });
      }

      const data = Buffer.concat(chunks, total);

      wifiPrintState.file = {
        name: filename,
        type,
        data,
        uploadedAt: Date.now()
      };

      wifiPrintState.lastUploadAt = Date.now();

      return sendJSON(res, 201, {
        ok: true,
        name: filename,
        size: data.length,
        type
      });
    });

    req.on('error', () => {
      if (!res.headersSent) {
        sendJSON(res, 400, {
          error: 'Upload interrupted.'
        });
      }
    });

    return;
  }

  // ======================================
  // GET UPLOADED FILE
  // ======================================

  if (
    req.method === 'GET' &&
    pathname === '/api/wifi-print/file'
  ) {
    if (
      !validWifiPrintToken(
        url.searchParams.get('token')
      )
    ) {
      return sendJSON(res, 403, {
        error: 'Invalid permanent QR token.'
      });
    }

    if (!wifiPrintState.enabled || !wifiPrintState.file) {
      return sendJSON(res, 404, {
        error: 'No file is available.'
      });
    }

    const f = wifiPrintState.file;

    res.writeHead(200, {
      'Content-Type': f.type,
      'Content-Length': f.data.length,
      'Content-Disposition':
        'inline; filename="' +
        f.name.replace(/["\\]/g, '_') +
        '"',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff'
    });

    return res.end(f.data);
  }

  // ======================================
  // CANCEL FILE
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/cancel'
  ) {
    if (
      !validWifiPrintToken(
        url.searchParams.get('token')
      )
    ) {
      return sendJSON(res, 403, {
        error: 'Invalid permanent QR token.'
      });
    }

    wifiPrintState.file = null;

    return sendJSON(res, 200, {
      ok: true,
      enabled: wifiPrintState.enabled
    });
  }

  // ======================================
  // PRINT COMPLETE
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/wifi-print/complete'
  ) {
    if (
      !validWifiPrintToken(
        url.searchParams.get('token')
      )
    ) {
      return sendJSON(res, 403, {
        error: 'Invalid permanent QR token.'
      });
    }

    wifiPrintState.file = null;

    return sendJSON(res, 200, {
      ok: true,
      enabled: wifiPrintState.enabled
    });
  }

  // ======================================
  // OPTIONS
  // ======================================

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });

    return res.end();
  }

  // ======================================
  // QR GENERATION
  // ======================================

  if (
    req.method === 'GET' &&
    pathname === '/api/qr'
  ) {
    const text = url.searchParams.get('text');

    if (!text) {
      return sendJSON(res, 400, {
        error: 'Missing text'
      });
    }

    QRCode.toBuffer(text, {
      type: 'png',
      width: 240,
      margin: 2,
      errorCorrectionLevel: 'H'
    }, (err, buffer) => {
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
    });

    return;
  }

  // ======================================
  // CREATE PHONE SESSION
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/session'
  ) {
    const token = crypto.randomBytes(8).toString('hex');

    sessions.set(token, {
      pages: [],
      createdAt: Date.now(),
      activatedAt: null,
      expiresAt: null,
      done: false,
      statusEvents: []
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
        proto +
        '://' +
        baseHost +
        '/phone.html?session=' +
        token
    });
  }

  // ======================================
  // ACTIVATE SESSION
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/activate'
  ) {
    const token = url.searchParams.get('session');

    const s =
      token && /^[a-f0-9]{16}$/.test(token)
        ? sessions.get(token)
        : null;

    if (!s || (s.expiresAt && Date.now() >= s.expiresAt)) {
      if (token) sessions.delete(token);

      return sendJSON(res, 410, {
        error: 'Session expired. Please scan a new QR code.'
      });
    }

    if (!s.activatedAt) {
      s.activatedAt = Date.now();
      s.expiresAt = s.activatedAt + SESSION_TTL_MS;
    }

    const remainingMs = Math.max(
      0,
      s.expiresAt - Date.now()
    );

    return sendJSON(res, 200, {
      ok: true,
      expiresAt: s.expiresAt,
      remainingMs
    });
  }

  // ======================================
  // PHONE STATUS EVENTS
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/status'
  ) {
    const s = getSession(
      url.searchParams.get('session')
    );

    if (!s) {
      return sendJSON(res, 410, {
        error: 'Session expired or invalid.'
      });
    }

    let body = '';

    req.on('data', chunk => {
      body += chunk;

      if (body.length > 4096) {
        sendJSON(res, 413, {
          error: 'Status payload too large'
        });

        req.destroy();
      }
    });

    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');

        if (!data || !ALLOWED_STATUS.has(data.type)) {
          return sendJSON(res, 400, {
            error: 'Invalid status event'
          });
        }

        const event = {
          type: data.type,
          detail:
            typeof data.detail === 'string'
              ? data.detail.slice(0, 80)
              : '',
          ts: Date.now()
        };

        const previous =
          s.statusEvents[s.statusEvents.length - 1];

        if (
          !previous ||
          previous.type !== event.type ||
          previous.detail !== event.detail
        ) {
          s.statusEvents.push(event);

          if (s.statusEvents.length > 30) {
            s.statusEvents.shift();
          }
        }

        return sendJSON(res, 200, {
          ok: true
        });
      } catch (_) {
        return sendJSON(res, 400, {
          error: 'Bad JSON'
        });
      }
    });

    return;
  }

  // ======================================
  // NORMAL PHONE IMAGE UPLOAD
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/upload'
  ) {
    const s = getSession(
      url.searchParams.get('session')
    );

    if (!s) {
      return sendJSON(res, 410, {
        error: 'Session expired or invalid. Please scan a new QR code.'
      });
    }

    if (s.pages.length >= 10) {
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

        if (
          !data ||
          typeof data.image !== 'string' ||
          !/^data:image\/(jpeg|png|webp);base64,/i.test(data.image)
        ) {
          return sendJSON(res, 400, {
            error: 'A valid JPEG, PNG, or WebP image is required'
          });
        }

        s.pages.push({
          image: data.image,
          width: data.width || 0,
          height: data.height || 0,
          kind: data.kind === 'passport'
            ? 'passport'
            : 'document',
          ts: Date.now()
        });

        return sendJSON(res, 200, {
          ok: true,
          count: s.pages.length
        });
      } catch (_) {
        return sendJSON(res, 400, {
          error: 'Bad JSON'
        });
      }
    });

    return;
  }

  // ======================================
  // MARK SESSION DONE
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/done'
  ) {
    const s = getSession(
      url.searchParams.get('session')
    );

    if (!s) {
      return sendJSON(res, 410, {
        error: 'Session expired or invalid. Please scan a new QR code.'
      });
    }

    s.done = true;

    return sendJSON(res, 200, {
      ok: true
    });
  }

  // ======================================
  // GET SESSION PAGES
  // ======================================

  if (
    req.method === 'GET' &&
    pathname === '/api/pages'
  ) {
    const s = getSession(
      url.searchParams.get('session')
    );

    if (!s) {
      return sendJSON(res, 410, {
        error: 'Session expired or invalid. Please scan a new QR code.'
      });
    }

    return sendJSON(res, 200, {
      pages: s.pages,
      count: s.pages.length,
      done: s.done,
      expiresAt: s.expiresAt,
      statusEvents: s.statusEvents
    });
  }

  // ======================================
  // END SESSION
  // ======================================

  if (
    req.method === 'POST' &&
    pathname === '/api/end'
  ) {
    const token = url.searchParams.get('session');

    if (token) {
      sessions.delete(token);
    }

    return sendJSON(res, 200, {
      ok: true
    });
  }

  // ======================================
  // STATIC FILES
  // ======================================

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

// ======================================
// CLEANUP / AUTO OFF
// ======================================

setInterval(() => {
  const now = Date.now();

  // Turn OFF if dashboard AND preview stop sending heartbeat.
  checkWifiPrintHeartbeat();

  // Existing one-hour idle timeout.
  if (
    wifiPrintState.enabled &&
    now - wifiPrintState.lastUploadAt >= WIFI_PRINT_IDLE_MS
  ) {
    wifiPrintOff();
  }

  // Clean expired phone sessions.
  for (const [token, s] of sessions) {
    if (
      (s.expiresAt && now >= s.expiresAt) ||
      (!s.expiresAt && now - s.createdAt > 10 * 60 * 1000)
    ) {
      sessions.delete(token);
    }
  }
}, 10 * 1000);

// ======================================
// START SERVER
// ======================================

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    '\n✅ PDFAura server running on port ' + PORT
  );
});
