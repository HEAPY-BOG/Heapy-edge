'use strict';
// Small helpers that make the pages quick on a small board: static files are read once,
// kept compressed in memory and answered with 304 when the browser already has them; JSON
// larger than a kilobyte goes out gzipped. Used by the box's setup page and by the cloud.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json']);
const wantsGzip = req => /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));

class StaticFiles {
  constructor(root, headers = {}) { this.root = root; this.headers = headers; this.cache = new Map(); }
  // true when the request was answered
  serve(req, res, p) {
    if (p === '/') p = '/index.html';
    const f = path.normalize(path.join(this.root, p));
    if (!f.startsWith(this.root)) return false;
    let st; try { st = fs.statSync(f); } catch { return false; }
    if (st.isDirectory()) return false;
    let e = this.cache.get(f);
    if (!e || e.mtime !== st.mtimeMs || e.size !== st.size) {
      const raw = fs.readFileSync(f); const ext = path.extname(f);
      e = { mtime: st.mtimeMs, size: st.size, raw, type: TYPES[ext] || 'application/octet-stream',
        gz: COMPRESSIBLE.has(ext) && raw.length > 512 ? zlib.gzipSync(raw, { level: 9 }) : null,
        etag: `"${crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 20)}"` };
      this.cache.set(f, e);
    }
    // always revalidate (a new release must show at once), but a revalidation costs no body
    const h = { 'content-type': e.type, etag: e.etag, 'cache-control': 'no-cache', vary: 'Accept-Encoding', ...this.headers };
    if (req.headers['if-none-match'] === e.etag) { res.writeHead(304, h); res.end(); return true; }
    const body = e.gz && wantsGzip(req) ? e.gz : e.raw;
    if (body === e.gz) h['content-encoding'] = 'gzip';
    h['content-length'] = body.length;
    res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
}

function sendJson(req, res, code, obj, extra = {}) {
  let body = Buffer.from(JSON.stringify(obj));
  const h = { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra };
  if (body.length > 1024 && req && wantsGzip(req)) { body = zlib.gzipSync(body, { level: 4 }); h['content-encoding'] = 'gzip'; h.vary = 'Accept-Encoding'; }
  h['content-length'] = body.length;
  res.writeHead(code, h); res.end(body);
}

module.exports = { StaticFiles, sendJson, TYPES };
