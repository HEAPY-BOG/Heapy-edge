'use strict';
// The ready-to-flash image, without a board: the catalogue and scripts are well formed, the
// firewall is outbound only (nft parses it when nft is installed), the helper programs
// behave on the command line, and the box's System page and the cloud's "update" command
// drive them, through stand-in helpers that record what they were asked to do.
//   node tests/image_check.js
process.env.HEAPY_EDGE_QUIET = '1';
process.env.HEAPY_EDGE_ALLOW_HTTP = '1';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const IMG = path.join(ROOT, 'image');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const has = cmd => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;

// Stand-in helpers: same names and arguments as the real ones, writing a log of calls.
function fakeTools(dir) {
  const log = path.join(dir, 'calls.log');
  const w = (name, body) => { fs.writeFileSync(path.join(dir, name), `#!/bin/bash\necho "$(basename "$0") $*" >> "${log}"\n${body}\n`); fs.chmodSync(path.join(dir, name), 0o755); };
  w('edge-sys', `case "$1" in
  info) echo '{"version":"0.5.0","current":"0.5.0","board":"rpi","family":"raspberrypi","hostname":"heapy-edge-abc123","uptime_s":4000,"disk":{"total":30000000000,"free":20000000000},"memory":{"total":2000000000,"available":1500000000},"temp_c":41.5,"ssh":false,"firewall":true,"update":{},"time":"2026-12-04T12:00:00+0000"}';;
  ssh) if [ "$2" = on ]; then pw=$(cat); [ \${#pw} -ge 8 ] || { echo '{"error":"password must be at least 8 characters"}' >&2; exit 2; }; echo '{"ok":true,"ssh":true}'; else echo '{"ok":true,"ssh":false}'; fi;;
  reboot|restart) echo '{"ok":true}';;
  disks) echo '{"boot_disk":"/dev/sda","disks":[{"dev":"/dev/sda","size":31000000000,"model":"USB stick","tran":"usb","removable":true,"boot":true},{"dev":"/dev/nvme0n1","size":128000000000,"model":"NVMe SSD","tran":"nvme","removable":false,"boot":false}]}';;
  install) case "$2" in /dev/nvme0n1) echo '{"ok":true,"started":true}';; /dev/sda) echo '{"error":"that is the drive the box is running from"}' >&2; exit 2;; *) echo '{"error":"target must be a whole drive"}' >&2; exit 2;; esac;;
  *) echo '{"error":"usage"}' >&2; exit 2;;
esac`);
  w('edge-net', `case "$1" in
  show) echo '{"hostname":"heapy-edge-abc123","ifaces":[{"iface":"eth0","type":"ethernet","state":"connected","connection":"bas","addresses":["10.1.20.5/24"],"gateway":"10.1.20.1","mac":"aa:bb:cc:dd:ee:ff"}],"bas":{"iface":"eth0","method":"dhcp","address":"","gateway":"","dns":[]}}';;
  apply) body=$(cat); echo "$body" >> "${log}"; case "$body" in *'"method": "bad"'*|*'"method":"bad"'*) echo '{"error":"method must be dhcp or static"}' >&2; exit 2;; esac; echo '{"ok":true}';;
  *) echo '{"error":"usage"}' >&2; exit 2;;
esac`);
  w('edge-update', `case "$1" in
  check) echo '{"current":"0.5.0","latest":"0.6.0","update_available":true}';;
  apply) case "$2" in latest|0.6.0) echo '{"ok":true,"started":true}';; *) echo '{"ok":false,"error":"bad version"}' >&2; exit 1;; esac;;
  status) echo '{"phase":"done","result":"ok","message":"running 0.6.0","at":"2026-12-04T12:00:00Z"}';;
  rollback) echo '{"ok":true,"version":"0.5.0"}';;
  *) echo '{"error":"usage"}' >&2; exit 2;;
esac`);
  return { log: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

async function run(check) {
  await check('image: board catalogue, scripts, units and the Imager list are well formed', async () => {
    const cat = JSON.parse(fs.readFileSync(path.join(IMG, 'boards.json'), 'utf8'));
    assert(cat.boards.length >= 6);
    const ids = new Set();
    for (const b of cat.boards) {
      for (const k of ['id', 'name', 'family', 'arch', 'min_ram_gb', 'hardware', 'base', 'notes']) assert(b[k] !== undefined, `${b.id || '?'} lacks ${k}`);
      assert(!ids.has(b.id), `duplicate board ${b.id}`); ids.add(b.id);
      assert(b.min_ram_gb >= 2, `${b.id}: every board has 2 GB or more`);
      assert(['raspberrypi', 'armbian', 'debian'].includes(b.family));
      assert(['rpi-os-list', 'armbian', 'github-release', 'url'].includes(b.base.kind));
    }
    for (const f of ['build.sh', 'customise.sh', 'overlay/usr/local/sbin/edge-firstboot', 'overlay/usr/local/sbin/edge-net', 'overlay/usr/local/sbin/edge-sys', 'overlay/usr/local/sbin/edge-update', 'overlay/usr/local/sbin/edge-install-now']) {
      execFileSync('bash', ['-n', path.join(IMG, f)]);
      assert(fs.statSync(path.join(IMG, f)).mode & 0o111, `${f} is executable`);
    }
    const svc = fs.readFileSync(path.join(IMG, 'overlay/etc/systemd/system/heapy-edge.service'), 'utf8');
    assert(svc.includes('User=edge') && svc.includes('Restart=always') && svc.includes('CAP_NET_ADMIN'));
    // found by the boot test: with a capability bounding set, NoNewPrivileges or a read-only /etc the sudo helpers cannot work
    assert(!/^CapabilityBoundingSet=/m.test(svc) && !/^NoNewPrivileges=(true|yes)/m.test(svc) && !/^ProtectSystem=(strict|full)/m.test(svc), 'the unit lets the sudo helpers become root and write /etc');
    const sudoers = fs.readFileSync(path.join(IMG, 'overlay/etc/sudoers.d/heapy-edge'), 'utf8');
    assert(/edge ALL=\(root\) NOPASSWD: \/usr\/local\/sbin\/edge-net, \/usr\/local\/sbin\/edge-sys, \/usr\/local\/sbin\/edge-update\s*$/m.test(sudoers), 'sudo is limited to the three helpers');
    // found by the boot test: files copied from a checkout must end up owned by root, or sudo refuses to run
    const build = fs.readFileSync(path.join(IMG, 'build.sh'), 'utf8'), cust = fs.readFileSync(path.join(IMG, 'customise.sh'), 'utf8');
    assert(/cp -a --no-preserve=ownership "\$HERE\/overlay\/\."/.test(build) && /chown 0:0 \/etc\/sudoers\.d/.test(cust) && /visudo -cf/.test(cust));
    assert(/sshd_config\.d\/00-heapy-edge\.conf/.test(cust) && /AllowUsers edgeadmin/.test(cust));
    // install to drive copies only what is in use (partition table, small partitions, files), with the whole-drive copy as the fallback
    const inst = fs.readFileSync(path.join(IMG, 'overlay/usr/local/sbin/edge-install-now'), 'utf8');
    assert(/sfdisk -d "\$BOOT"/.test(inst) && /cp -ax \/\. "\$M"/.test(inst) && /mkfs\.ext4/.test(inst) && /-U "\$UUID"/.test(inst) && /whole_drive\(\)/.test(inst), 'installer copies by file');
    assert(/own_box/.test(inst) && /\.firstboot-done/.test(inst) && /ssh_host_/.test(inst), 'the installed copy gets fresh keys');
    assert(/\bfdisk\b/.test(cust) && /NM_ONLINE_TIMEOUT=10/.test(cust) && /fstrim/.test(build), 'quick first boot and a trimmed image');
    // found by the boot test on Armbian: its first-run job restarted SSH on top of ours and left a listener with no runtime directory
    const sysh = fs.readFileSync(path.join(IMG, 'overlay/usr/local/sbin/edge-sys'), 'utf8');
    assert(/armbian-firstrun\.service/.test(sysh) && /ssh_ok/.test(sysh) && /KillMode=control-group/.test(cust) && /RuntimeDirectoryPreserve=yes/.test(cust), 'SSH start is checked and survives a restart');
    // the release public key ships in the image and the updater enforces it when present
    const pub = fs.readFileSync(path.join(IMG, 'release.pub'), 'utf8'); assert(/^untrusted comment: minisign public key [0-9A-F]{16}\nRW[A-Za-z0-9+/]{54}\n$/.test(pub), 'release.pub is a minisign public key');
    const upd = fs.readFileSync(path.join(IMG, 'overlay/usr/local/sbin/edge-update'), 'utf8'); assert(/minisign -Vq -p "\$PUB"/.test(upd) && /release\.pub/.test(build));
    // the Imager list builder
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-dist-'));
    fs.writeFileSync(path.join(dist, 'heapy-edge-9.9.9-rpi.img.xz'), 'x'); fs.writeFileSync(path.join(dist, 'heapy-edge-9.9.9-rpi.img.xz.sha256'), 'abc  heapy-edge-9.9.9-rpi.img.xz\n');
    execFileSync('node', [path.join(ROOT, 'tools/make_os_list.js'), '9.9.9', dist]);
    const list = JSON.parse(fs.readFileSync(path.join(dist, 'os_list.json'), 'utf8'));
    assert.strictEqual(list.os_list.length, 1); assert.strictEqual(list.os_list[0].image_download_sha256, 'abc'); assert(list.os_list[0].devices.includes('pi4-64bit'));
  });

  await check('image: firewall is outbound only (drop in, drop forward, 443/53/123 out to the internet, anything to private networks)', async () => {
    const nft = fs.readFileSync(path.join(IMG, 'overlay/etc/nftables.conf'), 'utf8');
    assert(/hook input priority filter; policy drop/.test(nft) && /hook forward priority filter; policy drop/.test(nft) && /hook output priority filter; policy drop/.test(nft));
    assert(/tcp dport 443 accept/.test(nft) && /udp dport 53 accept/.test(nft) && /udp dport 123 accept/.test(nft));
    assert(/ip daddr \$PRIVATE accept/.test(nft) && /ip saddr \$PRIVATE tcp dport \{ 22, 8770 \} accept/.test(nft));
    assert(!/tcp dport 80 accept/.test(nft), 'no plain HTTP to the internet');
    if (has('nft')) execFileSync('nft', ['-c', '-f', path.join(IMG, 'overlay/etc/nftables.conf')]); else console.log('       (nft not installed: syntax not parsed here)');
  });

  await check('image: helper programs refuse bad input on the command line (edge-net, edge-update, edge-sys)', async () => {
    const r1 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-net'), 'hostname', 'Bad_Name!']);
    assert.notStrictEqual(r1.status, 0); assert(/letters, digits and dashes/.test(String(r1.stderr)));
    const r2 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-net'), 'nonsense']); assert.strictEqual(r2.status, 2);
    const r3 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-update'), 'nonsense']); assert.strictEqual(r3.status, 2);
    const r4 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-sys'), 'ssh', 'maybe']); assert.strictEqual(r4.status, 2);
    const r5 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-sys'), 'ssh', 'on'], { input: 'short' }); assert.strictEqual(r5.status, 2); assert(/8 characters/.test(String(r5.stderr)));
    const r8 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-sys'), 'install', '/dev/sda1']); assert.strictEqual(r8.status, 2); assert(/whole drive/.test(String(r8.stderr)));
    const r9 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-sys'), 'install', '/dev/sda; reboot']); assert.strictEqual(r9.status, 2);
    // edge-net apply validates addresses before touching NetworkManager
    const r6 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-net'), 'apply'], { input: JSON.stringify({ method: 'static', address: 'not-an-address' }) });
    assert.notStrictEqual(r6.status, 0, 'bad static address refused');
    const r7 = spawnSync('bash', [path.join(IMG, 'overlay/usr/local/sbin/edge-net'), 'apply'], { input: JSON.stringify({ method: 'static', address: '10.1.20.5/24', iface: 'eth0; rm -rf /' }) });
    assert.notStrictEqual(r7.status, 0, 'bad interface name refused');
  });

  await check('image: the box System page and the cloud update command drive the helpers (and are absent off the image)', async () => {
    const { EdgeApp } = require('../core/main');
    const { Cloud } = require('../cloud/server');
    const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'edge-img-'));
    const drivers = Object.fromEntries(['bacnet-ip', 'bacnet-mstp', 'modbus', 'snmp', 'haystack', 'obix'].map(n => [n, { enabled: false }]));
    // off the image: nothing available, nothing run
    const plain = new EdgeApp({ dataDir: tmp(), overrides: { web: { port: 0, bind: '127.0.0.1' }, drivers, scan: { at_start: false } } });
    process.env.HEAPY_EDGE_TOOLS = path.join(tmp(), 'nothing-here');
    await plain.start();
    try {
      assert.strictEqual(plain.status().system.image, false);
      await assert.rejects(plain.runCommand('update', { version: 'latest' }), /not a HEAPY Edge image/);
    } finally { await plain.stop(); }
    // on the image (stand-ins)
    const tools = tmp(); const calls = fakeTools(tools);
    process.env.HEAPY_EDGE_TOOLS = tools; process.env.HEAPY_EDGE_SUDO = '0'; process.env.HEAPY_EDGE_BOARD = 'rpi';
    const app = new EdgeApp({ dataDir: tmp(), overrides: { web: { port: 0, bind: '127.0.0.1' }, drivers, scan: { at_start: false }, upload: { every_s: 1, checkin_every_s: 1 } } });
    await app.start();
    const cloud = new Cloud({ data: tmp(), port: 0, bind: '127.0.0.1', devUser: 'tester', admins: 'tester', checkinS: 1, quiet: true });
    await cloud.start();
    try {
      const B = `http://127.0.0.1:${app.web.port()}`;
      let cookie = '';
      const bapi = async (p, body) => {
        const r = await fetch(`${B}/api/${p}`, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', 'x-edge': '1', cookie }, body: JSON.stringify(body) });
        const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      await bapi('setup-password', { password: 'image-check-password' });
      const st = await bapi('status'); assert.strictEqual(st.body.system.image, true); assert.strictEqual(st.body.system.board, 'rpi'); assert.strictEqual(st.body.system.network_set, false);
      const sys = await bapi('system'); assert.strictEqual(sys.body.available, true);
      assert.strictEqual(sys.body.info.board, 'rpi'); assert.strictEqual(sys.body.net.bas.method, 'dhcp'); assert.strictEqual(sys.body.net.ifaces[0].iface, 'eth0');
      // network
      const net = await bapi('system', { action: 'network', network: { iface: 'eth0', method: 'static', address: '10.1.20.5/24', gateway: '10.1.20.1', dns: ['10.1.20.1'], hostname: 'dch-edge-1' } });
      assert.strictEqual(net.status, 200, JSON.stringify(net.body));
      assert(/"address": ?"10.1.20.5\/24"/.test(calls.log()) && /"hostname": ?"dch-edge-1"/.test(calls.log()));
      assert.strictEqual((await bapi('status')).body.system.network_set, true, 'the setting-up step is marked done');
      const bad = await bapi('system', { action: 'network', network: { method: 'bad' } }); assert.strictEqual(bad.status, 400); assert(/dhcp or static/.test(bad.body.error));
      // ssh: password never appears in the log or the audit
      const short = await bapi('system', { action: 'ssh', on: true, password: 'short' }); assert.strictEqual(short.status, 400); assert(/8 characters/.test(short.body.error));
      const ssh = await bapi('system', { action: 'ssh', on: true, password: 'a-long-enough-password' }); assert.strictEqual(ssh.body.ssh, true);
      assert(!calls.log().includes('a-long-enough-password') && !JSON.stringify(app.store.auditLog(50)).includes('a-long-enough-password'));
      await bapi('system', { action: 'ssh', on: false });
      // install to the internal drive (x86 from a USB stick)
      const disks = await bapi('system', { action: 'disks' }); assert.strictEqual(disks.body.disks.length, 2); assert(disks.body.disks[0].boot);
      const badt = await bapi('system', { action: 'install', target: '/dev/sda1' }); assert.strictEqual(badt.status, 400); assert(/whole drive/.test(badt.body.error));
      const self = await bapi('system', { action: 'install', target: '/dev/sda' }); assert.strictEqual(self.status, 400); assert(/running from/.test(self.body.error));
      const inst = await bapi('system', { action: 'install', target: '/dev/nvme0n1' }); assert.strictEqual(inst.body.started, true);
      assert(/^edge-sys install \/dev\/nvme0n1$/m.test(calls.log()));
      // update
      const chk = await bapi('system', { action: 'check' }); assert.strictEqual(chk.body.latest, '0.6.0');
      const up = await bapi('system', { action: 'update' }); assert.strictEqual(up.body.started, true);
      const badv = await bapi('system', { action: 'update', version: '1.0; rm -rf /' }); assert.strictEqual(badv.status, 400); assert(/bad version/.test(badv.body.error));
      assert(/^edge-update apply latest$/m.test(calls.log()));
      const audit = app.store.auditLog(50).map(a => a.action);
      for (const a of ['network', 'ssh', 'update', 'install']) assert(audit.includes(a), `audit has ${a}`);
      // the cloud's update command reaches the box and reports back
      const C = cloud.url();
      const capi = async (p, body) => { const r = await fetch(`${C}/api/edge/${p}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
      const site = (await capi('sites', { name: 'Demo Community Hospital' })).body;
      const code = (await capi(`sites/${site.id}/codes`, { hours: 1 })).body.code;
      const paired = await app.link.pair(C, code); const box = paired.box_id;
      assert.strictEqual((await capi(`boxes/${box}/commands`, { cmd: 'format_disk' })).status, 400, 'unknown commands refused');
      const cmd = (await capi(`boxes/${box}/commands`, { cmd: 'update', args: { version: '0.6.0' } })).body;
      assert(cmd.id);
      await app.link.tick(true); await sleep(800); await app.link.tick(true);
      const done = (await capi(`boxes/${box}/commands`)).body.find(c => c.id === cmd.id);
      assert(done && done.ok, JSON.stringify(done));
      assert(/^edge-update apply 0.6.0$/m.test(calls.log()));
      const sysc = (await capi(`boxes/${box}/commands`, { cmd: 'system' })).body;
      await app.link.tick(true); await sleep(800); await app.link.tick(true);
      const sysr = (await capi(`boxes/${box}/commands`)).body.find(c => c.id === sysc.id);
      assert(sysr && sysr.ok && sysr.result.board === 'rpi', JSON.stringify(sysr));
      // the page carries the System tab and the setting-up card
      const html = await (await fetch(`${B}/`)).text();
      assert(html.includes('data-tab="system"') && html.includes('id="steps-card"') && html.includes('id="net-form"') && html.includes('id="install-card"'));
    } finally {
      await app.stop().catch(() => {});
      await cloud.stop().catch(() => {});
      delete process.env.HEAPY_EDGE_TOOLS; delete process.env.HEAPY_EDGE_SUDO; delete process.env.HEAPY_EDGE_BOARD;
    }
  });
}

if (require.main === module) {
  let failed = 0;
  run(async (name, fn) => { try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.stack}`); } })
    .then(() => { console.log(failed ? `${failed} failed` : 'all passed'); process.exit(failed ? 1 : 0); })
    .catch(e => { console.error(e); process.exit(1); });
}
module.exports = { run };
