'use strict';
// HEAPY Edge Cloud behind the reverse proxy it is deployed with (cloud/Caddyfile.example):
// HTTPS, people sign in at the proxy and arrive as X-Remote-User, a spoofed header is
// overwritten, boxes and assistants pass through without a sign-in, and a real box pairs
// and checks in over HTTPS. Needs the caddy program (CADDY=/path or on PATH); skipped otherwise.
//   node tests/proxy_check.js
const assert = require('node:assert');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const CADDY = process.env.CADDY || 'caddy';
const PORT = 18443;

async function run(check) {
  if (spawnSync(CADDY, ['version']).status !== 0) { console.log('       (proxy check skipped: caddy not installed)'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-proxy-'));
  const dataDir = path.join(tmp, 'caddy'); fs.mkdirSync(dataDir);
  // the child does the checks once caddy's own certificate authority exists, so Node trusts it
  if (!process.env.PROXY_CHILD) {
    const hash = execFileSync(CADDY, ['hash-password', '--plaintext', 'operator-password'], { encoding: 'utf8' }).trim();
    const cf = fs.readFileSync(path.join(__dirname, '..', 'cloud', 'Caddyfile.example'), 'utf8')
      .replace('edge.example.com {', `localhost:${PORT} {\n    tls internal`)
      .replace('$2a$14$REPLACE_WITH_A_BCRYPT_HASH', hash);
    fs.writeFileSync(path.join(tmp, 'Caddyfile'), cf);
    const caddy = spawn(CADDY, ['run', '--config', path.join(tmp, 'Caddyfile'), '--adapter', 'caddyfile'], { env: { ...process.env, XDG_DATA_HOME: dataDir, XDG_CONFIG_HOME: dataDir, HOME: tmp }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; caddy.stderr.on('data', d => { err += d; });
    const root = path.join(dataDir, 'caddy', 'pki', 'authorities', 'local', 'root.crt');
    for (let i = 0; i < 100 && !fs.existsSync(root); i++) await sleep(200);
    try {
      assert(fs.existsSync(root), `caddy did not start: ${err}`);
      const r = spawnSync(process.execPath, ['--no-warnings', __filename], { stdio: 'inherit', env: { ...process.env, PROXY_CHILD: '1', NODE_EXTRA_CA_CERTS: root } });
      if (r.status !== 0) throw new Error('proxy checks failed');
      await check('proxy: HTTPS, sign-in at the proxy, header spoof overwritten, machines pass through, a box pairs over HTTPS', async () => {});
    } catch (e) {
      await check('proxy: HTTPS, sign-in at the proxy, header spoof overwritten, machines pass through, a box pairs over HTTPS', async () => { throw e; });
    } finally { caddy.kill(); }
    return;
  }
  process.env.HEAPY_EDGE_QUIET = '1';
  const { Cloud } = require('../cloud/server');
  const { EdgeApp } = require('../core/main');
  const cloud = new Cloud({ data: path.join(tmp, 'cloud'), port: 8780, bind: '127.0.0.1', trustProxy: true, admins: 'operator', publicUrl: `https://localhost:${PORT}`, checkinS: 1, quiet: true });
  await cloud.start();
  const drivers = Object.fromEntries(['bacnet-ip', 'bacnet-mstp', 'modbus', 'snmp', 'haystack', 'obix'].map(n => [n, { enabled: false }]));
  const app = new EdgeApp({ dataDir: path.join(tmp, 'box'), overrides: { web: { port: 0, bind: '127.0.0.1' }, drivers, scan: { at_start: false }, upload: { every_s: 1, checkin_every_s: 1 } } });
  await app.start();
  const P = `https://localhost:${PORT}`;
  const auth = 'Basic ' + Buffer.from('operator:operator-password').toString('base64');
  const get = (p, headers = {}) => fetch(`${P}${p}`, { headers });
  const post = (p, body, headers = {}) => fetch(`${P}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1', ...headers }, body: JSON.stringify(body) });
  // the certificate authority appears before the listener does: wait for the proxy to answer
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { try { await get('/api/edge/health'); up = true; } catch { await sleep(200); } }
  let failed = 0;
  const c = async (name, fn) => { try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); } };
  try {
    await c('proxy: a person without a sign-in is refused at the proxy; with it they arrive as X-Remote-User with their role', async () => {
      assert.strictEqual((await get('/api/edge/me')).status, 401);
      assert.strictEqual((await get('/')).status, 401, 'the page too');
      const me = await (await get('/api/edge/me', { authorization: auth })).json();
      assert.strictEqual(me.name, 'operator'); assert.strictEqual(me.role, 'admin');
      const page = await get('/', { authorization: auth }); assert.strictEqual(page.status, 200); assert((await page.text()).includes('HEAPY Edge Cloud'));
    });
    await c('proxy: a spoofed X-Remote-User is ignored without a sign-in and overwritten with one', async () => {
      assert.strictEqual((await get('/api/edge/me', { 'x-remote-user': 'someone-else' })).status, 401);
      const me = await (await get('/api/edge/me', { authorization: auth, 'x-remote-user': 'someone-else' })).json();
      assert.strictEqual(me.name, 'operator');
    });
    await c('proxy: health, box paths and assistant paths pass through with no sign-in (assistants get the cloud\'s own 401)', async () => {
      const h = await get('/api/edge/health'); assert.strictEqual(h.status, 200); assert((await h.json()).ok);
      const m = await post('/mcp', {}); assert.strictEqual(m.status, 401); assert(/Bearer/.test(m.headers.get('www-authenticate') || ''), 'the cloud answered, not the proxy');
      const w = await get('/.well-known/oauth-authorization-server'); assert.strictEqual(w.status, 200);
      const v1 = await post('/api/edge/v1/checkin', {}); assert.strictEqual(v1.status, 401, 'box path reaches the cloud (bad key refused by the cloud)');
    });
    await c('proxy: a box pairs and checks in over HTTPS through the proxy', async () => {
      const site = await (await post('/api/edge/sites', { name: 'Demo Community Hospital' }, { authorization: auth })).json(); assert(site.id);
      const code = (await (await post(`/api/edge/sites/${site.id}/codes`, { hours: 1 }, { authorization: auth })).json()).code;
      const ok = await app.link.pair(P, code); assert(/^box-/.test(ok.box_id));
      await app.link.tick(true);
      assert(app.link.state.last_checkin && !app.link.state.last_error, `check-in: ${app.link.state.last_error}`);
      const boxes = (await (await get('/api/edge/overview', { authorization: auth })).json()).boxes; assert(boxes.some(b => b.online));
    });
  } finally {
    await app.stop().catch(() => {}); await cloud.stop().catch(() => {});
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
}

if (require.main === module) {
  let failed = 0;
  run(async (name, fn) => { try { await fn(); if (!process.env.PROXY_CHILD) console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); } })
    .then(() => { if (!process.env.PROXY_CHILD) { console.log(failed ? `${failed} failed` : 'all passed'); process.exit(failed ? 1 : 0); } })
    .catch(e => { console.error(e); process.exit(1); });
}
module.exports = { run };
