'use strict';
// HEAPY Edge Cloud storage: one SQLite file for sites, boxes, devices, points,
// readings, pending box settings, commands, API keys, assistants and the audit log.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, role TEXT, first_seen INTEGER, last_seen INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sites (id INTEGER PRIMARY KEY, name TEXT NOT NULL, project TEXT, notes TEXT, created INTEGER, archived INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, site_id INTEGER NOT NULL, created INTEGER, expires INTEGER, used_by TEXT, made_by TEXT)`,
  `CREATE TABLE IF NOT EXISTS boxes (id TEXT PRIMARY KEY, site_id INTEGER NOT NULL, name TEXT, key_hash TEXT, hardware TEXT, version TEXT,
     drivers TEXT, paired_at INTEGER, last_checkin INTEGER, last_ingest INTEGER, health TEXT, config_version INTEGER DEFAULT 0,
     box_config_version INTEGER DEFAULT 0, log TEXT, retired INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS box_hosts (box_id TEXT PRIMARY KEY, at INTEGER, hosts TEXT)`,
  `CREATE TABLE IF NOT EXISTS devices (id INTEGER PRIMARY KEY, box_id TEXT NOT NULL, key TEXT NOT NULL, driver TEXT, route TEXT, name TEXT, label TEXT,
     vendor TEXT, model TEXT, meta TEXT, status TEXT, updated INTEGER, UNIQUE(box_id, key))`,
  `CREATE TABLE IF NOT EXISTS points (id INTEGER PRIMARY KEY, box_id TEXT NOT NULL, key TEXT NOT NULL, device_key TEXT, name TEXT, label TEXT,
     description TEXT, units TEXT, kind TEXT, states TEXT, selected INTEGER DEFAULT 1, interval_s INTEGER DEFAULT 900, missing INTEGER DEFAULT 0,
     notes TEXT, last_t INTEGER, last_v REAL, updated INTEGER, UNIQUE(box_id, key))`,
  `CREATE INDEX IF NOT EXISTS points_box ON points(box_id, device_key)`,
  `CREATE TABLE IF NOT EXISTS samples (p INTEGER NOT NULL, t INTEGER NOT NULL, v REAL, PRIMARY KEY(p, t)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS batches (batch_id TEXT PRIMARY KEY, box_id TEXT, seq INTEGER, stored INTEGER, received INTEGER)`,
  `CREATE TABLE IF NOT EXISTS box_config (box_id TEXT PRIMARY KEY, version INTEGER DEFAULT 0, body TEXT)`,
  `CREATE TABLE IF NOT EXISTS commands (id INTEGER PRIMARY KEY, box_id TEXT NOT NULL, cmd TEXT NOT NULL, args TEXT, made_by TEXT,
     created INTEGER, sent_at INTEGER, done_at INTEGER, ok INTEGER, result TEXT)`,
  `CREATE TABLE IF NOT EXISTS apikeys (hash TEXT PRIMARY KEY, name TEXT, role TEXT, prefix TEXT, made_by TEXT, created INTEGER, last_used INTEGER)`,
  `CREATE TABLE IF NOT EXISTS assist_clients (id TEXT PRIMARY KEY, name TEXT, redirect_uris TEXT, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS assist_tokens (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT, created INTEGER, expires INTEGER, last_used INTEGER)`,
  `CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, who TEXT, action TEXT, detail TEXT)`,
];

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const j = v => (v === undefined || v === null ? null : JSON.stringify(v));
const pj = (s, d = null) => { if (s === null || s === undefined) return d; try { return JSON.parse(s); } catch { return d; } };

class CloudStore {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
    for (const s of SCHEMA) this.db.exec(s);
    this.q = {};
    this.sampleTotal();   // read (or count once, on a store from before the running total) before any intake adds to it
  }
  prep(sql) { return this.q[sql] || (this.q[sql] = this.db.prepare(sql)); }
  tx(fn) { this.db.exec('BEGIN'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* */ } throw e; } }
  close() { this.db.close(); }
  getMeta(k, d = null) { const r = this.prep('SELECT v FROM meta WHERE k=?').get(k); return r ? JSON.parse(r.v) : d; }
  setMeta(k, v) { this.prep('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v)); }

  // ---- users ----
  touchUser(name, role) {
    const now = Date.now();
    this.prep('INSERT INTO users(name,role,first_seen,last_seen) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET role=excluded.role,last_seen=excluded.last_seen').run(name, role, now, now);
  }
  users() { return this.prep('SELECT * FROM users ORDER BY name').all(); }

  // ---- sites ----
  addSite(s, who) {
    const r = this.prep('INSERT INTO sites(name,project,notes,created) VALUES(?,?,?,?)').run(String(s.name).trim(), s.project ? String(s.project).trim() : null, s.notes || null, Date.now());
    this.audit(who, 'site added', { site: Number(r.lastInsertRowid), name: s.name });
    return this.site(Number(r.lastInsertRowid));
  }
  updateSite(id, s, who) {
    const cur = this.site(id); if (!cur) return null;
    this.prep('UPDATE sites SET name=?,project=?,notes=?,archived=? WHERE id=?').run(s.name !== undefined ? String(s.name).trim() : cur.name, s.project !== undefined ? (s.project ? String(s.project).trim() : null) : cur.project, s.notes !== undefined ? s.notes : cur.notes, s.archived !== undefined ? (s.archived ? 1 : 0) : cur.archived, id);
    this.audit(who, 'site changed', { site: id, fields: Object.keys(s) });
    return this.site(id);
  }
  site(id) { return this.prep('SELECT * FROM sites WHERE id=?').get(id) || null; }
  sites(all = false) {
    const rows = this.prep(all ? 'SELECT * FROM sites ORDER BY name' : 'SELECT * FROM sites WHERE archived=0 ORDER BY name').all();
    const bx = this.prep('SELECT site_id, count(*) n, sum(CASE WHEN last_checkin > ? THEN 1 ELSE 0 END) online FROM boxes WHERE retired=0 GROUP BY site_id').all(Date.now() - 15 * 60000);
    const m = new Map(bx.map(r => [r.site_id, r]));
    return rows.map(s => ({ ...s, boxes: m.get(s.id)?.n || 0, boxes_online: m.get(s.id)?.online || 0 }));
  }

  // ---- pairing codes ----
  makeCode(siteId, who, hours = 24) {
    const code = crypto.randomBytes(2).toString('hex').toUpperCase() + '-' + String(crypto.randomInt(0, 10000)).padStart(4, '0');
    this.prep('INSERT INTO codes(code,site_id,created,expires,made_by) VALUES(?,?,?,?,?)').run(code, siteId, Date.now(), Date.now() + hours * 3600000, who);
    this.audit(who, 'pairing code made', { site: siteId });
    return { code, expires: Date.now() + hours * 3600000 };
  }
  codes(siteId) { return this.prep('SELECT code,site_id,created,expires,used_by FROM codes WHERE site_id=? AND used_by IS NULL AND expires>? ORDER BY created DESC').all(siteId, Date.now()); }
  takeCode(code) {
    const r = this.prep('SELECT * FROM codes WHERE code=?').get(String(code).trim().toUpperCase());
    if (!r || r.used_by || r.expires < Date.now()) return null;
    return r;
  }

  // ---- boxes ----
  pairBox(code, info) {
    const c = this.takeCode(code); if (!c) return null;
    const site = this.site(c.site_id); if (!site) return null;
    const n = this.prep('SELECT count(*) n FROM boxes').get().n + 1;
    const id = `box-${String(n).padStart(4, '0')}`;
    const key = 'ebk_' + crypto.randomBytes(32).toString('base64url');
    this.prep(`INSERT INTO boxes(id,site_id,name,key_hash,hardware,version,drivers,paired_at,config_version) VALUES(?,?,?,?,?,?,?,?,0)`)
      .run(id, site.id, info.name || id, sha256(key), info.hardware || null, info.version || null, j(info.drivers || []), Date.now());
    this.prep('UPDATE codes SET used_by=? WHERE code=?').run(id, c.code);
    this.audit('box ' + id, 'box paired', { site: site.id, name: info.name, version: info.version });
    return { box_id: id, key, site: site.name };
  }
  boxByKey(key) { const r = this.prep('SELECT * FROM boxes WHERE key_hash=? AND retired=0').get(sha256(String(key))); return r && this.decodeBox(r); }
  box(id) { const r = this.prep('SELECT * FROM boxes WHERE id=?').get(id); return r && this.decodeBox(r); }
  decodeBox(r) {
    const online = r.last_checkin && Date.now() - r.last_checkin < 15 * 60000;
    const { key_hash, log, ...rest } = r;
    return { ...rest, drivers: pj(r.drivers, []), health: pj(r.health, null), online: !!online };
  }
  boxes(siteId) {
    const rows = siteId ? this.prep('SELECT * FROM boxes WHERE site_id=? AND retired=0 ORDER BY name').all(siteId) : this.prep('SELECT * FROM boxes WHERE retired=0 ORDER BY site_id,name').all();
    const counts = new Map(this.prep('SELECT box_id, count(*) n, sum(selected) s FROM points WHERE missing=0 GROUP BY box_id').all().map(r => [r.box_id, r]));
    const dcounts = new Map(this.prep("SELECT box_id, count(*) n, sum(CASE WHEN status='offline' THEN 1 ELSE 0 END) off FROM devices GROUP BY box_id").all().map(r => [r.box_id, r]));
    return rows.map(r => ({ ...this.decodeBox(r), points: counts.get(r.id)?.n || 0, trended: counts.get(r.id)?.s || 0, devices: dcounts.get(r.id)?.n || 0, devices_offline: dcounts.get(r.id)?.off || 0 }));
  }
  checkin(boxId, info, health) {
    this.prep('UPDATE boxes SET name=coalesce(?,name),hardware=coalesce(?,hardware),version=coalesce(?,version),drivers=coalesce(?,drivers),health=?,last_checkin=?,box_config_version=? WHERE id=?')
      .run(info?.name || null, info?.hardware || null, info?.version || null, info?.drivers ? j(info.drivers) : null, j(health || null), Date.now(), Number(info?.config_version || 0), boxId);
  }
  setBoxLog(boxId, lines) { this.prep('UPDATE boxes SET log=? WHERE id=?').run(j(lines), boxId); }
  setBoxHosts(boxId, hosts) { this.prep('INSERT INTO box_hosts(box_id,at,hosts) VALUES(?,?,?) ON CONFLICT(box_id) DO UPDATE SET at=excluded.at, hosts=excluded.hosts').run(boxId, Date.now(), j(hosts)); }
  boxHosts(boxId) { const r = this.prep('SELECT at,hosts FROM box_hosts WHERE box_id=?').get(boxId); return r ? { at: r.at, hosts: pj(r.hosts, []) } : { at: null, hosts: [] }; }
  boxLog(boxId) { const r = this.prep('SELECT log FROM boxes WHERE id=?').get(boxId); return pj(r && r.log, []); }
  renameBox(id, name, who) { this.prep('UPDATE boxes SET name=? WHERE id=?').run(String(name).trim(), id); this.audit(who, 'box renamed', { box: id, name }); }
  retireBox(id, who) { this.prep('UPDATE boxes SET retired=1,key_hash=NULL WHERE id=?').run(id); this.audit(who, 'box retired', { box: id }); }

  // ---- intake ----
  ingest(box, batch) {
    const dup = this.prep('SELECT stored FROM batches WHERE batch_id=?').get(batch.batch_id);
    if (dup) return { stored: dup.stored, duplicate: true };
    const now = Date.now();
    return this.tx(() => {
      for (const d of batch.devices || []) {
        this.prep(`INSERT INTO devices(box_id,key,driver,route,name,label,vendor,model,meta,status,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(box_id,key) DO UPDATE SET driver=excluded.driver,route=excluded.route,name=excluded.name,label=coalesce(excluded.label,devices.label),vendor=excluded.vendor,model=excluded.model,meta=excluded.meta,status=excluded.status,updated=excluded.updated`)
          .run(box.id, d.key, d.key.split(':')[0], d.route || null, d.name || null, d.label || null, d.vendor || null, d.model || null, j(d.meta || {}), d.status || null, now);
      }
      for (const p of batch.points || []) {
        this.prep(`INSERT INTO points(box_id,key,device_key,name,label,description,units,kind,states,selected,interval_s,missing,notes,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(box_id,key) DO UPDATE SET device_key=excluded.device_key,name=excluded.name,label=coalesce(excluded.label,points.label),description=excluded.description,units=excluded.units,kind=excluded.kind,states=excluded.states,selected=excluded.selected,interval_s=excluded.interval_s,missing=excluded.missing,notes=coalesce(excluded.notes,points.notes),updated=excluded.updated`)
          .run(box.id, p.key, p.device || null, p.name || null, p.label || null, p.description || '', p.units || null, p.kind || null, j(p.states || null), p.selected ? 1 : 0, p.interval_s || 900, p.missing ? 1 : 0, p.notes || null, now);
      }
      this._ids = this._ids || new Map();
      if ((batch.points || []).length || !this._ids.has(box.id)) this._ids.set(box.id, new Map(this.prep('SELECT id,key FROM points WHERE box_id=?').all(box.id).map(r => [r.key, r.id])));
      const ids = this._ids.get(box.id);
      const ins = this.prep('INSERT OR IGNORE INTO samples(p,t,v) VALUES(?,?,?)');
      const last = new Map();
      let stored = 0, unknown = 0;
      // rows really added: an ignored repeat leaves the statement's own change count at its last value, so ask the connection
      const tc = this.prep('SELECT total_changes() n');
      const before = tc.get().n;
      for (const s of batch.samples || []) {
        const id = ids.get(s[0]);
        if (!id) { unknown++; continue; }
        ins.run(id, s[1], s[2]);
        const l = last.get(id); if (!l || s[1] > l.t) last.set(id, { t: s[1], v: s[2] });
      }
      stored = Number(tc.get().n) - Number(before);
      const upd = this.prep('UPDATE points SET last_t=?,last_v=? WHERE id=? AND (last_t IS NULL OR last_t<?)');
      for (const [id, l] of last) upd.run(l.t, l.v, id, l.t);
      this.prep('INSERT INTO batches(batch_id,box_id,seq,stored,received) VALUES(?,?,?,?,?)').run(batch.batch_id, box.id, batch.seq || 0, stored, now);
      this.prep('UPDATE boxes SET last_ingest=? WHERE id=?').run(now, box.id);
      this.addSampleTotal(stored);
      return { stored, unknown, duplicate: false };
    });
  }

  // ---- reading back ----
  devices(boxId) { return this.prep('SELECT * FROM devices WHERE box_id=? ORDER BY name').all(boxId).map(d => ({ ...d, meta: pj(d.meta, {}) })); }
  points(boxId, deviceKey) {
    const rows = deviceKey ? this.prep('SELECT * FROM points WHERE box_id=? AND device_key=? ORDER BY name').all(boxId, deviceKey) : this.prep('SELECT * FROM points WHERE box_id=? ORDER BY device_key,name').all(boxId);
    return rows.map(p => ({ ...p, states: pj(p.states, null) }));
  }
  point(id) { const r = this.prep('SELECT * FROM points WHERE id=?').get(id); return r && { ...r, states: pj(r.states, null) }; }
  pointByKey(boxId, key) { const r = this.prep('SELECT * FROM points WHERE box_id=? AND key=?').get(boxId, key); return r && { ...r, states: pj(r.states, null) }; }
  samples(pointId, from, to, limit = 200000) { return this.prep('SELECT t,v FROM samples WHERE p=? AND t>=? AND t<=? ORDER BY t LIMIT ?').all(pointId, from, to, limit); }
  sampleCount(pointId, from, to) { return this.prep('SELECT count(*) n FROM samples WHERE p=? AND t>=? AND t<=?').get(pointId, from, to).n; }
  searchPoints(text, siteId, limit = 200) {
    const like = `%${String(text).toLowerCase()}%`;
    const sql = `SELECT p.*, b.site_id FROM points p JOIN boxes b ON b.id=p.box_id WHERE p.missing=0 ${siteId ? 'AND b.site_id=? ' : ''}AND (lower(p.name) LIKE ? OR lower(p.label) LIKE ? OR lower(p.description) LIKE ? OR lower(p.key) LIKE ?) ORDER BY p.name LIMIT ?`;
    const args = siteId ? [siteId, like, like, like, like, limit] : [like, like, like, like, limit];
    return this.prep(sql).all(...args).map(p => ({ ...p, states: pj(p.states, null) }));
  }
  // Readings stored, kept as a running total: counting billions of rows for the fleet page is not an option.
  sampleTotal() {
    if (this._samples === undefined) { const m = this.getMeta('samples_total', null); this._samples = m === null ? this.prep('SELECT count(*) n FROM samples').get().n : m; }
    return this._samples;
  }
  addSampleTotal(n) { if (!n) return; this._samples = this.sampleTotal() + n; this.setMeta('samples_total', this._samples); }
  totals() {
    return { sites: this.prep('SELECT count(*) n FROM sites WHERE archived=0').get().n, boxes: this.prep('SELECT count(*) n FROM boxes WHERE retired=0').get().n,
      online: this.prep('SELECT count(*) n FROM boxes WHERE retired=0 AND last_checkin>?').get(Date.now() - 15 * 60000).n,
      points: this.prep('SELECT count(*) n FROM points WHERE missing=0').get().n, trended: this.prep('SELECT count(*) n FROM points WHERE missing=0 AND selected=1').get().n,
      samples: this.sampleTotal() };
  }

  // ---- settings pushed to a box (applied at its next check-in) ----
  boxConfig(boxId) { const r = this.prep('SELECT * FROM box_config WHERE box_id=?').get(boxId); return r ? { version: r.version, body: pj(r.body, {}) } : { version: 0, body: {} }; }
  queueConfig(boxId, patch, who) {
    const cur = this.boxConfig(boxId);
    const body = { ...cur.body };
    if (Array.isArray(patch.points) && patch.points.length) {
      const m = new Map((body.points || []).map(p => [p.key, p]));
      for (const c of patch.points) {
        const old = m.get(c.key) || { key: c.key };
        m.set(c.key, { ...old, ...c });
        // the cloud's own copy follows at once; the box confirms by sending the point back
        const sets = []; const args = [];
        for (const k of ['selected', 'interval_s', 'label', 'notes']) if (c[k] !== undefined) { sets.push(`${k}=?`); args.push(k === 'selected' ? (c[k] ? 1 : 0) : c[k]); }
        if (sets.length) this.prep(`UPDATE points SET ${sets.join(',')} WHERE box_id=? AND key=?`).run(...args, boxId, c.key);
      }
      body.points = [...m.values()];
    }
    for (const k of ['scan', 'poll', 'upload', 'buffer', 'name']) if (patch[k] !== undefined) body[k] = { ...(body[k] || {}), ...patch[k] };
    if (patch.name !== undefined) body.name = patch.name;
    if (patch.scan_now) body.scan_now = true;
    const version = cur.version + 1;
    this.prep('INSERT INTO box_config(box_id,version,body) VALUES(?,?,?) ON CONFLICT(box_id) DO UPDATE SET version=excluded.version,body=excluded.body').run(boxId, version, j(body));
    this.prep('UPDATE boxes SET config_version=? WHERE id=?').run(version, boxId);
    this.audit(who, 'box settings queued', { box: boxId, version, points: (patch.points || []).length, keys: Object.keys(patch).filter(k => k !== 'points') });
    return { version, body };
  }
  configDelivered(boxId, version) { // the box applied it: one-shot parts are dropped
    const c = this.boxConfig(boxId);
    if (c.version === version && c.body.scan_now) { delete c.body.scan_now; this.prep('UPDATE box_config SET body=? WHERE box_id=?').run(j(c.body), boxId); }
  }

  // ---- commands (run by the box at its next check-in) ----
  addCommand(boxId, cmd, args, who) {
    const r = this.prep('INSERT INTO commands(box_id,cmd,args,made_by,created) VALUES(?,?,?,?,?)').run(boxId, cmd, j(args || {}), who, Date.now());
    this.audit(who, 'command sent', { box: boxId, cmd, args });
    return Number(r.lastInsertRowid);
  }
  pendingCommands(boxId) {
    const rows = this.prep('SELECT * FROM commands WHERE box_id=? AND done_at IS NULL ORDER BY id LIMIT 20').all(boxId);
    const now = Date.now();
    for (const r of rows) this.prep('UPDATE commands SET sent_at=? WHERE id=?').run(now, r.id);
    return rows.map(r => ({ id: r.id, cmd: r.cmd, args: pj(r.args, {}) }));
  }
  finishCommand(boxId, res) {
    this.prep('UPDATE commands SET done_at=?,ok=?,result=? WHERE id=? AND box_id=?').run(Date.now(), res.ok ? 1 : 0, j(res.result ?? res.error ?? null), Number(res.id), boxId);
  }
  commands(boxId, limit = 30) { return this.prep('SELECT * FROM commands WHERE box_id=? ORDER BY id DESC LIMIT ?').all(boxId, limit).map(r => ({ ...r, args: pj(r.args, {}), result: pj(r.result, null) })); }

  // ---- API keys (HEAPY Atlas and other programs) ----
  makeApiKey(name, role, who) {
    const key = 'eak_' + crypto.randomBytes(32).toString('base64url');
    this.prep('INSERT INTO apikeys(hash,name,role,prefix,made_by,created) VALUES(?,?,?,?,?,?)').run(sha256(key), String(name).trim(), role === 'edit' ? 'edit' : 'read', key.slice(0, 10), who, Date.now());
    this.audit(who, 'API key made', { name, role });
    return key;
  }
  apiKey(key) { const r = this.prep('SELECT * FROM apikeys WHERE hash=?').get(sha256(String(key))); if (r) this.prep('UPDATE apikeys SET last_used=? WHERE hash=?').run(Date.now(), r.hash); return r; }
  apiKeys() { return this.prep('SELECT name,role,prefix,made_by,created,last_used,hash FROM apikeys ORDER BY created').all(); }
  dropApiKey(hash, who) { const r = this.prep('SELECT name FROM apikeys WHERE hash=?').get(hash); this.prep('DELETE FROM apikeys WHERE hash=?').run(hash); if (r) this.audit(who, 'API key removed', { name: r.name }); }

  // ---- AI assistants (same shape as the box) ----
  addAssistClient(c) { this.prep('INSERT INTO assist_clients(id,name,redirect_uris,created) VALUES(?,?,?,?)').run(c.id, c.name, JSON.stringify(c.redirect_uris), Date.now()); }
  assistClient(id) { const r = this.prep('SELECT * FROM assist_clients WHERE id=?').get(id); return r && { ...r, redirect_uris: JSON.parse(r.redirect_uris) }; }
  assistClients() {
    return this.prep(`SELECT c.*, (SELECT max(last_used) FROM assist_tokens t WHERE t.client_id=c.id) last_used,
      (SELECT count(*) FROM assist_tokens t WHERE t.client_id=c.id AND t.expires>?) tokens FROM assist_clients c ORDER BY created`).all(Date.now())
      .map(r => ({ ...r, redirect_uris: JSON.parse(r.redirect_uris) }));
  }
  addAssistToken(t) { this.prep('INSERT INTO assist_tokens(hash,client_id,kind,scope,created,expires) VALUES(?,?,?,?,?,?)').run(t.hash, t.client_id, t.kind, t.scope, Date.now(), t.expires); }
  assistToken(hash) { return this.prep('SELECT * FROM assist_tokens WHERE hash=?').get(hash); }
  touchAssistToken(hash) { this.prep('UPDATE assist_tokens SET last_used=? WHERE hash=?').run(Date.now(), hash); }
  deleteAssistToken(hash) { this.prep('DELETE FROM assist_tokens WHERE hash=?').run(hash); }
  revokeAssistClient(id) { this.prep('DELETE FROM assist_tokens WHERE client_id=?').run(id); this.prep('DELETE FROM assist_clients WHERE id=?').run(id); }
  pruneAssistTokens() { this.prep('DELETE FROM assist_tokens WHERE expires<?').run(Date.now() - 86400000); }

  // ---- audit ----
  audit(who, action, detail) {
    this.prep('INSERT INTO audit(t,who,action,detail) VALUES(?,?,?,?)').run(Date.now(), who, action, j(detail || null));
    this.prep('DELETE FROM audit WHERE id < (SELECT coalesce(max(id),0) FROM audit) - 20000').run();
  }
  auditLog(limit = 100, box = null) {
    const rows = box ? this.prep("SELECT * FROM audit WHERE detail LIKE ? ORDER BY id DESC LIMIT ?").all(`%"box":"${box}"%`, limit) : this.prep('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map(r => ({ ...r, detail: pj(r.detail, null) }));
  }
  // readings older than keep_days go; metadata stays
  prune(keepDays) { const n = Number(this.prep('DELETE FROM samples WHERE t<?').run(Date.now() - keepDays * 86400000).changes); this.addSampleTotal(-n); return n; }
  sizeMb() { let s = 0; for (const f of [this.file, this.file + '-wal']) { try { s += fs.statSync(f).size; } catch { /* */ } } return s / 1048576; }
}

module.exports = { CloudStore, sha256 };
