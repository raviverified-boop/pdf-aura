// server.js — PDFAura
// Existing scanner, QR and phone upload APIs + PostgreSQL Reviews + Admin Delete

const http = require('http');
const fs = require('fs');
const QRCode = require('qrcode');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Pool } = require('pg');

// PostgreSQL connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false
});

pool.on('error', err => {
  console.error('PostgreSQL pool error:', err.message);
});

let reviewsTableReady = false;

async function ensureReviewsTable() {
  if (reviewsTableReady) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tool_reviews (
      id BIGSERIAL PRIMARY KEY,
      tool_slug VARCHAR(80) NOT NULL,
      display_name VARCHAR(60),
      overall SMALLINT NOT NULL CHECK (overall BETWEEN 1 AND 5),
      experience SMALLINT NOT NULL CHECK (experience BETWEEN 1 AND 5),
      speed SMALLINT NOT NULL CHECK (speed BETWEEN 1 AND 5),
      output_quality SMALLINT NOT NULL CHECK (output_quality BETWEEN 1 AND 5),
      privacy_experience SMALLINT NOT NULL CHECK (privacy_experience BETWEEN 1 AND 5),
      ease_of_use SMALLINT NOT NULL CHECK (ease_of_use BETWEEN 1 AND 5),
      review_text VARCHAR(1000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS tool_reviews_tool_created_idx
    ON tool_reviews(tool_slug, created_at DESC)
  `);

  reviewsTableReady = true;
}

const reviewRateLimits = new Map();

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
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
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
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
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

  // Create phone scanning session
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

  // GET REVIEWS
  if (req.method === 'GET' && pathname === '/api/reviews') {
    (async () => {
      try {
        await ensureReviewsTable();

        const tool = (
          url.searchParams.get('tool') || 'all'
        ).slice(0, 80);

        const limit = Math.min(
          30,
          Math.max(1, Number(url.searchParams.get('limit')) || 10)
        );

        const where = tool === 'all'
          ? ''
          : 'WHERE tool_slug = $1';

        const params = tool === 'all' ? [] : [tool];

        const limitParam = tool === 'all' ? '$1' : '$2';

        const [summary, recent] = await Promise.all([
          pool.query(
            `SELECT
              COUNT(*)::int AS count,
              ROUND(AVG(overall)::numeric, 1) AS average
             FROM tool_reviews ${where}`,
            params
          ),

          pool.query(
            `SELECT
              id, tool_slug, display_name, overall,
              experience, speed, output_quality,
              privacy_experience, ease_of_use,
              review_text, created_at
             FROM tool_reviews ${where}
             ORDER BY created_at DESC
             LIMIT ${limitParam}`,
            [...params, limit]
          )
        ]);

        sendJSON(res, 200, {
          summary: summary.rows[0],
          reviews: recent.rows
        });

      } catch (error) {
        console.error('Reviews GET:', error.message);

        sendJSON(res, 503, {
          error: 'Reviews temporarily unavailable'
        });
      }
    })();

    return;
  }

  // SUBMIT REVIEW
  if (req.method === 'POST' && pathname === '/api/reviews') {
    let body = '';

    req.on('data', chunk => {
      body += chunk;

      if (body.length > 12000) {
        sendJSON(res, 413, {
          error: 'Review too long'
        });

        req.destroy();
      }
    });

    req.on('end', () => {
      (async () => {
        try {
          const ip = (
            req.headers['x-forwarded-for'] ||
            req.socket.remoteAddress ||
            'unknown'
          ).toString().split(',')[0].trim();

          const now = Date.now();

          if (
            now - (reviewRateLimits.get(ip) || 0) < 60000
          ) {
            return sendJSON(res, 429, {
              error: 'Please wait one minute before another review'
            });
          }

          const data = JSON.parse(body || '{}');

          const tool = String(data.tool || '').toLowerCase();

          if (!/^[a-z0-9-]{1,80}$/.test(tool)) {
            return sendJSON(res, 400, {
              error: 'Invalid tool'
            });
          }

          const fields = [
            'overall',
            'experience',
            'speed',
            'output_quality',
            'privacy_experience',
            'ease_of_use'
          ];

          if (
            fields.some(key =>
              !Number.isInteger(Number(data[key])) ||
              Number(data[key]) < 1 ||
              Number(data[key]) > 5
            )
          ) {
            return sendJSON(res, 400, {
              error: 'Rate every category from 1 to 5'
            });
          }

          await ensureReviewsTable();

          const result = await pool.query(
            `INSERT INTO tool_reviews (
              tool_slug,
              display_name,
              overall,
              experience,
              speed,
              output_quality,
              privacy_experience,
              ease_of_use,
              review_text
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            RETURNING *`,
            [
              tool,
              String(data.display_name || '').trim().slice(0, 60) || null,
              ...fields.map(key => Number(data[key])),
              String(data.review_text || '').trim().slice(0, 1000)
            ]
          );

          reviewRateLimits.set(ip, now);

          sendJSON(res, 201, {
            ok: true,
            review: result.rows[0]
          });

        } catch (error) {
          console.error('Reviews POST:', error.message);

          sendJSON(res, 503, {
            error: 'Could not save review. Please try again.'
          });
        }
      })();
    });

    return;
  }

  // ADMIN: Delete review securely using admin key
  if (
    req.method === 'POST' &&
    pathname === '/api/admin/reviews/delete'
  ) {
    const suppliedKey = String(
      req.headers['x-admin-key'] || ''
    );

    const expectedKey = String(
      process.env.PDFAURA_ADMIN_KEY || ''
    );

    if (!expectedKey) {
      return sendJSON(res, 503, {
        error: 'Admin key is not configured on the server'
      });
    }

    const supplied = Buffer.from(suppliedKey);
    const expected = Buffer.from(expectedKey);

    if (
      supplied.length !== expected.length ||
      !crypto.timingSafeEqual(supplied, expected)
    ) {
      return sendJSON(res, 401, {
        error: 'Unauthorized'
      });
    }

    let body = '';

    req.on('data', chunk => {
      body += chunk.toString();

      if (body.length > 2000) {
        sendJSON(res, 413, {
          error: 'Request too large'
        });

        req.destroy();
      }
    });

    req.on('end', () => {
      (async () => {
        try {
          const data = JSON.parse(body || '{}');
          const id = Number(data.id);

          if (!Number.isSafeInteger(id) || id < 1) {
            return sendJSON(res, 400, {
              error: 'A valid review ID is required'
            });
          }

          await ensureReviewsTable();

          const result = await pool.query(
            'DELETE FROM tool_reviews WHERE id = $1 RETURNING id',
            [id]
          );

          if (!result.rowCount) {
            return sendJSON(res, 404, {
              error: 'Review not found'
            });
          }

          return sendJSON(res, 200, {
            ok: true,
            deleted_id: id
          });

        } catch (error) {
          console.error('Admin review delete:', error.message);

          return sendJSON(res, 400, {
            error: 'Could not delete review'
          });
        }
      })();
    });

    return;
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
