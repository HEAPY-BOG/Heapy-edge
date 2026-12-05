'use strict';
// The shipped containers together: the published box image and the published cloud image,
// started with Docker, pair with a code, check in, run a command and exchange a reading.
//   node tests/containers_check.js [tag]       (needs docker; tag defaults to latest)
// The cloud listens on 127.0.0.1:8780 (dev user, loopback only); the box uses host
// networking as it would on a site and talks to the cloud at http://127.0.0.1:8780.
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TAG = process.argv[2] || 'latest';
const OWNER = process.env.EDGE_IMAGE_OWNER || 'heapy-bog';
const BOX = `ghcr.io/${OWNER}/heapy-edge:${TAG}`, CLOUD = `ghcr.io/${OWNER}/heapy-edge-cloud:${TAG}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const C = 'http://127.0.0.1:8780', B = 'http://127.0.0.1:8770';
let cookie = '';
async function capi(p, body) { const r = await fetch(`${C}/api/edge/${p}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; }
async function bapi(p, body) {
  const r = await fetch(`${B}/api/${p}`, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', 'x-edge': '1', cookie }, body: JSON.stringify(body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function waitHttp(url, ms) { const end = Date.now() + ms; while (Date.now() < end) { try { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); if (r.ok) return; } catch { /* not yet */ } await sleep(2000); } throw new Error(`${url} not up`); }

let failed = 0;
async function check(name, fn) { try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); } }

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-containers-'));
  const names = ['hec-test-cloud', 'hec-test-box'];
  const stop = () => { for (const n of names) spawnSync('docker', ['rm', '-f', n], { stdio: 'ignore' }); };
  stop();
  try {
    await check('containers: both images start (cloud on loopback, box with host networking)', async () => {
      docker('pull', CLOUD); docker('pull', BOX);
      // host networking for both, as on a site: the cloud stays on 127.0.0.1:8780 (dev user is loopback only)
      docker('run', '-d', '--name', names[0], '--network', 'host', '-e', 'EDGE_CLOUD_BIND=127.0.0.1', '-e', 'EDGE_CLOUD_TRUST_PROXY=0', '-e', 'EDGE_CLOUD_DEV_USER=tester', '-e', 'EDGE_CLOUD_ADMINS=tester', '-e', 'EDGE_CLOUD_CHECKIN_S=5', '-v', `${tmp}/cloud:/data`, CLOUD);
      docker('run', '-d', '--name', names[1], '--network', 'host', '-e', 'HEAPY_EDGE_ALLOW_HTTP=1', '-v', `${tmp}/box:/data`, BOX);
      await waitHttp(`${C}/api/edge/health`, 60000);
      await waitHttp(`${B}/api/session`, 60000);
      const h = await (await fetch(`${C}/api/edge/health`)).json(); console.log(`       cloud ${h.version} · box ${(await bapi('session')).body.version}`);
    });
    let box;
    await check('containers: box takes a password, pairs with a code from the cloud, checks in and shows online', async () => {
      await bapi('setup-password', { password: 'containers-check-pw' });
      const me = await capi('me'); assert(me.body.role, `cloud sign-in as dev user: ${JSON.stringify(me.body)}`);
      const site = (await capi('sites', { name: 'Demo Community Hospital' })).body; assert(site.id);
      const code = (await capi(`sites/${site.id}/codes`, { hours: 1 })).body.code;
      const p = await bapi('pair', { url: C, code }); assert.strictEqual(p.status, 200, JSON.stringify(p.body));
      let b; for (let i = 0; i < 30; i++) { await sleep(2000); b = (await capi('overview')).body; if ((b.boxes || []).some(x => x.online)) break; }
      box = (b.boxes || []).find(x => x.online); assert(box, `box online in the cloud: ${JSON.stringify(b)}`);
    });
    await check('containers: a command sent from the cloud runs on the box and reports back', async () => {
      const cmd = (await capi(`boxes/${box.id}/commands`, { cmd: 'status' })).body; assert(cmd.id);
      let done; for (let i = 0; i < 30; i++) { await sleep(2000); done = (await capi(`boxes/${box.id}/commands`)).body.find(c => c.id === cmd.id); if (done && done.done_at) break; }
      assert(done && done.ok, JSON.stringify(done));
      assert(done.result.version, 'status carries the version');
    });
    await check('containers: a settings change in the cloud reaches the box', async () => {
      const r = await capi(`boxes/${box.id}/settings`, { name: 'DCH box 1' }); assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      let st; for (let i = 0; i < 30; i++) { await sleep(2000); st = (await bapi('status')).body; if (st.name === 'DCH box 1') break; }
      assert.strictEqual(st.name, 'DCH box 1');
    });
  } finally {
    for (const n of names) { const l = spawnSync('docker', ['logs', '--tail', '20', n], { encoding: 'utf8' }); if (failed) console.log(`--- ${n}\n${l.stdout}${l.stderr}`); }
    stop();
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
