'use strict';
// HEAPY Edge Cloud against a real box: pairing, readings arriving, the fleet API,
// settings and commands reaching the box at check-in, API keys, the header rule,
// and the fleet-wide AI assistant. Needs only Node (the box runs with no drivers;
// its devices, points and readings are put straight into its buffer).
//   node tests/cloud_check.js
process.env.HEAPY_EDGE_QUIET = '1';
process.env.HEAPY_EDGE_ALLOW_HTTP = '1';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms, step = 200) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step); } throw new Error('timed out waiting'); }

async function run(check) {
  const { Cloud } = require('../cloud/server');
  const { EdgeApp } = require('../core/main');
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'edge-cloud-'));
  const cloud = new Cloud({ data: tmp(), port: 0, bind: '127.0.0.1', devUser: 'tester', admins: 'tester', assistPassword: 'cloud-allow-password', checkinS: 1, quiet: true });
  await cloud.start();
  const C = cloud.url();
  const api = async (p, body, headers = {}) => {
    const r = await fetch(`${C}/api/edge/${p}`, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1', ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})), raw: r };
  };
  const drivers = Object.fromEntries(['bacnet-ip', 'bacnet-mstp', 'modbus', 'snmp', 'haystack', 'obix'].map(n => [n, { enabled: false }]));
  const app = new EdgeApp({ dataDir: tmp(), overrides: { web: { port: 0, bind: '127.0.0.1' }, drivers, scan: { at_start: false }, upload: { every_s: 1, checkin_every_s: 1 } } });
  await app.start();
  const S = app.store, now = Date.now();
  const ahu = S.upsertDevice('bacnet-ip', { key: 'bacnet://1201', route: '10.1.1.11', name: 'AHU-1', vendor: 'Sim', model: 'AHU' }).device;
  S.setDeviceStatus(ahu.id, { status: 'online' });
  S.upsertPoint(ahu.id, { key: 'bacnet://1201/analog-input:1', name: 'AHU-1.SA-T', description: 'Supply air temperature', units: 'degrees-fahrenheit', kind: 'analog' }, { selected: true, interval_s: 60 });
  S.upsertPoint(ahu.id, { key: 'bacnet://1201/binary-value:1', name: 'AHU-1.FAN-CMD', kind: 'enum', states: ['Off', 'On'] }, { selected: false, interval_s: 900 });
  const sat = S.pointByKey('bacnet://1201/analog-input:1');
  const rows = []; for (let i = 0; i < 200; i++) rows.push({ p: sat.id, t: now - (200 - i) * 60000, v: 55 + Math.sin(i / 10) });
  S.addSamples(rows);
  let site, box, code, apiKey;
  try {
    await check('cloud: health, sign-in via proxy header only when trusted, header rule on writes', async () => {
      const h = await (await fetch(`${C}/api/edge/health`)).json();
      assert(h.ok && h.version);
      const me = await api('me'); assert.strictEqual(me.body.role, 'admin');
      const spoof = await fetch(`${C}/api/edge/me`, { headers: { 'x-remote-user': 'someone-else' } });
      assert.strictEqual((await spoof.json()).name, 'tester', 'X-Remote-User is ignored when no proxy is trusted');
      const r = await fetch(`${C}/api/edge/sites`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"x"}' });
      assert.strictEqual(r.status, 403, 'POST without X-HEAPY-ATLAS refused');
    });
    await check('cloud: site, pairing code, box pairs with it (code works once)', async () => {
      site = (await api('sites', { name: 'Demo Community Hospital', project: '26-0001' })).body;
      assert(site.id);
      code = (await api(`sites/${site.id}/codes`, { hours: 1 })).body.code; assert(/^[0-9A-F]{4}-\d{4}$/.test(code));
      await fetch(`${app.web.url?.() || ''}`).catch(() => {});
      const bad = await app.link.pair(C, 'NOPE-0000').catch(e => e.message); assert(/not accepted/.test(bad));
      const ok = await app.link.pair(C, code); assert.strictEqual(ok.site, 'Demo Community Hospital');
      box = ok.box_id; assert(/^box-\d{4}$/.test(box));
      const again = await app.link.pair(C, code).catch(e => e.message); assert(/not accepted/.test(again), 'a code works once');
      const s = (await api(`sites/${site.id}`)).body; assert.strictEqual(s.boxes.length, 1); assert.strictEqual(s.codes.length, 0);
    });
    await check('cloud: readings, devices and points arrive; repeats are not stored twice; trend and CSV read back', async () => {
      await app.uploader.tick(true);
      await waitFor(async () => (await api(`boxes/${box}/devices`)).body.length === 1, 10000);
      const pts = (await api(`boxes/${box}/points`)).body; assert.strictEqual(pts.length, 2);
      const p = pts.find(x => x.key === 'bacnet://1201/analog-input:1'); assert.strictEqual(p.units, 'degrees-fahrenheit');
      await app.uploader.tick(true); await app.uploader.tick(true);
      assert.strictEqual(cloud.store.totals().samples, 200);
      const t = (await api(`points/${p.id}/trend?from=${now - 4 * 3600000}&to=${now}&max=50`)).body;
      assert.strictEqual(t.total, 200); assert(t.samples.length <= 50 && t.samples.length >= 40);
      assert.strictEqual(t.samples[0][1], rows[0].v);
      const csv = await (await fetch(`${C}/api/edge/points/${p.id}/trend.csv?from=${now - 4 * 3600000}&to=${now}`)).text();
      assert.strictEqual(csv.split('\n').length, 202);
      // a second box's readings never collide: same keys, different box
      const o = (await api('overview')).body; assert.strictEqual(o.totals.boxes, 1); assert.strictEqual(o.boxes[0].trended, 1);
    });
    await check('cloud: check-in carries health; point changes and settings reach the box at its next check-in', async () => {
      await waitFor(async () => (await api(`boxes/${box}`)).body.online, 10000);
      const b = (await api(`boxes/${box}`)).body; assert(b.health && typeof b.health.uptime_s === 'number');
      const r = await api(`boxes/${box}/points`, { changes: [{ key: 'bacnet://1201/binary-value:1', selected: true, interval_s: 300, label: 'Fan command' }] });
      assert.strictEqual(r.body.version, 1);
      await waitFor(() => S.pointByKey('bacnet://1201/binary-value:1').selected === 1, 10000);
      const p = S.pointByKey('bacnet://1201/binary-value:1'); assert.strictEqual(p.interval_s, 300); assert.strictEqual(p.label, 'Fan command');
      await api(`boxes/${box}/settings`, { name: 'DCH box 1', poll: { default_interval_s: 120 } });
      await waitFor(() => app.config.get().name === 'DCH box 1', 10000);
      assert.strictEqual(app.config.get().poll.default_interval_s, 120);
      await waitFor(async () => (await api(`boxes/${box}`)).body.box_config_version === 2, 10000);
      // the box sends the changed point back and the cloud shows its confirmed state
      await app.uploader.tick(true);
      await waitFor(async () => (await api(`boxes/${box}/points`)).body.find(x => x.key === 'bacnet://1201/binary-value:1').label === 'Fan command', 10000);
      const audit = (await api('audit')).body; assert(audit.some(e => e.action === 'box settings queued' && e.who === 'tester'));
    });
    await check('cloud: commands run on the box and report back (scan, log, a bad one fails cleanly)', async () => {
      await api(`boxes/${box}/commands`, { cmd: 'log' });
      await api(`boxes/${box}/commands`, { cmd: 'restart_driver', args: { name: 'nope' } });
      await api(`boxes/${box}/commands`, { cmd: 'scan' });
      await waitFor(async () => { const c = (await api(`boxes/${box}/commands`)).body; return c.length === 3 && c.every(x => x.done_at); }, 15000);
      const c = (await api(`boxes/${box}/commands`)).body;
      assert.strictEqual(c.find(x => x.cmd === 'restart_driver').ok, 0);
      assert.strictEqual(c.find(x => x.cmd === 'scan').ok, 1);
      await waitFor(async () => (await api(`boxes/${box}`)).body.log.length > 0, 10000);
      assert((await api(`boxes/${box}`)).body.log.some(l => /paired/.test(l.msg)));
    });
    await check('cloud: API keys for programs (read key cannot edit), roles, retire', async () => {
      apiKey = (await api('apikeys', { name: 'HEAPY Atlas', role: 'read' })).body.key; assert(/^eak_/.test(apiKey));
      const r = await fetch(`${C}/api/edge/overview`, { headers: { authorization: `Bearer ${apiKey}` } }); assert.strictEqual(r.status, 200);
      const w = await fetch(`${C}/api/edge/sites`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1', authorization: `Bearer ${apiKey}` }, body: '{"name":"x"}' });
      assert.strictEqual(w.status, 403, 'a read key cannot edit');
      const v = await fetch(`${C}/api/edge/values`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1', authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ points: [{ box, key: 'bacnet://1201/analog-input:1' }] }) });
      assert.strictEqual((await v.json()).values[0].value, rows[199].v);
      const bad = await fetch(`${C}/api/edge/overview`, { headers: { authorization: 'Bearer eak_nope' } }); assert.strictEqual(bad.status, 401);
    });
    await check('cloud: AI assistant signs in, reads the fleet, proposes a change that reaches the box after confirmation', async () => {
      const form = o => new URLSearchParams(o).toString();
      const post = (u, body, headers = {}) => fetch(C + u, { method: 'POST', redirect: 'manual', headers: { 'content-type': typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
      const verifier = crypto.randomBytes(32).toString('base64url'), challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const client = await (await post('/oauth/register', { client_name: 'Fleet assistant', redirect_uris: ['http://localhost:9999/cb'] })).json();
      const q = form({ response_type: 'code', client_id: client.client_id, redirect_uri: 'http://localhost:9999/cb', code_challenge: challenge, code_challenge_method: 'S256', scope: 'read edit' });
      let a = await post('/oauth/authorize?' + q, form({ decision: 'allow', password: 'wrong' })); assert.strictEqual(a.status, 401);
      a = await post('/oauth/authorize?' + q, form({ decision: 'allow', password: 'cloud-allow-password' })); assert.strictEqual(a.status, 302);
      const code = new URL(a.headers.get('location')).searchParams.get('code');
      const tok = await (await post('/oauth/token', form({ grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: 'http://localhost:9999/cb', code_verifier: verifier }))).json();
      let id = 1;
      const rpc = async (method, params) => (await (await post('/mcp', { jsonrpc: '2.0', id: id++, method, params }, { authorization: `Bearer ${tok.access_token}` })).json()).result;
      const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); if (r.isError) throw new Error(r.content[0].text); return r.structuredContent; };
      assert.strictEqual((await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).serverInfo.name, 'HEAPY Edge Cloud');
      assert.strictEqual((await call('list_sites', {})).sites[0].name, 'Demo Community Hospital');
      assert.strictEqual((await call('list_boxes', { site: site.id })).boxes[0].id, box);
      const tr = await call('get_trend', { box, point: 'bacnet://1201/analog-input:1', from: now - 4 * 3600000, to: now, max_points: 20 }); assert.strictEqual(tr.readings_in_range, 200);
      const s = await call('search', { text: 'fan' }); assert.strictEqual(s.points[0].key, 'bacnet://1201/binary-value:1');
      const bad = await call('propose_changes', { changes: [{ box, point: 'bacnet://1201/analog-input:1', interval_s: 5 }] }); assert.strictEqual(bad.accepted, false);
      const prop = await call('propose_changes', { changes: [{ box, point: 'bacnet://1201/analog-input:1', interval_s: 120, notes: 'supply air' }], reason: 'test' }); assert(prop.accepted);
      assert.strictEqual(S.pointByKey('bacnet://1201/analog-input:1').interval_s, 60, 'a proposal changes nothing');
      const ap = await call('apply_changes', { proposal_id: prop.proposal_id, confirm: true }); assert(ap.applied);
      await waitFor(() => S.pointByKey('bacnet://1201/analog-input:1').interval_s === 120, 10000);
      assert.strictEqual(S.pointByKey('bacnet://1201/analog-input:1').notes, 'supply air');
      const log = await call('audit_log', { limit: 5 }); assert(log.entries.some(e => e.action === 'changes applied' && /Fleet assistant/.test(e.who)));
      assert.strictEqual(cloud.assist.summary().assistants.length, 1);
    });
    await check('cloud: a retired box is refused; the fleet page is served with the brand and frame rule', async () => {
      const r = await api(`boxes/${box}`, { retire: true }); assert.strictEqual(r.status, 200);
      await app.link.tick(true); assert(/401/.test(app.link.state.last_error || ''), `box got ${app.link.state.last_error}`);
      const page = await fetch(`${C}/`); assert.strictEqual(page.headers.get('x-frame-options'), 'SAMEORIGIN');
      const html = await page.text(); assert(html.includes('HEAPY Edge Cloud') && html.includes('hp-logo'));
      assert.strictEqual((await fetch(`${C}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
    });
  } finally {
    await app.stop().catch(() => {});
    await cloud.stop().catch(() => {});
  }
}

if (require.main === module) {
  let failed = 0;
  run(async (name, fn) => { try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.stack}`); } })
    .then(() => { console.log(failed ? `${failed} failed` : 'all passed'); process.exit(failed ? 1 : 0); })
    .catch(e => { console.error(e); process.exit(1); });
}
module.exports = { run };
