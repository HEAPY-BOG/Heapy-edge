'use strict';
// HEAPY Edge Cloud: the central service every site box reports to and is managed
// from. Boxes reach it with outbound HTTPS only (contracts/upload-api.json):
// pairing, readings, check-in with settings and commands going back. People use
// the fleet pages; HEAPY Atlas and other programs use the API with a key; AI
// assistants use /mcp with the same sign-in as the box.
//
// Settings (environment, prefix EDGE_CLOUD_):
//   EDGE_CLOUD_DATA        data folder (default ./data-cloud)
//   EDGE_CLOUD_PORT        port (default 8780)      EDGE_CLOUD_BIND  address (default 127.0.0.1)
//   EDGE_CLOUD_PUBLIC_URL  the address boxes and assistants use (https://edge.example.com)
//   EDGE_CLOUD_TRUST_PROXY 1 when a reverse proxy in front signs people in and sets X-Remote-User
//   EDGE_CLOUD_ADMINS      comma list of user names with the admin role (others: editor via
//                          EDGE_CLOUD_EDITORS, else viewer)
//   EDGE_CLOUD_DEV_USER    act as this user with no proxy (127.0.0.1 only; development)
//   EDGE_CLOUD_KEEP_DAYS   how long readings are kept (default 3650)
//   EDGE_CLOUD_ASSIST      edit | read | off for AI assistants (default edit)
//   EDGE_CLOUD_ASSIST_PASSWORD  the password typed on the Allow page (required for assistants)
//   EDGE_CLOUD_CHECKIN_S   how often boxes check in, seconds (default 60)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { CloudStore } = require('./store');
const { CloudAssist } = require('./assist');
const { hashPw, checkPw } = require('../core/web');

const VERSION = require('../package.json').version;
const STATIC = path.join(__dirname, 'static');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
const env = (k, d) => (process.env['EDGE_CLOUD_' + k] !== undefined && process.env['EDGE_CLOUD_' + k] !== '' ? process.env['EDGE_CLOUD_' + k] : d);

class Cloud {
  constructor(opts = {}) {
    this.o = {
      data: path.resolve(opts.data || env('DATA', './data-cloud')), port: Number(opts.port ?? env('PORT', 8780)), bind: opts.bind || env('BIND', '127.0.0.1'),
      publicUrl: opts.publicUrl || env('PUBLIC_URL', ''), trustProxy: opts.trustProxy ?? env('TRUST_PROXY', '') === '1',
      admins: (opts.admins || env('ADMINS', '')).split(',').map(s => s.trim()).filter(Boolean),
      editors: (opts.editors || env('EDITORS', '')).split(',').map(s => s.trim()).filter(Boolean),
      devUser: opts.devUser || env('DEV_USER', ''), keepDays: Number(opts.keepDays ?? env('KEEP_DAYS', 3650)),
      assist: opts.assist || env('ASSIST', 'edit'), assistPassword: opts.assistPassword || env('ASSIST_PASSWORD', ''),
      checkinS: Number(opts.checkinS ?? env('CHECKIN_S', 60)), quiet: !!opts.quiet,
    };
    fs.mkdirSync(this.o.data, { recursive: true });
    this.logFile = path.join(this.o.data, 'cloud.log');
    this.store = new CloudStore(path.join(this.o.data, 'cloud.db'));
    this.assist = new CloudAssist(this);
    this.startedAt = Date.now();
    if (this.o.assistPassword) this.assistHash = hashPw(this.o.assistPassword);
  }
  log(level, msg) {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}\n`;
    if (!this.o.quiet) process.stdout.write(line);
    try { if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 5e6) fs.renameSync(this.logFile, this.logFile + '.1'); fs.appendFileSync(this.logFile, line); } catch { /* */ }
  }
  start() {
    if (!this.o.trustProxy && !this.o.devUser && !['127.0.0.1', '::1', 'localhost'].includes(this.o.bind)) {
      throw new Error('With no sign-in in front (EDGE_CLOUD_TRUST_PROXY=1) the cloud only listens on 127.0.0.1');
    }
    this.server = http.createServer((req, res) => this.handle(req, res).catch(e => {
      this.log('error', `${req.method} ${req.url}: ${e.stack || e.message}`);
      if (!res.headersSent) this.json(res, 500, { error: 'Something went wrong on the server. See the log.' });
    }));
    this.timer = setInterval(() => { try { this.store.prune(this.o.keepDays); this.store.pruneAssistTokens(); } catch { /* */ } }, 3600000);
    return new Promise(r => this.server.listen(this.o.port, this.o.bind, () => { this.log('info', `HEAPY Edge Cloud ${VERSION} on ${this.o.bind}:${this.port()} (data in ${this.o.data})`); r(this); }));
  }
  stop() { clearInterval(this.timer); return new Promise(r => { this.server.closeAllConnections?.(); this.server.close(() => { this.store.close(); r(); }); }); }
  port() { return this.server.address().port; }
  url() { return `http://127.0.0.1:${this.port()}`; }

  // ---- plumbing ----
  json(res, code, obj, extra = {}) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-frame-options': 'SAMEORIGIN', ...extra }); res.end(JSON.stringify(obj)); }
  body(req, limit = 50e6) {
    return new Promise((resolve, reject) => {
      let n = 0; const chunks = [];
      req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { try { let b = Buffer.concat(chunks); if (req.headers['content-encoding'] === 'gzip') b = zlib.gunzipSync(b); resolve(b.length ? JSON.parse(b) : {}); } catch (e) { reject(Object.assign(new Error('bad body'), { status: 400 })); } });
      req.on('error', reject);
    });
  }
  // Who is the person? The reverse proxy signs them in and sets X-Remote-User; we trust it only when told to.
  // An API key (Authorization: Bearer eak_...) is a program such as HEAPY Atlas.
  who(req) {
    const m = /^Bearer (eak_\S+)$/.exec(req.headers.authorization || '');
    if (m) { const k = this.store.apiKey(m[1]); return k ? { name: `key:${k.name}`, role: k.role === 'edit' ? 'editor' : 'viewer', key: true } : null; }
    let name = null;
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (this.o.trustProxy && req.headers['x-remote-user']) name = String(req.headers['x-remote-user']).trim();
    else if (this.o.devUser && local) name = this.o.devUser;
    if (!name) return null;
    const role = this.o.admins.includes(name) ? 'admin' : this.o.editors.includes(name) ? 'editor' : (this.o.admins.length || this.o.editors.length ? 'viewer' : 'admin');
    this.store.touchUser(name, role);
    return { name, role };
  }
  can(who, need) { const r = { viewer: 0, editor: 1, admin: 2 }; return who && r[who.role] >= r[need]; }

  async handle(req, res) {
    const url = new URL(req.url, 'http://cloud');
    const p = url.pathname;
    if (p === '/api/edge/health') return this.json(res, 200, { ok: true, version: VERSION, uptime_s: Math.round((Date.now() - this.startedAt) / 1000) });
    if (p.startsWith('/api/edge/v1/')) return this.boxApi(req, res, p);
    if (p === '/mcp' || p.startsWith('/oauth/') || p.startsWith('/.well-known/')) { if (await this.assist.handle(req, res, url) !== false) return; }
    if (p.startsWith('/api/edge/')) return this.api(req, res, url);
    return this.static(p, res);
  }

  // ---------------------------------------------------------------- boxes
  async boxApi(req, res, p) {
    if (req.method !== 'POST') return this.json(res, 405, { error: 'POST only' });
    const b = await this.body(req).catch(e => { this.json(res, e.status || 400, { error: e.message }); return null; });
    if (b === null) return;
    if (p === '/api/edge/v1/pair') {
      const r = this.store.pairBox(b.code, b.box || {});
      if (!r) { this.log('warn', `pairing refused (code ${String(b.code || '').slice(0, 12)})`); return this.json(res, 403, { error: 'bad code' }); }
      this.log('info', `box ${r.box_id} paired for ${r.site}`);
      return this.json(res, 200, r);
    }
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
    const box = m && this.store.boxByKey(m[1]);
    if (!box) return this.json(res, 401, { error: 'no key' });
    if (p === '/api/edge/v1/ingest') {
      if (!b.batch_id || !Array.isArray(b.samples)) return this.json(res, 400, { error: 'bad batch' });
      if (b.samples.length > 200000) return this.json(res, 413, { error: 'too large' });
      const r = this.store.ingest(box, b);
      return this.json(res, 200, { ok: true, batch_id: b.batch_id, stored: r.stored, duplicate: r.duplicate, unknown_points: r.unknown || 0 });
    }
    if (p === '/api/edge/v1/checkin') {
      this.store.checkin(box.id, { ...(b.box || {}), config_version: b.config_version }, b.health);
      for (const r of b.command_results || []) this.store.finishCommand(box.id, r);
      if (Array.isArray(b.log_tail)) this.store.setBoxLog(box.id, b.log_tail.slice(-300));
      if (Array.isArray(b.hosts)) this.store.setBoxHosts(box.id, b.hosts.slice(0, 2000));
      const cfg = this.store.boxConfig(box.id);
      const out = { config_version: cfg.version, commands: this.store.pendingCommands(box.id), checkin_every_s: this.o.checkinS };
      if (cfg.version > Number(b.config_version || 0)) out.config = cfg.body;
      else this.store.configDelivered(box.id, cfg.version);
      return this.json(res, 200, out);
    }
    return this.json(res, 404, { error: 'not found' });
  }

  // ---------------------------------------------------------------- people and programs
  async api(req, res, url) {
    const p = url.pathname.replace(/^\/api\/edge\//, '');
    const who = this.who(req);
    if (!who) return this.json(res, 401, { error: 'Sign in first.' });
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && req.headers['x-heapy-atlas'] !== '1') return this.json(res, 403, { error: 'missing header' });
    const S = this.store, q = url.searchParams;
    const b = req.method === 'POST' || req.method === 'PUT' ? await this.body(req, 5e6).catch(() => null) : {};
    if (b === null) return this.json(res, 400, { error: 'bad body' });
    const need = role => { if (!this.can(who, role)) { this.json(res, 403, { error: `This needs the ${role} role.` }); return false; } return true; };
    const seg = p.split('/').filter(Boolean);

    if (p === 'me') return this.json(res, 200, { name: who.name, role: who.role, version: VERSION, public_url: this.o.publicUrl || null, assist: this.o.assist });
    if (p === 'overview') return this.json(res, 200, { totals: S.totals(), sites: S.sites(), boxes: S.boxes() });
    if (p === 'sites') {
      if (req.method === 'POST') { if (!need('editor')) return; if (!b.name) return this.json(res, 400, { error: 'A site needs a name.' }); return this.json(res, 200, S.addSite(b, who.name)); }
      return this.json(res, 200, S.sites(q.get('all') === '1'));
    }
    if (seg[0] === 'sites' && seg[1]) {
      const site = S.site(Number(seg[1])); if (!site) return this.json(res, 404, { error: 'no such site' });
      if (!seg[2]) {
        if (req.method === 'POST') { if (!need('editor')) return; return this.json(res, 200, S.updateSite(site.id, b, who.name)); }
        return this.json(res, 200, { ...site, boxes: S.boxes(site.id), codes: S.codes(site.id) });
      }
      if (seg[2] === 'codes' && req.method === 'POST') { if (!need('editor')) return; return this.json(res, 200, S.makeCode(site.id, who.name, Number(b.hours) || 24)); }
      if (seg[2] === 'search') return this.json(res, 200, { points: S.searchPoints(q.get('q') || '', site.id, Number(q.get('limit')) || 200) });
    }
    if (seg[0] === 'boxes' && seg[1]) {
      const box = S.box(seg[1]); if (!box) return this.json(res, 404, { error: 'no such box' });
      if (!seg[2]) {
        if (req.method === 'POST') { if (!need('editor')) return; if (b.name) S.renameBox(box.id, b.name, who.name); if (b.retire) { if (!need('admin')) return; S.retireBox(box.id, who.name); } return this.json(res, 200, S.box(box.id)); }
        return this.json(res, 200, { ...box, config: S.boxConfig(box.id), commands: S.commands(box.id, 20), log: S.boxLog(box.id), network: S.boxHosts(box.id) });
      }
      if (seg[2] === 'devices') return this.json(res, 200, this.devicesWithCounts(box.id));
      if (seg[2] === 'points') {
        if (req.method === 'POST') { if (!need('editor')) return; const ch = Array.isArray(b.changes) ? b.changes.filter(c => c && c.key) : []; if (!ch.length) return this.json(res, 400, { error: 'no changes' }); return this.json(res, 200, S.queueConfig(box.id, { points: ch }, who.name)); }
        return this.json(res, 200, S.points(box.id, q.get('device') || undefined));
      }
      if (seg[2] === 'settings' && req.method === 'POST') { if (!need('editor')) return; const patch = {}; for (const k of ['scan', 'poll', 'upload', 'buffer', 'name']) if (b[k] !== undefined) patch[k] = b[k]; if (b.scan_now) patch.scan_now = true; return this.json(res, 200, S.queueConfig(box.id, patch, who.name)); }
      if (seg[2] === 'commands' && req.method === 'POST') {
        if (!need('editor')) return;
        if (!['scan', 'netscan', 'restart_driver', 'log', 'upload_now', 'status', 'update', 'reboot', 'system'].includes(b.cmd)) return this.json(res, 400, { error: 'unknown command' });
        return this.json(res, 200, { id: S.addCommand(box.id, b.cmd, b.args || {}, who.name), note: 'The box runs it at its next check-in (within about a minute).' });
      }
      if (seg[2] === 'commands') return this.json(res, 200, S.commands(box.id, Number(q.get('limit')) || 30));
      if (seg[2] === 'audit') return this.json(res, 200, S.auditLog(100, box.id));
    }
    if (seg[0] === 'points' && seg[1]) {
      const pt = S.point(Number(seg[1])); if (!pt) return this.json(res, 404, { error: 'no such point' });
      const to = Number(q.get('to')) || Date.now(), from = Number(q.get('from')) || to - 86400000;
      if (seg[2] === 'trend') {
        const max = Math.min(20000, Number(q.get('max')) || 2000);
        let rows = S.samples(pt.id, from, to); const total = rows.length; const step = Math.ceil(rows.length / max);
        if (step > 1) rows = rows.filter((_, i) => i % step === 0);
        return this.json(res, 200, { point: pt, from, to, total, thinned_every: step, samples: rows.map(r => [r.t, r.v]) });
      }
      if (seg[2] === 'trend.csv') {
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="${(pt.label || pt.name || 'point').replace(/[^\w.-]+/g, '_')}.csv"`, 'x-frame-options': 'SAMEORIGIN' });
        res.write('time,value\n');
        for (const r of S.samples(pt.id, from, to, 2000000)) res.write(`${new Date(r.t).toISOString()},${r.v ?? ''}\n`);
        return res.end();
      }
      return this.json(res, 200, pt);
    }
    if (p === 'search') return this.json(res, 200, { points: S.searchPoints(q.get('q') || '', q.get('site') ? Number(q.get('site')) : null, Number(q.get('limit')) || 200) });
    if (p === 'values' && req.method === 'POST') {
      const out = [];
      for (const k of (b.points || []).slice(0, 2000)) { const pt = S.pointByKey(k.box, k.key); out.push(pt ? { box: k.box, key: k.key, value: pt.last_v, time: pt.last_t, units: pt.units } : { box: k.box, key: k.key, error: 'not found' }); }
      return this.json(res, 200, { values: out });
    }
    if (p === 'audit') return this.json(res, 200, S.auditLog(Number(q.get('limit')) || 200));
    if (p === 'users') { if (!need('admin')) return; return this.json(res, 200, S.users()); }
    if (p === 'apikeys') {
      if (!need('admin')) return;
      if (req.method === 'POST') { if (b.drop) { S.dropApiKey(String(b.drop), who.name); return this.json(res, 200, { ok: true }); } if (!b.name) return this.json(res, 400, { error: 'A key needs a name.' }); return this.json(res, 200, { key: S.makeApiKey(b.name, b.role, who.name), note: 'Shown once. Copy it now.' }); }
      return this.json(res, 200, S.apiKeys());
    }
    if (p === 'assistants') {
      if (!need('admin')) return;
      if (req.method === 'POST' && b.disconnect) { return this.json(res, this.assist.disconnect(String(b.disconnect)) ? 200 : 404, { ok: true }); }
      return this.json(res, 200, this.assist.summary());
    }
    return this.json(res, 404, { error: 'not found' });
  }
  devicesWithCounts(boxId) {
    const counts = new Map(this.store.db.prepare('SELECT device_key d, count(*) n, sum(selected) s FROM points WHERE box_id=? AND missing=0 GROUP BY device_key').all(boxId).map(r => [r.d, r]));
    return this.store.devices(boxId).map(d => ({ ...d, points: counts.get(d.key)?.n || 0, trended: counts.get(d.key)?.s || 0 }));
  }
  static(p, res) {
    if (p === '/' || p === '') p = '/app.html';
    const f = path.normalize(path.join(STATIC, p));
    if (!f.startsWith(STATIC) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404, { 'x-frame-options': 'SAMEORIGIN' }); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'x-frame-options': 'SAMEORIGIN', 'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com" });
    fs.createReadStream(f).pipe(res);
  }
}

if (require.main === module) {
  const c = new Cloud();
  c.start().catch(e => { console.error(e.message); process.exit(1); });
  const bye = () => { c.log('info', 'stopping'); c.stop().finally(() => process.exit(0)); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
  process.on('uncaughtException', e => { try { c.log('error', `crash: ${e.stack || e}`); } catch { /* */ } process.exit(1); });
}

module.exports = { Cloud, VERSION, checkPw };
