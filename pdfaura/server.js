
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
  '.html':'text/html; charset=utf-8',
  '.js':'application/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8',
  '.json':'application/json; charset=utf-8',
  '.svg':'image/svg+xml',
  '.png':'image/png',
  '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg',
  '.ico':'image/x-icon',
  '.txt':'text/plain; charset=utf-8',
  '.xml':'application/xml',
  '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf':'application/pdf',
  '.webp':'image/webp'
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
  res.writeHead(code, {
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma':'no-cache',
    'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Headers':'Content-Type',
    'Access-Control-Allow-Methods':'GET, POST, OPTIONS'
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
  if (!token || typeof token !== 'string' || !/^[a-f0-9]{16}$/.test(token)) return null;

  const s = sessions.get(token);
  if (!s) return null;

  if (s.expiresAt && Date.now() >= s.expiresAt) {
    sessions.delete(token);
    return null;
  }

  return s;
}

// ── PDFAura temporary wireless print queue ──

const PRINT_TOKEN = process.env.PRINT_TOKEN || 'CHANGE_THIS_PERMANENT_TOKEN';
const PRINT_AGENT_KEY = process.env.PRINT_AGENT_KEY || '';

const printState = {
  enabled:false,
  job:null,
  agentSeenAt:0,
  lastActivity:0
};

const PRINT_IDLE_MS = 10 * 60 * 1000;
const PRINT_MAX_BYTES = 25 * 1024 * 1024;

function agentOK(req) {
  return !!PRINT_AGENT_KEY &&
    req.headers['x-print-agent-key'] === PRINT_AGENT_KEY;
}

function readPrintBody(req, max=65536) {
  return new Promise((resolve,reject) => {
    let chunks=[], n=0;

    req.on('data',c => {
      n += c.length;

      if (n > max) {
        reject(new Error('Payload too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });

    req.on('end',() => resolve(Buffer.concat(chunks)));
    req.on('error',reject);
  });
}

function printJSON(res,code,obj) {
  return sendJSON(res,code,obj);
}

// ── Print dashboard status with live file information ──

function printStatus() {
  const j = printState.job;

  return {
    enabled:printState.enabled,
    job:!!j,

    jobInfo:j ? {
      id:j.id,
      filename:j.filename,
      extension:j.extension,

      category:['.jpg','.jpeg','.png','.webp'].includes(j.extension)
        ? 'Photo'
        : 'Document',

      mode:j.mode,
      status:j.status,
      createdAt:j.createdAt,
      message:j.message || '',

      previewUrl:[
        '.jpg','.jpeg','.png','.webp','.pdf'
      ].includes(j.extension)
        ? '/api/print/preview?token=' +
          encodeURIComponent(PRINT_TOKEN) +
          '&id=' + encodeURIComponent(j.id)
        : ''

    } : null,

    agentOnline:Date.now() - printState.agentSeenAt < 15000,
    lastActivity:printState.lastActivity,

    message:printState.enabled
      ? 'Auto OFF after 10 minutes without activity.'
      : 'Server is OFF; uploads are blocked.'
  };
}

const server = http.createServer((req,res) => {

  const url = new URL(
    req.url,
    'http://' + (req.headers.host || 'localhost')
  );

  const pathname = url.pathname;

  // ── Print dashboard config ──

  if (req.method === 'GET' && pathname === '/api/print/config') {
    return printJSON(res,200,{token:PRINT_TOKEN});
  }

  // ── Print dashboard status ──

  if (req.method === 'GET' && pathname === '/api/print/status') {
    return printJSON(res,200,printStatus());
  }

  // ── Print server ON / OFF ──

  if (req.method === 'POST' && pathname === '/api/print/toggle') {

    let raw = '';

    req.on('data',c => {
      raw += c;
      if (raw.length > 2048) req.destroy();
    });

    req.on('end',() => {
      try {
        const d = JSON.parse(raw || '{}');

        if (typeof d.enabled !== 'boolean') {
          return printJSON(res,400,{
            error:'enabled must be boolean'
          });
        }

        printState.enabled = d.enabled;
        printState.lastActivity = Date.now();

        if (!d.enabled && printState.job &&
            printState.job.status === 'queued') {
          printState.job = null;
        }

        return printJSON(res,200,{
          ok:true,
          ...printStatus()
        });

      } catch(e) {
        return printJSON(res,400,{
          error:'Invalid JSON'
        });
      }
    });

    return;
  }

  // ── Receive uploaded print file ──

  if (req.method === 'POST' && pathname === '/api/print/upload') {

    if (!printState.enabled) {
      return printJSON(res,403,{
        error:'Print server is OFF.'
      });
    }

    if (url.searchParams.get('token') !== PRINT_TOKEN) {
      return printJSON(res,403,{
        error:'Invalid print QR token.'
      });
    }

    if (printState.job) {
      return printJSON(res,409,{
        error:'Printer is busy. Please wait until the current job finishes.'
      });
    }

    const chunks = [];
    let n = 0;

    req.on('data',c => {
      n += c.length;

      if (n > PRINT_MAX_BYTES + 1024 * 1024) {
        req.destroy();
      }
    });

    req.on('data',c => chunks.push(c));

    req.on('end',() => {
      try {
        const b = Buffer.concat(chunks);

        const boundary = (req.headers['content-type'] || '')
          .match(/boundary=(?:(?:"([^"]+)")|([^;]+))/i);

        if (!boundary) {
          return printJSON(res,400,{
            error:'Expected multipart upload.'
          });
        }

        const marker = Buffer.from('--' + (boundary[1] || boundary[2]));

        let pos = b.indexOf(marker);
        let file = null;
        let mode = 'color';
        let filename = 'upload.bin';

        while (pos >= 0) {

          let hstart = pos + marker.length + 2;
          let hend = b.indexOf(Buffer.from('\r\n\r\n'),hstart);

          if (hend < 0) break;

          let headers = b.slice(hstart,hend).toString('utf8');
          let next = b.indexOf(marker,hend + 4);

          if (next < 0) break;

          let value = b.slice(hend + 4,next - 2);

          let nm = (headers.match(/name="([^"]+)"/i) || [])[1];

          if (nm === 'mode') {
            mode = value.toString('utf8').trim() === 'bw'
              ? 'bw'
              : 'color';
          }

          if (nm === 'file') {
            filename = (
              (headers.match(/filename="([^"]*)"/i) || [])[1]
              || 'upload.bin'
            ).replace(/[\\/]/g,'_').slice(0,120);

            file = Buffer.from(value);
          }

          pos = next;
        }

        if (!file || !file.length) {
          return printJSON(res,400,{
            error:'No file received.'
          });
        }

        if (file.length > PRINT_MAX_BYTES) {
          return printJSON(res,413,{
            error:'Maximum file size is 25 MB.'
          });
        }

        const ext = path.extname(filename).toLowerCase();

        if (![
          '.jpg','.jpeg','.png','.webp',
          '.pdf','.doc','.docx'
        ].includes(ext)) {
          return printJSON(res,415,{
            error:'Unsupported file type.'
          });
        }

        const id = crypto.randomBytes(12).toString('hex');

        printState.job = {
          id,
          filename,
          extension:ext,
          mode,
          data:file,
          status:'queued',
          createdAt:Date.now(),
          message:''
        };

        printState.lastActivity = Date.now();

        return printJSON(res,202,{
          ok:true,
          jobId:id
        });

      } catch(e) {
        return printJSON(res,400,{
          error:'Could not read upload.'
        });
      }
    });

    return;
  }

  // ── Live photo / PDF preview for dashboard ──

  if (req.method === 'GET' && pathname === '/api/print/preview') {

    if (url.searchParams.get('token') !== PRINT_TOKEN) {
      return printJSON(res,403,{
        error:'Invalid token'
      });
    }

    const j = printState.job;

    if (!j || j.id !== url.searchParams.get('id')) {
      return printJSON(res,404,{
        error:'Print job not found'
      });
    }

    const previewTypes = {
      '.jpg':'image/jpeg',
      '.jpeg':'image/jpeg',
      '.png':'image/png',
      '.webp':'image/webp',
      '.pdf':'application/pdf'
    };

    const contentType = previewTypes[j.extension];

    if (!contentType) {
      return printJSON(res,415,{
        error:'Preview is not available for this file type.'
      });
    }

    res.writeHead(200,{
      'Content-Type':contentType,
      'Content-Length':j.data.length,
      'Content-Disposition':'inline',
      'Cache-Control':'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options':'nosniff'
    });

    return res.end(j.data);
  }

  // ── Check individual print job ──

  if (req.method === 'GET' && pathname === '/api/print/job') {

    if (url.searchParams.get('token') !== PRINT_TOKEN) {
      return printJSON(res,403,{
        error:'Invalid token'
      });
    }

    const j = printState.job;

    if (!j || j.id !== url.searchParams.get('id')) {
      return printJSON(res,404,{
        status:'unknown'
      });
    }

    return printJSON(res,200,{
      status:j.status,
      message:j.message || ''
    });
  }

  // ── Agent heartbeat ──

  if (req.method === 'POST' && pathname === '/api/print/heartbeat') {

    if (!agentOK(req)) {
      return printJSON(res,401,{
        error:'Print agent authentication failed.'
      });
    }

    printState.agentSeenAt = Date.now();

    return printJSON(res,200,{
      ok:true,
      agentOnline:true
    });
  }

  // ── Windows print agent routes ──

  if (
    pathname.startsWith('/api/print/') &&
    ['GET','POST'].includes(req.method) &&
    ['next','download','complete'].includes(pathname.split('/').pop())
  ) {

    if (!agentOK(req)) {
      return printJSON(res,401,{
        error:'Print agent authentication failed.'
      });
    }

    printState.agentSeenAt = Date.now();

    // Get next queued job

    if (req.method === 'GET' && pathname === '/api/print/next') {

      const j = printState.enabled &&
        printState.job &&
        printState.job.status === 'queued'
          ? printState.job
          : null;

      if (j) {

        j.status = 'printing';
        printState.lastActivity = Date.now();

        return printJSON(res,200,{
          job:{
            id:j.id,
            filename:j.filename,
            extension:j.extension,
            mode:j.mode
          }
        });
      }

      return printJSON(res,200,{
        job:null
      });
    }

    // Download print job data

    if (req.method === 'GET' && pathname === '/api/print/download') {

      const j = printState.job;

      if (
        !j ||
        j.id !== url.searchParams.get('id') ||
        j.status !== 'printing'
      ) {
        return printJSON(res,404,{
          error:'Job not found'
        });
      }

      res.writeHead(200,{
        'Content-Type':'application/octet-stream',
        'Content-Disposition':'attachment; filename="' +
          j.filename.replace(/"/g,'') + '"',
        'Content-Length':j.data.length,
        'Cache-Control':'no-store'
      });

      return res.end(j.data);
    }

    // Mark job complete or failed

    if (req.method === 'POST' && pathname === '/api/print/complete') {

      let raw = '';

      req.on('data',c => {
        raw += c;
        if (raw.length > 4096) req.destroy();
      });

      req.on('end',() => {
        try {

          const d = JSON.parse(raw || '{}');
          const j = printState.job;

          if (!j || j.id !== d.id) {
            return printJSON(res,404,{
              error:'Job not found'
            });
          }

          if (d.ok) {

            printState.job = null;
            printState.lastActivity = Date.now();

            return printJSON(res,200,{
              ok:true,
              deleted:true
            });
          }

          j.status = 'error';
          j.message = String(d.message || 'Print failed').slice(0,300);

          return printJSON(res,200,{
            ok:true,
            deleted:false
          });

        } catch(e) {
          return printJSON(res,400,{
            error:'Invalid JSON'
          });
        }
      });

      return;
    }
  }

  // ── OPTIONS ──

  if (req.method === 'OPTIONS') {

    res.writeHead(204,{
      'Access-Control-Allow-Origin':'*',
      'Access-Control-Allow-Headers':'Content-Type',
      'Access-Control-Allow-Methods':'GET, POST, OPTIONS'
    });

    return res.end();
  }

  // ── QR code generation ──

  if (req.method === 'GET' && pathname === '/api/qr') {

    const text = url.searchParams.get('text');

    if (!text) {
      return sendJSON(res,400,{
        error:'Missing text'
      });
    }

    QRCode.toBuffer(text,{
      type:'png',
      width:240,
      margin:2,
      errorCorrectionLevel:'H'
    },(err,buffer) => {

      if (err) {
        return sendJSON(res,500,{
          error:'QR generation failed'
        });
      }

      res.writeHead(200,{
        'Content-Type':'image/png',
        'Cache-Control':'no-store'
      });

      res.end(buffer);
    });

    return;
  }

  // ── Create phone session ──

  if (req.method === 'POST' && pathname === '/api/session') {

    const token = crypto.randomBytes(8).toString('hex');

    sessions.set(token,{
      pages:[],
      createdAt:Date.now(),
      activatedAt:null,
      expiresAt:null,
      done:false,
      statusEvents:[]
    });

    const proto = (
      req.headers['x-forwarded-proto'] ||
      (req.socket.encrypted ? 'https' : 'http')
    ).split(',')[0].trim();

    const host = req.headers.host || ('localhost:' + PORT);

    const local = host.startsWith('localhost') ||
      host.startsWith('127.');

    const baseHost = local ? getLanIP() + ':' + PORT : host;

    return sendJSON(res,200,{
      token,
      phoneUrl:proto + '://' + baseHost + '/phone.html?session=' + token
    });
  }

  // ── Activate phone session ──

  if (req.method === 'POST' && pathname === '/api/activate') {

    const token = url.searchParams.get('session');

    const s = token && /^[a-f0-9]{16}$/.test(token)
      ? sessions.get(token)
      : null;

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

    const remainingMs = Math.max(0,s.expiresAt - Date.now());

    return sendJSON(res,200,{
      ok:true,
      expiresAt:s.expiresAt,
      remainingMs
    });
  }

  // ── Phone-side live activity events ──

  if (req.method === 'POST' && pathname === '/api/status') {

    const s = getSession(url.searchParams.get('session'));

    if (!s) {
      return sendJSON(res,410,{
        error:'Session expired or invalid.'
      });
    }

    let body = '';

    req.on('data',chunk => {
      body += chunk;

      if (body.length > 4096) {
        sendJSON(res,413,{
          error:'Status payload too large'
        });
        req.destroy();
      }
    });

    req.on('end',() => {
      try {

        const data = JSON.parse(body || '{}');

        if (!data || !ALLOWED_STATUS.has(data.type)) {
          return sendJSON(res,400,{
            error:'Invalid status event'
          });
        }

        const event = {
          type:data.type,
          detail:typeof data.detail === 'string'
            ? data.detail.slice(0,80)
            : '',
          ts:Date.now()
        };

        const previous = s.statusEvents[s.statusEvents.length - 1];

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

        return sendJSON(res,200,{
          ok:true
        });

      } catch(e) {
        return sendJSON(res,400,{
          error:'Bad JSON'
        });
      }
    });

    return;
  }

  // ── Receive scanned pages ──

  if (req.method === 'POST' && pathname === '/api/upload') {

    const s = getSession(url.searchParams.get('session'));

    if (!s) {
      return sendJSON(res,410,{
        error:'Session expired or invalid. Please scan a new QR code.'
      });
    }

    if (s.pages.length >= 10) {
      return sendJSON(res,400,{
        error:'Max 10 pages allowed'
      });
    }

    let body = '';
    let tooBig = false;

    req.on('data',chunk => {
      body += chunk;

      if (body.length > 50 * 1024 * 1024) {
        tooBig = true;

        res.writeHead(413,{
          'Content-Type':'application/json'
        });

        res.end(JSON.stringify({
          error:'Payload too large'
        }));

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
          width:data.width || 0,
          height:data.height || 0,
          kind:data.kind === 'passport' ? 'passport' : 'document',
          ts:Date.now()
        });

        return sendJSON(res,200,{
          ok:true,
          count:s.pages.length
        });

      } catch(e) {
        return sendJSON(res,400,{
          error:'Bad JSON'
        });
      }
    });

    return;
  }

  // ── Finish phone session ──

  if (req.method === 'POST' && pathname === '/api/done') {

    const s = getSession(url.searchParams.get('session'));

    if (!s) {
      return sendJSON(res,410,{
        error:'Session expired. Please scan a new QR code.'
      });
    }

    s.done = true;

    return sendJSON(res,200,{
      ok:true
    });
  }

  // ── Get uploaded pages ──

  if (req.method === 'GET' && pathname === '/api/pages') {

    const s = getSession(url.searchParams.get('session'));

    if (!s) {
      return sendJSON(res,410,{
        error:'Session expired. Please scan a new QR code.'
      });
    }

    return sendJSON(res,200,{
      pages:s.pages,
      count:s.pages.length,
      done:s.done,
      expiresAt:s.expiresAt,
      statusEvents:s.statusEvents
    });
  }

  // ── End session ──

  if (req.method === 'POST' && pathname === '/api/end') {

    const token = url.searchParams.get('session');

    if (token) sessions.delete(token);

    return sendJSON(res,200,{
      ok:true
    });
  }

  // ── Serve website files ──

  const filePath = pathname === '/'
    ? path.join(ROOT,'index.html')
    : path.resolve(ROOT,'.' + pathname);

  if (
    !filePath.startsWith(ROOT + path.sep) &&
    filePath !== path.join(ROOT,'index.html')
  ) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath,(err,content) => {

    if (err) {
      res.writeHead(404,{
        'Content-Type':'text/plain'
      });

      return res.end('Not found: ' + pathname);
    }

    res.writeHead(200,{
      'Content-Type':MIME[path.extname(filePath).toLowerCase()]
        || 'application/octet-stream',
      'Cache-Control':'no-cache'
    });

    res.end(content);
  });

});

// ── Automatic server OFF and session cleanup ──

setInterval(() => {

  const now = Date.now();

  if (
    printState.enabled &&
    now - printState.lastActivity >= PRINT_IDLE_MS
  ) {

    printState.enabled = false;

    if (printState.job && printState.job.status === 'queued') {
      printState.job = null;
    }
  }

  for (const [token,s] of sessions) {

    // Unopened QR sessions expire after 10 minutes.
    // Opened sessions expire after 2 minutes.

    if (
      (s.expiresAt && now >= s.expiresAt) ||
      (!s.expiresAt && now - s.createdAt > 10 * 60 * 1000)
    ) {
      sessions.delete(token);
    }
  }

},10 * 1000);

// ── Start server ──

server.listen(PORT,'0.0.0.0',() => {
  console.log('\n✅ PDFAura server running on port ' + PORT);
});
