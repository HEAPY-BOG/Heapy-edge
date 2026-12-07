'use strict';
// Speed check on a large site: a box with 400 devices, 24,000 points and 3 million buffered
// readings, and a cloud holding the same. Times the calls each page makes and the bytes sent,
// and fails when one is slower than its budget (budgets are for a small board, with margin on
// a PC). Run it to see the numbers:  node tests/perf_check.js [--print]
process.env.HEAPY_EDGE_QUIET = '1';
process.env.HEAPY_EDGE_ALLOW_HTTP = '1';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const DEV = Number(process.env.PERF_DEVICES || 400), PPD = 60, SAMPLES = Number(process.env.PERF_SAMPLES || 3e6);
const PRINT = process.argv.includes('--print') || require.main === module;
const rows = [];
async function timed(name, budgetMs, fn, n = 5) {
  const ts = []; let last;
  for (let i = 0; i < n; i++) { const t0 = process.hrtime.bigint(); last = await fn(); ts.push(Number(process.hrtime.bigint() - t0) / 1e6); }
  ts.sort((a, b) => a - b); const med = ts[Math.floor(ts.length / 2)];
  rows.push({ name, ms: med, budget: budgetMs, bytes: last && last.bytes, wire: last && last.wire });
  return { med, last };
}
async function get(url, headers = {}) {
  const r = await fetch(url, { headers: { 'accept-encoding': 'gzip', ...headers } });
  const buf = Buffer.from(await r.arrayBuffer());   // fetch decodes; the wire size comes from the server's own header
  return { status: r.status, bytes: buf.length, wire: Number(r.headers.get('x-wire-bytes') || r.headers.get('content-length') || 0), enc: r.headers.get('content-encoding'), etag: r.headers.get('etag'), body: buf };
}

async function run(check) {
  const { EdgeApp } = require('../core/main');
  const { Cloud } = require('../cloud/server');
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'edge-perf-'));
  const drivers = Object.fromEntries(['bacnet-ip', 'bacnet-mstp', 'modbus', 'snmp', 'haystack', 'obix'].map(n => [n, { enabled: false }]));
  const app = new EdgeApp({ dataDir: tmp(), overrides: { web: { port: 0, bind: '127.0.0.1' }, drivers, scan: { at_start: false }, upload: { every_s: 3600, checkin_every_s: 3600 } } });
  await app.start();
  const cloud = new Cloud({ data: tmp(), port: 0, bind: '127.0.0.1', devUser: 'tester', admins: 'tester', checkinS: 3600, quiet: true });
  await cloud.start();
  const S = app.store, now = Date.now();
  // ---- seed the box ----
  const t0 = Date.now();
  const pids = [];
  S.tx(() => {
    for (let d = 0; d < DEV; d++) {
      const dev = S.upsertDevice('bacnet-ip', { key: `bacnet://${1000 + d}`, route: `10.1.${d >> 8}.${d & 255}`, name: `VAV-${String(d).padStart(3, '0')}`, vendor: 'Sim', model: 'VAV' }).device;
      S.setDeviceStatus(dev.id, { status: 'online', browsed_at: now });
      for (let p = 0; p < PPD; p++) S.upsertPoint(dev.id, { key: `bacnet://${1000 + d}/analog-input:${p}`, name: `VAV-${d}.PT-${p}`, description: `Point ${p} of terminal unit ${d}`, units: 'degrees-fahrenheit', kind: 'analog' }, { selected: p < 20, interval_s: 900 });
    }
  });
  for (const p of S.points()) if (p.selected) pids.push(p.id);
  const per = Math.ceil(SAMPLES / pids.length);
  for (let i = 0; i < pids.length; i += 200) {
    const batch = [];
    for (const id of pids.slice(i, i + 200)) for (let k = 0; k < per; k++) batch.push({ p: id, t: now - (per - k) * 900000, v: 70 + (k % 17) * 0.1 });
    S.addSamples(batch);
  }
  const seedS = (Date.now() - t0) / 1000;
  const B = `http://127.0.0.1:${app.web.port()}`;
  let cookie = '';
  { const r = await fetch(`${B}/api/setup-password`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-edge': '1' }, body: JSON.stringify({ password: 'perf-check-password' }) }); cookie = r.headers.get('set-cookie').split(';')[0]; }
  const firstDev = S.devices()[0];
  // ---- seed the cloud through its own intake (as a box would) ----
  const C = cloud.url();
  const cpost = async (p, body, h = {}) => (await fetch(`${C}/api/edge/${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1', ...h }, body: JSON.stringify(body) })).json();
  const site = await cpost('sites', { name: 'Demo Community Hospital' });
  const code = (await cpost(`sites/${site.id}/codes`, { hours: 1 })).code;
  const pair = await cpost('v1/pair', { code, box: { name: 'perf box', version: '0', hardware: 'test', drivers: ['bacnet-ip@1'] } });
  const key = pair.key, box = pair.box_id;
  const CS = cloud.store;
  {
    const devices = [], points = [];
    for (let d = 0; d < DEV; d++) {
      devices.push({ key: `bacnet://${1000 + d}`, driver: 'bacnet-ip', route: `10.1.${d >> 8}.${d & 255}`, name: `VAV-${String(d).padStart(3, '0')}`, status: 'online' });
      for (let p = 0; p < PPD; p++) points.push({ key: `bacnet://${1000 + d}/analog-input:${p}`, device: `bacnet://${1000 + d}`, name: `VAV-${d}.PT-${p}`, description: `Point ${p} of terminal unit ${d}`, units: 'degrees-fahrenheit', kind: 'analog', selected: p < 20, interval_s: 900 });
    }
    CS.ingest(CS.box(box), { batch_id: 'seed-meta', devices, points, samples: [] });
  }
  const cp = CS.points(box, `bacnet://1000`)[0];
  const cper = Math.ceil(SAMPLES / (DEV * 20));
  const ins = CS.db.prepare('INSERT OR IGNORE INTO samples(p,t,v) VALUES(?,?,?)');
  const cpids = CS.db.prepare('SELECT id FROM points WHERE box_id=? AND selected=1').all(box).map(r => r.id);
  for (let i = 0; i < cpids.length; i += 200) { CS.db.exec('BEGIN'); for (const id of cpids.slice(i, i + 200)) for (let k = 0; k < cper; k++) ins.run(id, now - (cper - k) * 900000, 70 + (k % 17) * 0.1); CS.db.exec('COMMIT'); }
  const counts = { devices: DEV, points: DEV * PPD, seed_s: Math.round(seedS) };

  try {
    await check(`speed: box pages on a large site (${DEV} devices, ${DEV * PPD} points, ${Math.round(SAMPLES / 1e6)} M readings) stay inside their budgets`, async () => {
      const h = { cookie };
      await timed('box  page shell (html+js+css)', 60, async () => { let b = 0, w = 0; for (const f of ['/', '/app.js', '/app.css', '/brand.css']) { const r = await get(B + f); b += r.bytes; w += r.wire || r.bytes; } return { bytes: b, wire: w }; });
      await timed('box  status (polled every 5 s)', 40, () => get(`${B}/api/status`, h));
      await timed('box  devices list', 80, () => get(`${B}/api/devices`, h));
      await timed('box  points of one device', 40, () => get(`${B}/api/points?device=${firstDev.id}`, h));
      await timed('box  recent readings of a point', 20, () => get(`${B}/api/recent?point=${pids[0]}`, h));
      await timed('box  log', 40, () => get(`${B}/api/log`, h));
      const st = await get(`${B}/app.js`); const again = await fetch(`${B}/app.js`, { headers: { 'if-none-match': st.etag || 'x' } });
      assert.strictEqual(again.status, 304, 'static files answer 304 when unchanged');
      assert.strictEqual(st.enc, 'gzip', 'static files are compressed');
      const big = await get(`${B}/api/devices`, h); assert.strictEqual(big.enc, 'gzip', 'large JSON is compressed');
    });
    await check('speed: cloud pages on the same site stay inside their budgets', async () => {
      await timed('cloud page shell (html+js+css)', 60, async () => { let b = 0, w = 0; for (const f of ['/', '/app.js', '/app.css', '/brand.css']) { const r = await get(C + f); b += r.bytes; w += r.wire || r.bytes; } return { bytes: b, wire: w }; });
      await timed('cloud overview (fleet page)', 60, () => get(`${C}/api/edge/overview`));
      await timed('cloud box page', 60, () => get(`${C}/api/edge/boxes/${box}`));
      await timed('cloud devices of a box', 80, () => get(`${C}/api/edge/boxes/${box}/devices`));
      await timed('cloud points of one device', 60, () => get(`${C}/api/edge/boxes/${box}/points?device=${encodeURIComponent('bacnet://1000')}`));
      await timed('cloud search across the fleet', 120, () => get(`${C}/api/edge/search?q=PT-7`));
      await timed('cloud trend, 30 days of one point', 80, () => get(`${C}/api/edge/points/${cp.id}/trend?from=${now - 30 * 86400000}&to=${now}`));
      await timed('cloud trend, all history thinned', 150, () => get(`${C}/api/edge/points/${cp.id}/trend?from=0&to=${now}&max_points=1000`));
      const st = await get(`${C}/app.js`); assert.strictEqual(st.enc, 'gzip');
    });
    await check('speed: check-in and intake (what every box does every minute) are quick on the cloud', async () => {
      const hk = { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-heapy-atlas': '1' };
      await timed('cloud check-in', 30, async () => { const r = await fetch(`${C}/api/edge/v1/checkin`, { method: 'POST', headers: hk, body: JSON.stringify({ box: { name: 'perf box' }, health: {}, config_version: 0, command_results: [] }) }); await r.arrayBuffer(); return {}; });
      let n = 0;
      await timed('cloud intake of 5,000 readings', 250, async () => {
        const samples = []; const t = now + (++n) * 1000;
        for (let i = 0; i < 5000; i++) samples.push([`bacnet://${1000 + (i % DEV)}/analog-input:${Math.floor(i / DEV) % 20}`, t + Math.floor(i / (DEV * 20)), 71.5]);
        const r = await fetch(`${C}/api/edge/v1/ingest`, { method: 'POST', headers: hk, body: JSON.stringify({ batch_id: `perf-${n}`, samples }) }); await r.arrayBuffer(); return {};
      }, 3);
    });
  } finally {
    if (PRINT) {
      console.log(`       seeded ${counts.devices} devices, ${counts.points} points in ${counts.seed_s} s`);
      for (const r of rows) console.log(`       ${r.name.padEnd(40)} ${r.ms.toFixed(1).padStart(7)} ms  (budget ${r.budget})${r.bytes ? `  ${Math.round(r.bytes / 1024)} KB${r.wire && r.wire !== r.bytes ? ` → ${Math.round(r.wire / 1024)} KB on the wire` : ''}` : ''}`);
    }
    await app.stop().catch(() => {}); await cloud.stop().catch(() => {});
  }
  // shared build machines are slower and noisier than a box: three times the budget there
  const slack = Number(process.env.PERF_SLACK) || (process.env.CI ? 3 : 1);
  const slow = rows.filter(r => r.ms > r.budget * slack);
  if (slow.length) await check('speed: budgets', async () => { throw new Error(slow.map(r => `${r.name.trim()} took ${r.ms.toFixed(0)} ms (budget ${r.budget * slack})`).join('; ')); });
}

if (require.main === module) {
  let failed = 0;
  run(async (name, fn) => { try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); } })
    .then(() => { console.log(failed ? `${failed} failed` : 'all passed'); process.exit(failed ? 1 : 0); })
    .catch(e => { console.error(e); process.exit(1); });
}
module.exports = { run };
