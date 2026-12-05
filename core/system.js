'use strict';
// The box's own system: network address, hostname, SSH, update, reboot. On a HEAPY Edge
// image these go through the three root helpers (edge-net, edge-sys, edge-update) under
// sudo; anywhere else (Docker, a laptop, tests) they report "not available" and nothing
// is touched. HEAPY_EDGE_TOOLS names the folder the helpers live in (default /usr/local/sbin).
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

class System {
  constructor(app) {
    this.app = app;
    this.tools = process.env.HEAPY_EDGE_TOOLS || '/usr/local/sbin';
    this.sudo = process.env.HEAPY_EDGE_SUDO === '0' ? [] : ['sudo', '-n'];
  }
  available() { return fs.existsSync(path.join(this.tools, 'edge-sys')); }

  run(tool, args = [], input = null, timeout = 60000) {
    const bin = path.join(this.tools, tool);
    if (!this.available() || !fs.existsSync(bin)) return Promise.reject(Object.assign(new Error('not a HEAPY Edge image: system control is not available here'), { code: 'unavailable' }));
    const [cmd, ...pre] = this.sudo.length ? this.sudo : [bin];
    const argv = this.sudo.length ? [...pre, bin, ...args] : args;
    return new Promise((resolve, reject) => {
      const p = execFile(cmd, argv, { timeout, maxBuffer: 1e6 }, (err, out, errOut) => {
        let j = null;
        try { j = JSON.parse(String(out).trim().split('\n').pop()); } catch { /* not json */ }
        if (err) {
          let msg = (j && j.error) || String(errOut || '').trim() || err.message;
          try { msg = JSON.parse(String(errOut).trim()).error || msg; } catch { /* plain text */ }
          return reject(new Error(msg));
        }
        resolve(j || { ok: true, output: String(out).trim() });
      });
      if (input != null) { p.stdin.on('error', () => {}); p.stdin.end(input); }
    });
  }

  info() { return this.run('edge-sys', ['info']); }
  net() { return this.run('edge-net', ['show']); }
  async applyNet(req, who = 'setup page') {
    const r = await this.run('edge-net', ['apply'], JSON.stringify(req));
    this.app.store.setMeta('network_set', true);
    this.app.store.audit(who, 'network', `${req.method}${req.method === 'static' ? ' ' + req.address : ''}${req.hostname ? ', hostname ' + req.hostname : ''}`);
    this.app.log('info', `network: ${req.method} applied by ${who}`);
    return r;
  }
  async ssh(on, password, who = 'setup page') {
    const r = on ? await this.run('edge-sys', ['ssh', 'on'], String(password || '')) : await this.run('edge-sys', ['ssh', 'off']);
    this.app.store.audit(who, 'ssh', on ? 'enabled' : 'disabled');
    return r;
  }
  async reboot(who = 'setup page') { this.app.store.audit(who, 'reboot', ''); this.app.log('warn', `reboot by ${who}`); return this.run('edge-sys', ['reboot']); }
  async restart(who = 'setup page') { this.app.store.audit(who, 'restart', ''); return this.run('edge-sys', ['restart']); }
  updateCheck() { return this.run('edge-update', ['check'], null, 60000); }
  updateStatus() { return this.run('edge-update', ['status']); }
  async update(version = 'latest', who = 'setup page') {
    const v = String(version || 'latest');
    if (!/^(latest|v?\d+\.\d+\.\d+([.-][A-Za-z0-9]+)*)$/.test(v)) throw new Error('bad version');
    this.app.store.audit(who, 'update', v);
    this.app.log('warn', `update to ${v} started by ${who}`);
    return this.run('edge-update', ['apply', v]);
  }
  disks() { return this.run('edge-sys', ['disks']); }
  async install(target, who = 'setup page') {
    const t = String(target || '');
    if (!/^\/dev\/(sd[a-z]|nvme\d+n\d+|mmcblk\d+|vd[a-z])$/.test(t)) throw new Error('target must be a whole drive such as /dev/nvme0n1 or /dev/sda');
    this.app.store.audit(who, 'install', t);
    this.app.log('warn', `install to ${t} started by ${who}`);
    return this.run('edge-sys', ['install', t], null, 120000);
  }
  async rollback(who = 'setup page') { this.app.store.audit(who, 'rollback', ''); return this.run('edge-update', ['rollback']); }
}

module.exports = { System };
