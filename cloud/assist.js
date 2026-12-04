'use strict';
// AI assistants on HEAPY Edge Cloud: the same sign-in and MCP server as a box
// (core/mcpbase.js), with tools that span every site and box. Read tools for all;
// in edit mode an assistant can propose changes to what a box trends, which are
// shown first, applied only after confirmation, queued for the box, and audited.
const crypto = require('node:crypto');
const { McpService, b64url } = require('../core/mcpbase');

const PROPOSAL_TTL = 15 * 60000;

class CloudAssist extends McpService {
  constructor(cloud) {
    super();
    this.cloud = cloud;
    this.proposals = new Map();
    this.serverName = 'HEAPY Edge Cloud';
    this.styles = ['/brand.css', '/app.css'];
    this.logo = '/logo.png';
    this.homePath = '/#/admin';
  }
  get store() { return this.cloud.store; }
  get version() { return require('../package.json').version; }
  mode() { const m = this.cloud.o.assist; return ['off', 'read', 'edit'].includes(m) ? m : 'edit'; }
  productName() { return 'HEAPY Edge Cloud'; }
  publicUrl() { return this.cloud.o.publicUrl || null; }
  settingsHint() { return 'Admin → AI assistants'; }
  checkPassword(pw) { const { checkPw } = require('../core/web'); return this.cloud.assistHash ? checkPw(pw, this.cloud.assistHash) : 'unset'; }
  consentText(readOnly) {
    return readOnly ? 'read every site: boxes, devices, points, live values, trends and health.'
      : 'read every site (boxes, devices, points, live values, trends, health) and propose changes to what a box trends (trend on/off, intervals, labels, notes, a scan). Each change is shown first and applied only after it is confirmed; nothing is ever written to a BAS device.';
  }
  onAllowed(client, scope) { this.store.audit('assistant sign-in', 'assistant allowed', { assistant: client.name, scope }); }
  logInfo(msg) { this.cloud.log('info', msg); }
  canEdit(who) { return this.mode() === 'edit' && who.scope.includes('edit'); }
  instructions(who) {
    return 'This is HEAPY Edge Cloud: every HEAPY Edge site box (an on-site collector that reads a building automation system read-only) reports here. ' +
      'Start with list_sites, then list_boxes for a site; points belong to a box and are addressed by box id plus point key (bacnet://1201/analog-input:5). Times are Unix milliseconds unless stated. ' +
      (this.canEdit(who) ? 'You may propose changes to what a box trends with propose_changes; show the proposal to the person and call apply_changes only after they confirm. The box applies them at its next check-in (about a minute). ' : 'This connection is read-only. ') +
      'Nothing here can write to BAS equipment.';
  }

  tools(who) {
    const S = this.store;
    const limit = (n, d = 200, max = 2000) => Math.min(max, Math.max(1, Number(n) || d));
    const pt = p => ({ box: p.box_id, key: p.key, device: p.device_key, name: p.label || p.name, bas_name: p.name, label: p.label || null, description: p.description || '', units: p.units || null, states: p.states || null, kind: p.kind,
      trended: !!p.selected, interval_s: p.interval_s, notes: p.notes || null, last_value: p.last_v ?? null, last_time: p.last_t ?? null, missing: !!p.missing });
    const boxOf = id => { const b = S.box(String(id)); if (!b) throw new Error(`no box ${id}`); return b; };
    const read = [
      { name: 'list_sites', title: 'List sites', description: 'Every site (building) with how many boxes it has and how many are online.',
        inputSchema: { type: 'object', properties: {} }, run: () => ({ totals: S.totals(), sites: S.sites() }) },
      { name: 'list_boxes', title: 'List boxes', description: 'Site boxes of one site (site id) or all: online/offline, version, health (backlog, late points, disk), device and point counts.',
        inputSchema: { type: 'object', properties: { site: { type: 'integer' } } },
        run: a => ({ boxes: S.boxes(a.site ? Number(a.site) : undefined).map(b => ({ id: b.id, site: b.site_id, name: b.name, online: b.online, last_checkin: b.last_checkin, version: b.version, hardware: b.hardware, drivers: b.drivers, health: b.health, devices: b.devices, devices_offline: b.devices_offline, points: b.points, trended: b.trended })) }) },
      { name: 'list_devices', title: 'List devices', description: 'BAS devices a box has found, with status and point counts.',
        inputSchema: { type: 'object', properties: { box: { type: 'string' }, search: { type: 'string' }, status: { type: 'string' } }, required: ['box'] },
        run: a => { const q = String(a.search || '').toLowerCase(); return { devices: this.cloud.devicesWithCounts(boxOf(a.box).id).filter(d => (!a.status || d.status === a.status) && (!q || `${d.name} ${d.label || ''} ${d.key} ${d.vendor || ''} ${d.model || ''} ${d.route || ''}`.toLowerCase().includes(q))).slice(0, 2000) }; } },
      { name: 'list_points', title: 'List points', description: 'Points of a box, optionally one device (device key) or a text filter, with their latest value. Pages with offset/limit.',
        inputSchema: { type: 'object', properties: { box: { type: 'string' }, device: { type: 'string' }, search: { type: 'string' }, trended_only: { type: 'boolean' }, limit: { type: 'integer', default: 200 }, offset: { type: 'integer', default: 0 } }, required: ['box'] },
        run: a => { const q = String(a.search || '').toLowerCase(); const all = S.points(boxOf(a.box).id, a.device || undefined).filter(p => !p.missing && (!a.trended_only || p.selected) && (!q || `${p.name} ${p.label || ''} ${p.description || ''} ${p.key}`.toLowerCase().includes(q))); const off = Math.max(0, Number(a.offset) || 0); return { total: all.length, offset: off, points: all.slice(off, off + limit(a.limit)).map(pt) }; } },
      { name: 'search', title: 'Search points', description: 'Find points across every site (or one site id) whose name, label, description or key contains the text.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' }, site: { type: 'integer' }, limit: { type: 'integer', default: 50 } }, required: ['text'] },
        run: a => ({ points: S.searchPoints(String(a.text || ''), a.site ? Number(a.site) : null, limit(a.limit, 50, 500)).map(pt) }) },
      { name: 'get_values', title: 'Current values', description: 'Latest reading of points given as {box, key} pairs, with the age of each reading in seconds.',
        inputSchema: { type: 'object', properties: { points: { type: 'array', items: { type: 'object', properties: { box: { type: 'string' }, key: { type: 'string' } } } } }, required: ['points'] },
        run: a => { const now = Date.now(); return { values: (a.points || []).slice(0, 2000).map(k => { const p = S.pointByKey(String(k.box), String(k.key)); return p ? { box: p.box_id, key: p.key, name: p.label || p.name, value: p.last_v ?? null, units: p.units || null, states: p.states || null, time: p.last_t ?? null, age_s: p.last_t ? Math.round((now - p.last_t) / 1000) : null } : { box: k.box, key: k.key, error: 'not found' }; }) }; } },
      { name: 'get_trend', title: 'Trend data', description: 'Readings of one point (box + key) between two times (ISO or Unix ms; default the last 24 hours), thinned to max_points.',
        inputSchema: { type: 'object', properties: { box: { type: 'string' }, point: { type: 'string' }, from: { type: ['string', 'number'] }, to: { type: ['string', 'number'] }, max_points: { type: 'integer', default: 500 } }, required: ['box', 'point'] },
        run: a => {
          const p = S.pointByKey(String(a.box), String(a.point)); if (!p) throw new Error(`no point ${a.point} on ${a.box}`);
          const t = x => x === undefined || x === null || x === '' ? null : (typeof x === 'number' ? x : (isNaN(Number(x)) ? Date.parse(x) : Number(x)));
          const to = t(a.to) ?? Date.now(), from = t(a.from) ?? to - 86400000;
          if (isNaN(from) || isNaN(to) || from > to) throw new Error('bad time range');
          const max = limit(a.max_points, 500, 5000);
          let rows = S.samples(p.id, from, to); const total = rows.length; const step = Math.ceil(rows.length / max);
          if (step > 1) rows = rows.filter((_, i) => i % step === 0);
          return { box: p.box_id, point: p.key, name: p.label || p.name, units: p.units || null, states: p.states || null, from, to, readings_in_range: total, returned: rows.length, thinned_every: step, samples: rows.map(r => [r.t, r.v]) };
        } },
      { name: 'box_log', title: 'Box log', description: 'The last log lines a box sent to the cloud, and its recent commands.',
        inputSchema: { type: 'object', properties: { box: { type: 'string' } }, required: ['box'] },
        run: a => ({ log: S.boxLog(boxOf(a.box).id), commands: S.commands(a.box, 10) }) },
      { name: 'audit_log', title: 'Audit log', description: 'Changes made in the cloud and on boxes, and who made them, newest first.',
        inputSchema: { type: 'object', properties: { limit: { type: 'integer', default: 50 }, box: { type: 'string' } } }, run: a => ({ entries: S.auditLog(limit(a.limit, 50, 1000), a.box || null) }) },
    ];
    if (!this.canEdit(who)) return read;
    const edit = [
      { name: 'propose_changes', title: 'Propose changes', description: 'Propose changes to what a box trends. Each change names the box and a point key and sets any of: trended (true/false), interval_s (10 to 86400), label, notes. Or pass box and scan: true to propose a device scan on that box. Nothing is applied: the cloud checks every change and returns a proposal with before/after for the person to confirm; apply_changes then queues it for the box. An invalid batch is rejected whole.',
        inputSchema: { type: 'object', properties: { changes: { type: 'array', items: { type: 'object', properties: { box: { type: 'string' }, point: { type: 'string' }, trended: { type: 'boolean' }, interval_s: { type: 'integer' }, label: { type: ['string', 'null'] }, notes: { type: ['string', 'null'] } } } }, box: { type: 'string' }, scan: { type: 'boolean' }, reason: { type: 'string' } } },
        run: (a, w) => this.propose(a, w) },
      { name: 'apply_changes', title: 'Apply a confirmed proposal', description: 'Apply a proposal after the person confirmed it (confirm: true). It is queued for the box and applied at its next check-in; all or nothing.',
        inputSchema: { type: 'object', properties: { proposal_id: { type: 'string' }, confirm: { type: 'boolean' } }, required: ['proposal_id', 'confirm'] },
        run: (a, w) => this.apply(a, w) },
    ];
    return read.concat(edit);
  }
  propose(a, who) {
    const S = this.store;
    const changes = Array.isArray(a.changes) ? a.changes : [];
    if (!changes.length && !a.scan) throw new Error('nothing to propose: give changes or box + scan: true');
    if (changes.length > 500) throw new Error('at most 500 changes in one proposal');
    const rows = [], errors = [], seen = new Set();
    changes.forEach((c, i) => {
      const at = `change ${i + 1}`;
      if (!c || typeof c !== 'object') return errors.push(`${at}: not an object`);
      if (!c.box || !c.point) return errors.push(`${at}: give box and point`);
      const k = `${c.box} ${c.point}`; if (seen.has(k)) return errors.push(`${at}: ${k} appears twice`); seen.add(k);
      const box = S.box(String(c.box)); if (!box) return errors.push(`${at}: no box ${c.box}`);
      const p = S.pointByKey(box.id, String(c.point)); if (!p) return errors.push(`${at}: no point ${c.point} on ${c.box}`);
      if (p.missing) return errors.push(`${at}: ${c.point} is no longer on its device`);
      const extra = Object.keys(c).filter(x => !['box', 'point', 'trended', 'interval_s', 'label', 'notes'].includes(x));
      if (extra.length) return errors.push(`${at}: cannot set ${extra.join(', ')}`);
      const before = {}, after = {};
      if (c.trended !== undefined) { if (typeof c.trended !== 'boolean') return errors.push(`${at}: trended must be true or false`); before.trended = !!p.selected; after.trended = c.trended; }
      if (c.interval_s !== undefined) { const n = Number(c.interval_s); if (!Number.isInteger(n) || n < 10 || n > 86400) return errors.push(`${at}: interval_s must be 10 to 86400`); before.interval_s = p.interval_s; after.interval_s = n; }
      if (c.label !== undefined) { if (c.label !== null && typeof c.label !== 'string') return errors.push(`${at}: label must be text`); before.label = p.label || null; after.label = c.label ? c.label.trim().slice(0, 120) : null; }
      if (c.notes !== undefined) { if (c.notes !== null && typeof c.notes !== 'string') return errors.push(`${at}: notes must be text`); before.notes = p.notes || null; after.notes = c.notes ? c.notes.trim().slice(0, 1000) : null; }
      if (!Object.keys(after).length) return errors.push(`${at}: nothing to change`);
      rows.push({ box: box.id, point: p.key, name: p.label || p.name, before, after });
    });
    let scanBox = null;
    if (a.scan) { scanBox = a.box && S.box(String(a.box)); if (!scanBox) errors.push('scan: give the box id'); }
    if (errors.length) return { accepted: false, errors, note: 'Nothing was changed. Fix the errors and propose again.' };
    const id = 'prop-' + b64url(crypto.randomBytes(9));
    const prop = { id, who: who.client.name, rows, scan: scanBox ? scanBox.id : null, reason: String(a.reason || '').slice(0, 300), exp: Date.now() + PROPOSAL_TTL };
    this.proposals.set(id, prop);
    for (const [k, v] of this.proposals) if (v.exp < Date.now()) this.proposals.delete(k);
    const summary = rows.map(r => `${r.box} ${r.point}: ${Object.keys(r.after).map(k => `${k} ${JSON.stringify(r.before[k])} → ${JSON.stringify(r.after[k])}`).join(', ')}`).concat(prop.scan ? [`scan ${prop.scan}`] : []);
    return { accepted: true, proposal_id: id, expires: prop.exp, changes: rows, scan: prop.scan, summary, next: 'Show this to the person. If they confirm, call apply_changes with this proposal_id and confirm: true.' };
  }
  apply(a, who) {
    if (a.confirm !== true) throw new Error('apply_changes needs confirm: true after the person has confirmed');
    const prop = this.proposals.get(String(a.proposal_id));
    if (!prop || prop.exp < Date.now()) { if (prop) this.proposals.delete(prop.id); throw new Error('unknown or expired proposal; propose again'); }
    const S = this.store, by = `assistant: ${who.client.name}`;
    const byBox = new Map();
    for (const r of prop.rows) { if (!byBox.has(r.box)) byBox.set(r.box, []); byBox.get(r.box).push({ key: r.point, selected: r.after.trended, interval_s: r.after.interval_s, label: r.after.label, notes: r.after.notes }); }
    const queued = [];
    S.tx(() => {
      for (const [box, pts] of byBox) queued.push({ box, version: S.queueConfig(box, { points: pts.map(p => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined))) }, by).version });
      if (prop.scan) queued.push({ box: prop.scan, command: S.addCommand(prop.scan, 'scan', {}, by) });
    });
    this.proposals.delete(prop.id);
    S.audit(by, 'changes applied', { proposal: prop.id, reason: prop.reason || null, changes: prop.rows, scan: prop.scan });
    this.cloud.log('info', `AI assistant ${who.client.name} applied ${prop.rows.length} change(s)${prop.scan ? ' and a scan' : ''}`);
    return { applied: true, proposal_id: prop.id, changes: prop.rows, queued, note: 'Each box applies its changes at its next check-in (within about a minute).' };
  }
  summary() {
    return { mode: this.mode(), password_set: !!this.cloud.assistHash,
      assistants: this.store.assistClients().map(c => ({ id: c.id, name: c.name, connected: c.created, last_used: c.last_used, active: c.tokens > 0 })) };
  }
  disconnect(id) { const c = this.store.assistClient(id); if (!c) return false; this.store.revokeAssistClient(id); this.store.audit('admin', 'assistant disconnected', { assistant: c.name }); return true; }
}

module.exports = { CloudAssist };
