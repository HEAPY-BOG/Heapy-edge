'use strict';
// Drives a booted HEAPY Edge image through its setup page and then SSH, the way a person
// would on day one. Started by tests/boot_check.sh with BOOT_URL and BOOT_SSH_PORT set.
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const URL_ = process.env.BOOT_URL || 'http://127.0.0.1:18770';
const SSH_PORT = process.env.BOOT_SSH_PORT || '12222';
const MODE = process.env.BOOT_MODE || 'qemu';
const PW = 'boot-check-password-1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '';
async function api(p, body) {
  const r = await fetch(`${URL_}/api/${p}`, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', 'x-edge': '1', cookie }, body: JSON.stringify(body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
function ssh(cmd) {
  const r = spawnSync('sshpass', ['-p', PW, 'ssh', '-p', SSH_PORT, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=20', '-o', 'LogLevel=ERROR', 'edgeadmin@127.0.0.1', cmd], { encoding: 'utf8', timeout: 120000 });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const sudo = cmd => ssh(`echo '${PW}' | sudo -S -p '' ${cmd} 2>&1`);
let failed = 0;
async function check(name, fn) { try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); } }

(async () => {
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
    const eth = (net.ifaces || []).find(i => i.type === 'ethernet' && i.addresses && i.addresses.length);
    assert(eth, `an ethernet interface with an address: ${JSON.stringify(net.ifaces)}`);
    assert.strictEqual(net.bas.method, 'dhcp');
    console.log(`       ${info.hostname} · ${eth.iface} ${eth.addresses.join(' ')} · disk free ${Math.round(info.disk.free / 1e9)} GB · temp ${info.temp_c}`);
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
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
