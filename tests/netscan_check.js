'use strict';
// The network scan against stand-in devices on loopback addresses: a BACnet device that
// answers Who-Is, an SNMP agent, a Modbus TCP port, a Niagara-looking web server with
// oBIX, a Haystack server asking for login, and a plain web page. Then the setup page
// API, the Add-as shortcut's data, and the host list reaching the cloud.
//   node tests/netscan_check.js        (ports below 1024 need root; otherwise the live part is skipped)
process.env.HEAPY_EDGE_QUIET = '1';
process.env.HEAPY_EDGE_ALLOW_HTTP = '1';
const assert = require('node:assert');
const net = require('node:net');
const dgram = require('node:dgram');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const N = require('../core/netscan');

function iam(instance, vendor) {
  const oid = (8 << 22) | instance;
  const apdu = Buffer.concat([Buffer.from([0x10, 0x00, 0xc4]), Buffer.from([(oid >>> 24) & 255, (oid >>> 16) & 255, (oid >>> 8) & 255, oid & 255]), Buffer.from([0x22, 0x05, 0xc4, 0x91, 0x00, 0x22, (vendor >> 8) & 255, vendor & 255])]);
  const npdu = Buffer.from([0x01, 0x00]);
  const len = 4 + npdu.length + apdu.length;
  return Buffer.concat([Buffer.from([0x81, 0x0a, (len >> 8) & 255, len & 255]), npdu, apdu]);
}
function snmpReply(descr) {
  const d = Buffer.from(descr, 'latin1');
  const oid = Buffer.from([0x06, 0x08, 0x2b, 0x06, 0x01, 0x02, 0x01, 0x01, 0x01, 0x00]);
  const vb = Buffer.concat([Buffer.from([0x30, oid.length + 2 + d.length]), oid, Buffer.from([0x04, d.length]), d]);
  const vbl = Buffer.concat([Buffer.from([0x30, vb.length]), vb]);
  const pdu = Buffer.concat([Buffer.from([0xa2, 13 + vbl.length, 0x02, 0x04, 0x6e, 0x65, 0x74, 0x73, 0x02, 0x01, 0x00, 0x02, 0x01, 0x00]), vbl]);
  const msg = Buffer.concat([Buffer.from([0x02, 0x01, 0x01, 0x04, 0x06]), Buffer.from('public'), pdu]);
  return Buffer.concat([Buffer.from([0x30, msg.length]), msg]);
}

async function fakes() {
  const closers = [];
  const udp = (ip, port, reply) => new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.on('message', (m, r) => { const out = reply(m); if (out) s.send(out, r.port, r.address); });
    s.once('error', reject); s.bind(port, ip, () => { closers.push(() => s.close()); resolve(); });
  });
  const tcp = (ip, port) => new Promise((resolve, reject) => {
    const s = net.createServer(c => c.end()); s.once('error', reject); s.listen(port, ip, () => { closers.push(() => s.close()); resolve(); });
  });
  const web = (ip, port, handler) => new Promise((resolve, reject) => {
    const s = http.createServer(handler); s.once('error', reject); s.listen(port, ip, () => { closers.push(() => s.close()); resolve(); });
  });
  await udp('127.0.0.11', 47808, m => (m[0] === 0x81 && m.includes(Buffer.from([0x10, 0x08]))) ? iam(1201, 7) : null);      // BACnet device 1201, vendor 7
  await udp('127.0.0.12', 161, () => snmpReply('APC Smart-UPS 3000 network card'));                                           // SNMP agent
  await tcp('127.0.0.13', 502);                                                                                                 // Modbus TCP
  await web('127.0.0.14', 80, (req, res) => {                                                                                  // Niagara station with oBIX
    if (req.url.startsWith('/obix')) { res.writeHead(401, { 'www-authenticate': 'Basic realm="obix"' }); return res.end('obix'); }
    res.writeHead(200, { server: 'Niagara Web Server/4.13', 'content-type': 'text/html' }); res.end('<html><title>Niagara Station DCH-JACE-1</title></html>');
  });
  await web('127.0.0.15', 80, (req, res) => {                                                                                  // Haystack server (login required)
    if (req.url.startsWith('/api/about')) { res.writeHead(401, { 'www-authenticate': 'SCRAM hash=SHA-256' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><title>SkySpark</title></html>');
  });
  await web('127.0.0.16', 8080, (req, res) => { res.writeHead(200, { server: 'lighttpd', 'content-type': 'text/html' }); res.end('<html><title>Meter gateway</title></html>'); }); // plain web page
  return () => closers.forEach(c => { try { c(); } catch { /* */ } });
}

async function run(check) {
  await check('network scan: subnets, BACnet I-Am and SNMP replies are parsed', async () => {
    assert.strictEqual(N.cidrHosts('10.1.20.0/30').join(','), '10.1.20.1,10.1.20.2');
    assert.strictEqual(N.cidrHosts('10.1.20.0/24').length, 254);
    assert.throws(() => N.cidrHosts('10.1.20.0/4'), /bad subnet/);
    assert.throws(() => N.cidrHosts('nonsense'), /bad subnet/);
    assert.deepStrictEqual(N.parseIAm(iam(4194001, 260)), { instance: 4194001, vendor_id: 260 });
    assert.strictEqual(N.parseIAm(Buffer.from('not bacnet')), null);
    assert.strictEqual(N.parseSnmpDescr(snmpReply('Hello UPS')), 'Hello UPS');
    assert.strictEqual(N.guess({ services: { bacnet: { instance: 5, vendor_id: 7 } } }).text, 'BACnet device 5 (vendor 7)');
    assert.strictEqual(N.guess({ services: {} }).kind, 'present');
    assert(N.snmpGet().length > 20 && N.bacnetWhoIs().length === 12);
  });

  if (process.getuid && process.getuid() !== 0) { console.log('       (live network scan skipped: ports below 1024 need root)'); return; }
  let stop = null;
  try { stop = await fakes(); } catch (e) { console.log(`       (live network scan skipped: ${e.message})`); return; }
  const { EdgeApp } = require('../core/main');
  const { Cloud } = require('../cloud/server');
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'edge-ns-'));
  // On a machine with services bound to 0.0.0.0 on a probed port (a CI runner's sshd, say), every
  // loopback address answers; the checks then only look at what the stand-ins add.
  const probe = new N.NetScan({ store: { replaceHosts() {} }, log: () => {}, settings: () => ({}) });
  const noisy = Object.keys((await probe.probeHost('127.0.0.250', { tcp: 300, udp: 300, http: 500, community: 'public' })).services).length > 0;
  if (noisy) console.log('       (this machine answers on every loopback address; silence checks relaxed)');
  const drivers = Object.fromEntries(['bacnet-ip', 'bacnet-mstp', 'modbus', 'snmp', 'haystack', 'obix'].map(n => [n, { enabled: false }]));
  const app = new EdgeApp({ dataDir: tmp(), overrides: { web: { port: 0, bind: '127.0.0.1' }, drivers, scan: { at_start: false }, upload: { every_s: 1, checkin_every_s: 1 } } });
  await app.start();
  const cloud = new Cloud({ data: tmp(), port: 0, bind: '127.0.0.1', devUser: 'tester', admins: 'tester', checkinS: 1, quiet: true });
  await cloud.start();
  try {
    await check('network scan: finds the BACnet device, SNMP agent, Modbus port, Niagara/oBIX, Haystack and a web page on a subnet', async () => {
      const r = await app.netscan.run({ subnets: ['127.0.0.0/27'], tcp_ms: 300, udp_ms: 500, http_ms: 1000 });
      const byIp = Object.fromEntries(app.store.hosts().map(h => [h.ip, h]));
      assert.strictEqual(byIp['127.0.0.11'].kind, 'bacnet'); assert.strictEqual(byIp['127.0.0.11'].services.bacnet.instance, 1201);
      assert.strictEqual(byIp['127.0.0.12'].kind, 'snmp'); assert(/Smart-UPS/.test(byIp['127.0.0.12'].text));
      assert.strictEqual(byIp['127.0.0.13'].kind, 'modbus');
      assert.strictEqual(byIp['127.0.0.14'].kind, 'obix'); assert(byIp['127.0.0.14'].services.niagara && byIp['127.0.0.14'].services.obix.login);
      assert.strictEqual(byIp['127.0.0.15'].kind, 'haystack'); assert.strictEqual(byIp['127.0.0.15'].services.haystack.login, true);
      assert.strictEqual(byIp['127.0.0.16'].kind, 'web'); assert(/Meter gateway/.test(byIp['127.0.0.16'].text));
      if (!noisy) assert(!byIp['127.0.0.9'] && !byIp['127.0.0.10'], 'silent addresses are not listed');
      assert(r.hosts >= 6, `found ${r.hosts}`); assert.strictEqual(r.by_kind.bacnet, 1);
      assert.strictEqual(app.netscan.state.running, false);
    });
    await check('network scan: setup page API starts a scan, lists hosts; a second scan keeps hosts that went quiet', async () => {
      const B = `http://127.0.0.1:${app.web.port()}`;
      let cookie = '';
      const bapi = async (p, body) => {
        const r = await fetch(`${B}/api/${p}`, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', 'x-edge': '1', cookie }, body: JSON.stringify(body) });
        const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      await bapi('setup-password', { password: 'netscan-check-password' });
      const before = await bapi('netscan'); const n0 = before.body.hosts.length; assert(n0 >= 6); assert(Array.isArray(before.body.subnets));
      stop(); stop = null; // every stand-in goes quiet
      const started = await bapi('netscan', { subnets: ['127.0.0.0/27'] }); assert.strictEqual(started.body.started, true);
      const again = await bapi('netscan', { subnets: ['127.0.0.0/27'] }); assert.strictEqual(again.body.started, false, 'one scan at a time');
      let st; for (let i = 0; i < 100 && (!st || st.body.state.running); i++) { await sleep(200); st = await bapi('netscan'); }
      assert.strictEqual(st.body.state.running, false);
      assert(st.body.hosts.length >= n0, 'hosts that went quiet are still listed with their old seen time');
      if (!noisy) assert(st.body.hosts.filter(h => /\.1[1-6]$/.test(h.ip)).every(h => h.seen < Date.now() - 1000));
      assert(app.store.auditLog(10).some(a => a.action === 'netscan'));
      const html = await (await fetch(`${B}/`)).text(); assert(html.includes('data-tab="network"') && html.includes('id="netscan-now"'));
    });
    await check('network scan: the cloud can ask for a scan and receives the host list at check-in', async () => {
      const C = cloud.url();
      const capi = async (p, body) => { const r = await fetch(`${C}/api/edge/${p}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
      const site = (await capi('sites', { name: 'Demo Community Hospital' })).body;
      const code = (await capi(`sites/${site.id}/codes`, { hours: 1 })).body.code;
      const box = (await app.link.pair(C, code)).box_id;
      const cmd = (await capi(`boxes/${box}/commands`, { cmd: 'netscan', args: { subnets: ['127.0.0.0/27'], tcp_ms: 200, udp_ms: 300, http_ms: 500 } })).body;
      await app.link.tick(true); await sleep(500); await app.link.tick(true);
      const done = (await capi(`boxes/${box}/commands`)).body.find(c => c.id === cmd.id); assert(done && done.ok && done.result.started, JSON.stringify(done));
      for (let i = 0; i < 100 && app.netscan.state.running; i++) await sleep(100);
      await app.link.tick(true); await sleep(300);
      const b = (await capi(`boxes/${box}`)).body;
      assert(b.network && b.network.hosts.length >= 6 && b.network.at, 'host list arrived with the check-in');
      assert(b.network.hosts.some(h => h.ip === '127.0.0.11'), 'the stand-in device address is in the list');
      if (!noisy) assert.strictEqual(b.network.hosts.find(h => h.ip === '127.0.0.11').kind, 'bacnet');
      const page = await (await fetch(`${C}/app.js`)).text(); assert(page.includes("'network'") && page.includes('netscan'));
    });
  } finally {
    if (stop) stop();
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
