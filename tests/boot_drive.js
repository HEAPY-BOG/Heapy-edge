'use strict';
// Drives a booted HEAPY Edge image through its setup page and then SSH, the way a person
// would on day one. Started by tests/boot_check.sh with BOOT_URL and BOOT_SSH_PORT set.
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const URL_ = process.env.BOOT_URL || 'http://127.0.0.1:18770';
const SSH_PORT = process.env.BOOT_SSH_PORT || '12222';
const SSH_HOST = process.env.BOOT_SSH_HOST || '127.0.0.1';
const MODE = process.env.BOOT_MODE || 'qemu';
const REL = process.env.BOOT_REL || '';
const SIG = process.env.BOOT_SIG === '1';
const PHASE = process.env.BOOT_PHASE || 'first';        // 'installed': the box started from the drive it installed itself on
const INSTALL = process.env.BOOT_INSTALL || '';         // a second, empty drive to install to (qemu)
const PW = 'boot-check-password-1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '';
async function api(p, body) {
  const r = await fetch(`${URL_}/api/${p}`, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', 'x-edge': '1', cookie }, body: JSON.stringify(body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
function ssh(cmd) {
  const r = spawnSync('sshpass', ['-p', PW, 'ssh', '-p', SSH_PORT, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=20', '-o', 'LogLevel=ERROR', `edgeadmin@${SSH_HOST}`, cmd], { encoding: 'utf8', timeout: 300000 });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const sudo = cmd => ssh(`echo '${PW}' | sudo -S -p '' ${cmd} 2>&1`);
let failed = 0;
async function check(name, fn) { try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); } }

async function installed() {
  await check('installed drive: the box starts from it alone, keeps its password and settings, and the file system fills the drive', async () => {
    const s = await api('session'); assert.strictEqual(s.body.needs_password, false, 'password kept');
    const l = await api('login', { password: PW }); assert.strictEqual(l.status, 200);
    const st = await api('status'); assert.strictEqual(st.body.system.image, true);
    const sys = await api('system'); assert(/^heapy-edge-[0-9a-f]{6}$/.test(sys.body.info.hostname), `name ${sys.body.info.hostname}`);
    assert.strictEqual(sys.body.info.install && sys.body.info.install.phase, undefined, 'no install record carried over');
    const r = await api('system', { action: 'ssh', on: true, password: PW }); assert.strictEqual(r.body.ssh, true, JSON.stringify(r.body));
    await sleep(3000);
    let w; for (let i = 0; i < 10; i++) { w = ssh('echo hello'); if (w.out === 'hello') break; await sleep(3000); }
    assert.strictEqual(w.out, 'hello', `ssh: ${w.err}`);
    const disks = ssh('lsblk -d -n -o NAME,TYPE | grep -c disk').out; assert.strictEqual(disks, '1', 'only the installed drive is attached');
    const size = Number(ssh('df -BM --output=size / | tail -1').out.replace(/\D/g, '')); assert(size > 5000 && size < 6200, `root is ${size} MB on a 6 GB drive`);
    assert.strictEqual(sudo('bash -c "test -f /var/lib/heapy-edge/.firstboot-done && echo yes"').out, 'yes', 'first boot ran on the new drive');
    assert.strictEqual(sudo('systemctl is-active heapy-edge nftables').out.split('\n').filter(x => x === 'active').length, 2, 'service and firewall running');
    const failedUnits = sudo('systemctl --failed --no-legend --plain').out.trim(); assert.strictEqual(failedUnits, '', `failed units: ${failedUnits}`);
    console.log(`       ${ssh('systemd-analyze 2>/dev/null | head -1').out}`);
  });
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
}

(async () => {
  if (PHASE === 'installed') return installed();
  await check('setup page: first visit asks for a password; status says it is an image', async () => {
    const s = await api('session'); assert.strictEqual(s.body.needs_password, true);
    const r = await api('setup-password', { password: PW }); assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const st = await api('status'); assert.strictEqual(st.body.system.image, true, 'system control available');
    assert(st.body.system.board, 'board named');
    console.log(`       box ${st.body.host} · ${st.body.system.board} · v${st.body.version}`);
  });
  let info;
  await check('System page: first boot named the box, firewall on, network up with an address', async () => {
    const sys = await api('system'); assert.strictEqual(sys.body.available, true);
    info = sys.body.info; const net = sys.body.net;
    assert(!info.error, info.error); assert(!net.error, net.error);
    assert(/^heapy-edge-[0-9a-f]{6}$/.test(info.hostname), `hostname ${info.hostname}`);
    assert.strictEqual(info.firewall, true, 'nftables active');
    assert.strictEqual(info.ssh, false, 'SSH off by default');
    assert.strictEqual(net.bas.method, 'dhcp');
    // a container has a veth, not a wired port: the wired-port check is for a booted machine
    const eth = (net.ifaces || []).find(i => i.type === 'ethernet' && i.addresses && i.addresses.length);
    if (MODE === 'qemu') assert(eth, `an ethernet interface with an address: ${JSON.stringify(net.ifaces)}`);
    // the test disk is 8 GB: first boot must have grown the file system to fill it
    if (MODE === 'qemu') assert(info.disk.total > 6e9, `root file system grown to the disk (${Math.round(info.disk.total / 1e9)} GB)`);
    console.log(`       ${info.hostname} · ${eth ? `${eth.iface} ${eth.addresses.join(' ')}` : 'container network'} · disk free ${Math.round(info.disk.free / 1e9)} GB · temp ${info.temp_c}`);
  });
  await check('setting-up card: password done, network not yet, not paired, no devices', async () => {
    const st = await api('status');
    assert.strictEqual(st.body.system.network_set, false); assert.strictEqual(st.body.link.paired, false);
  });
  await check('network scan runs on the box (its own subnet)', async () => {
    const r = await api('netscan', {}); assert.strictEqual(r.body.started, true);
    let n; for (let i = 0; i < 120; i++) { await sleep(5000); n = await api('netscan'); if (!n.body.state.running) break; }
    assert.strictEqual(n.body.state.running, false, 'scan finished');
    assert(!n.body.state.last_error, n.body.state.last_error);
    console.log(`       scanned ${n.body.state.last_result.subnets.join(', ')}: ${n.body.state.last_result.hosts} hosts`);
  });
  await check('SSH turned on from the page; edgeadmin can sign in; sudo asks for a password', async () => {
    const r = await api('system', { action: 'ssh', on: true, password: PW }); assert.strictEqual(r.body.ssh, true, JSON.stringify(r.body));
    await sleep(3000);
    let w; for (let i = 0; i < 10; i++) { w = ssh('echo hello'); if (w.out === 'hello') break; await sleep(3000); }
    if (w.out !== 'hello') {
      const v = spawnSync('sshpass', ['-p', PW, 'ssh', '-v', '-p', SSH_PORT, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=20', `edgeadmin@${SSH_HOST}`, 'echo hello'], { encoding: 'utf8', timeout: 60000 });
      console.log(String(v.stderr || '').split('\n').slice(-14).map(l => '       | ' + l.slice(0, 200)).join('\n'));
      if (MODE === 'nspawn') for (const c of [['systemctl', '-M', 'edge', '--no-pager', 'status', 'ssh', 'ssh.socket'], ['journalctl', '-M', 'edge', '--no-pager', '-n', '30', '-u', 'ssh', '-t', 'sshd', '-t', 'sshd-session'], ['bash', '-c', 'ls -la /tmp/heapy-edge-boot/root/run/nologin /tmp/heapy-edge-boot/root/etc/nologin 2>&1; grep -h . /tmp/heapy-edge-boot/root/etc/ssh/sshd_config.d/*.conf | head -20; systemctl -M edge --no-pager list-jobs | head -20']]) {
        const r = spawnSync(c[0], c.slice(1), { encoding: 'utf8', timeout: 30000 });
        console.log((String(r.stdout || '') + String(r.stderr || '')).split('\n').slice(-30).map(l => '       | ' + l.slice(0, 200)).join('\n'));
      }
    }
    assert.strictEqual(w.out, 'hello', `ssh: ${w.err}`);
    const nopw = ssh('sudo -n true 2>&1 || echo NEEDS-PASSWORD'); assert(/NEEDS-PASSWORD|password/.test(nopw.out));
  });
  await check('inside: services running as user edge, the three helpers are all sudo allows the service, current release linked', async () => {
    const u = sudo('systemctl is-active heapy-edge nftables NetworkManager avahi-daemon ssh');
    assert(/^active\nactive\nactive\nactive\nactive$/m.test(u.out), `units: ${u.out}`);
    const who = sudo("ps -o user= -p $(systemctl show -p MainPID --value heapy-edge)"); assert.strictEqual(who.out.split('\n').pop().trim(), 'edge');
    const sl = sudo('sudo -l -U edge'); assert(/edge-net, .*edge-sys, .*edge-update/.test(sl.out), sl.out);
    assert(!/ALL\) ALL/.test(sl.out.split('User edge').pop() || ''), 'edge has no blanket sudo');
    const cur = sudo('readlink /opt/heapy-edge/current'); assert(/^releases\/\d+\.\d+\.\d+/.test(cur.out.split('\n').pop()), cur.out);
    const ver = sudo('cat /etc/heapy-edge/version /etc/heapy-edge/board.env'); assert(/HEAPY_EDGE_HARDWARE=/.test(ver.out));
    const keys = sudo('ls /etc/ssh/ssh_host_ed25519_key /var/lib/heapy-edge/.firstboot-done'); assert.strictEqual(keys.code, 0, keys.out);
  });
  await check('inside: firewall drops forward, allows out only 443/53/123 to the internet', async () => {
    const r = sudo('nft list ruleset');
    assert(/table inet heapy_edge/.test(r.out), 'ruleset loaded');
    assert(/hook forward priority filter; policy drop/.test(r.out));
    assert(/hook output priority filter; policy drop/.test(r.out));
    assert(/tcp dport 443 accept/.test(r.out) && /udp dport 123 accept/.test(r.out));
    const blocked = ssh('curl -s -o /dev/null -w "%{http_code}" --max-time 8 http://1.1.1.1/ || echo BLOCKED'); assert(/BLOCKED|000/.test(blocked.out), `plain http to the internet: ${blocked.out}`);
    const ok = ssh('curl -s -o /dev/null -w "%{http_code}" --max-time 20 https://api.github.com/ || echo FAIL'); assert(/^[2-4]\d\d$/.test(ok.out.trim()), `https to the internet: ${ok.out}`);
  });
  await check('updater: check reads the release list; status is a JSON file; rollback refuses with no previous release', async () => {
    const c = sudo('edge-update check'); const j = JSON.parse(c.out.split('\n').pop()); assert(j.current, c.out);
    console.log(`       running ${j.current}, newest ${j.latest}, update available: ${j.update_available}`);
    const s = sudo('edge-update status'); JSON.parse(s.out.split('\n').pop());
    const rb = sudo('edge-update rollback'); assert(/no previous release/.test(rb.out), rb.out);
  });
  if (REL) {
    const envs = `EDGE_UPDATE_API=${REL}/api EDGE_UPDATE_DL=${REL}/dl EDGE_UPDATE_PUB=/nonexistent`;
    const signed = `EDGE_UPDATE_API=${REL}/api EDGE_UPDATE_DL=${REL}/dl EDGE_UPDATE_PUB=/tmp/test.pub`;
    let before;
    if (SIG) await check('update: with a release key on the box, an unsigned release is refused and nothing changes', async () => {
      const cur0 = sudo('readlink /opt/heapy-edge/current').out.split('\n').pop();
      assert.strictEqual(ssh(`curl -fsS -o /tmp/test.pub ${REL}/test.pub && echo got`).out, 'got');
      const a = sudo(`env ${signed} edge-update apply-now 9.9.7`); const r = JSON.parse(a.out.split('\n').pop());
      assert.strictEqual(r.ok, false); assert.strictEqual(r.error, 'signature', a.out);
      assert.strictEqual(sudo('readlink /opt/heapy-edge/current').out.split('\n').pop(), cur0, 'still on the shipped release');
      const s = JSON.parse(sudo('edge-update status').out.split('\n').pop()); assert.strictEqual(s.phase, 'verify');
    });
    await check('update: a new release installs, the box restarts on it and answers; the previous one is kept', async () => {
      before = JSON.parse(sudo('edge-update check').out.split('\n').pop()).current;
      const c = sudo(`env ${envs} edge-update check`); const j = JSON.parse(c.out.split('\n').pop());
      assert.strictEqual(j.latest, '9.9.9'); assert.strictEqual(j.update_available, true);
      // signed with the release key when the test has one: the signature is checked before install
      const a = sudo(`env ${SIG ? signed : envs} edge-update apply-now 9.9.9`); const r = JSON.parse(a.out.split('\n').pop());
      assert.strictEqual(r.ok, true, a.out); assert.strictEqual(r.version, '9.9.9');
      const cur = sudo('readlink /opt/heapy-edge/current; cat /etc/heapy-edge/version; cat /opt/heapy-edge/previous').out.split('\n').slice(-3);
      assert.strictEqual(cur[0], 'releases/9.9.9'); assert.strictEqual(cur[1], '9.9.9'); assert.strictEqual(cur[2], before);
      cookie = ''; const l = await api('login', { password: PW }); assert.strictEqual(l.status, 200);
      const st = await api('status'); assert.strictEqual(st.body.version, '9.9.9', 'the running program is the new release');
      const s = JSON.parse(sudo('edge-update status').out.split('\n').pop()); assert.strictEqual(s.result, 'ok');
    });
    await check('update: a broken release fails its health check and the box rolls back by itself', async () => {
      const a = sudo(`env ${envs} edge-update apply-now 9.9.8`); const r = JSON.parse(a.out.split('\n').pop());
      assert.strictEqual(r.ok, false); assert(/rolled back to 9.9.9/.test(r.error), a.out);
      const cur = sudo('readlink /opt/heapy-edge/current').out.split('\n').pop(); assert.strictEqual(cur, 'releases/9.9.9');
      const s = JSON.parse(sudo('edge-update status').out.split('\n').pop()); assert.strictEqual(s.result, 'fail'); assert.strictEqual(s.phase, 'rollback');
      await sleep(3000); cookie = ''; await api('login', { password: PW });
      const st = await api('status'); assert.strictEqual(st.body.version, '9.9.9', 'still on the good release');
    });
    await check('update: rollback returns to the release shipped in the image', async () => {
      const a = sudo('edge-update rollback'); const r = JSON.parse(a.out.split('\n').pop());
      assert.strictEqual(r.ok, true, a.out); assert.strictEqual(r.version, before);
      await sleep(2000); cookie = ''; await api('login', { password: PW });
      const st = await api('status'); assert.strictEqual(st.body.version, before);
      const left = sudo('ls /opt/heapy-edge/releases').out; assert(!/9\.9\.8/.test(left), 'the broken release was removed');
    });
  }
  await check('edge-net: a static address is validated before it is applied; hostname rule enforced', async () => {
    const bad = sudo(`bash -c "echo '{\\"method\\":\\"static\\",\\"address\\":\\"nonsense\\"}' | edge-net apply"`); assert.notStrictEqual(bad.code, 0, 'bad address refused');
    const badh = sudo('edge-net hostname Not_Valid'); assert(/letters, digits and dashes/.test(badh.out));
    const show = sudo('edge-net show'); const j = JSON.parse(show.out.split('\n').pop()); assert.strictEqual(j.bas.method, 'dhcp');
  });
  await check('SSH turned off again from the page', async () => {
    const r = await api('system', { action: 'ssh', on: false }); assert.strictEqual(r.body.ssh, false);
    await sleep(3000);
    const w = ssh('echo hello'); assert.notStrictEqual(w.out, 'hello', 'ssh refused once off');
  });
  if (MODE === 'qemu') {
    await check('reboot from the page: the box comes back with the same name and keeps its password', async () => {
      await api('system', { action: 'reboot' });
      await sleep(15000);
      let up = false; for (let i = 0; i < 120; i++) { try { const s = await fetch(`${URL_}/api/session`, { signal: AbortSignal.timeout(3000) }); if (s.ok) { up = true; break; } } catch { /* down */ } await sleep(5000); }
      assert(up, 'setup page back after reboot');
      cookie = '';
      const s = await api('session'); assert.strictEqual(s.body.needs_password, false, 'password kept');
      const l = await api('login', { password: PW }); assert.strictEqual(l.status, 200);
      const sys = await api('system'); assert.strictEqual(sys.body.info.hostname, info.hostname, 'same name after reboot');
      assert(sys.body.info.uptime_s < 600, 'it really rebooted');
    });
  }
  if (MODE === 'qemu' && INSTALL) {
    await check(`install to drive: ${INSTALL} (smaller than the stick) is written with only what is in use, quickly`, async () => {
      const bad = await api('system', { action: 'install', target: `${INSTALL}1` }); assert.strictEqual(bad.status, 400);
      const t0 = Date.now();
      const r = await api('system', { action: 'install', target: INSTALL }); assert.strictEqual(r.body.started, true, JSON.stringify(r.body));
      let inst = {}, sawProgress = false;
      for (let i = 0; i < 300; i++) {
        await sleep(2000);
        const sys = await api('system'); inst = (sys.body.info && sys.body.info.install) || {};
        if (/ of \d+ MB/.test(inst.message || '')) sawProgress = true;
        if (inst.phase === 'done') break;
      }
      if (inst.result !== 'ok') {   // say why: the installer writes every step to the journal
        await api('system', { action: 'ssh', on: true, password: PW }); await sleep(4000);
        console.log(sudo('journalctl -t heapy-edge-install --no-pager -n 40').out.split('\n').map(l => '       | ' + l.slice(0, 220)).join('\n'));
        console.log(sudo('bash -c "ps -eo pid,etimes,args | grep -E \'edge-install|sfdisk|mkfs|udevadm|[ ]dd |cp -ax|wipefs\' | grep -v grep; lsblk"').out.split('\n').map(l => '       | ' + l.slice(0, 220)).join('\n'));
      }
      assert.strictEqual(inst.result, 'ok', JSON.stringify(inst));
      const took = (Date.now() - t0) / 1000;
      console.log(`       ${inst.message} (seen from the page: ${took.toFixed(0)} s${sawProgress ? ', progress shown' : ''})`);
      assert(took < 300, `install took ${took.toFixed(0)} s`);
    });
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
