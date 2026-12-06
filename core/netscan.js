'use strict';
// Network scan: what is on the BAS network, protocol by protocol, before any driver is
// set up. Sweeps the box's own subnets (or the ones given), asks every address the
// questions a BAS device would answer — a BACnet Who-Is, an SNMP sysDescr, a Modbus
// connect, HTTP for Niagara / oBIX / Haystack / web pages — and keeps what answered.
// Read only: nothing is written to any device. No raw sockets, so it runs as the
// service user; presence without a known service comes from the ARP table.
const net = require('node:net');
const dgram = require('node:dgram');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const fs = require('node:fs');

const TCP_PORTS = { 502: 'modbus', 80: 'http', 443: 'https', 8080: 'http-alt', 1911: 'niagara-fox', 4911: 'niagara-foxs', 22: 'ssh', 102: 's7', 20000: 'dnp3', 44818: 'ethernet-ip', 47808: 'bacnet-tcp' };
const MAX_HOSTS = 4096;

function ipToInt(ip) { return ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0; }
function intToIp(n) { return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'); }
function cidrHosts(cidr) {
  const [ip, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !(bits >= 8 && bits <= 32)) throw new Error(`bad subnet ${cidr}`);
  const base = ipToInt(ip) & (bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0);
  const size = 2 ** (32 - bits);
  const out = [];
  for (let i = (size > 2 ? 1 : 0); i < (size > 2 ? size - 1 : size); i++) out.push(intToIp(base + i));
  return out;
}
function ownSubnets() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs) {
      if (a.family !== 'IPv4' || a.internal || !a.cidr) continue;
      if (a.address.startsWith('10.255.77.')) continue; // the MS/TP router link inside the box
      const bits = Number(a.cidr.split('/')[1]);
      out.push({ iface: name, cidr: bits < 20 ? `${a.address}/20` : a.cidr, address: a.address, narrowed: bits < 20 });
    }
  }
  return out;
}

function tcpOpen(ip, port, ms) {
  return new Promise(resolve => {
    const s = net.connect({ host: ip, port });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, ms);
    s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.once('error', () => { clearTimeout(t); resolve(false); });
  });
}

// BACnet/IP: Who-Is as an original-unicast NPDU; the reply is an I-Am with the device instance.
function bacnetWhoIs() { return Buffer.from([0x81, 0x0a, 0x00, 0x0c, 0x01, 0x20, 0xff, 0xff, 0x00, 0xff, 0x10, 0x08]); }
function parseIAm(b) {
  // BVLC(4) NPDU(variable) APDU: 0x10 0x00 (unconfirmed I-Am) then object id tag 0xC4 + 4 bytes
  if (b.length < 6 || b[0] !== 0x81) return null;
  const i = b.indexOf(Buffer.from([0x10, 0x00, 0xc4]));
  if (i < 0 || b.length < i + 7) return null;
  const oid = b.readUInt32BE(i + 3);
  const type = oid >>> 22, inst = oid & 0x3fffff;
  if (type !== 8) return null;
  // vendor id is the last unsigned at the end: tag 0x21/0x22 + value
  let vendor = null;
  const last = b.length - 1;
  if (b[last - 1] === 0x21) vendor = b[last]; else if (b[last - 2] === 0x22) vendor = b.readUInt16BE(last - 1);
  return { instance: inst, vendor_id: vendor };
}
// SNMP v2c GetRequest sysDescr.0 with community "public"; the reply carries the text.
function snmpGet(community = 'public') {
  const c = Buffer.from(community, 'latin1');
  const oid = Buffer.from([0x06, 0x08, 0x2b, 0x06, 0x01, 0x02, 0x01, 0x01, 0x01, 0x00]);
  const vb = Buffer.concat([Buffer.from([0x30, oid.length + 2]), oid, Buffer.from([0x05, 0x00])]);
  const vbl = Buffer.concat([Buffer.from([0x30, vb.length]), vb]);
  const pdu = Buffer.concat([Buffer.from([0xa0, 13 + vbl.length, 0x02, 0x04, 0x6e, 0x65, 0x74, 0x73, 0x02, 0x01, 0x00, 0x02, 0x01, 0x00]), vbl]);
  const msg = Buffer.concat([Buffer.from([0x02, 0x01, 0x01, 0x04, c.length]), c, pdu]);
  return Buffer.concat([Buffer.from([0x30, msg.length]), msg]);
}
function parseSnmpDescr(b) {
  // find the OCTET STRING in the last varbind (after the sysDescr OID)
  const i = b.indexOf(Buffer.from([0x2b, 0x06, 0x01, 0x02, 0x01, 0x01, 0x01, 0x00]));
  if (i < 0) return null;
  let p = i + 8;
  if (b[p] !== 0x04) return null;
  let len = b[p + 1]; p += 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let k = 0; k < n; k++) len = (len << 8) + b[p + k]; p += n; }
  return b.slice(p, p + len).toString('latin1');
}

function udpAsk(ip, port, payload, ms) {
  return new Promise(resolve => {
    const s = dgram.createSocket('udp4');
    const t = setTimeout(() => { s.close(); resolve(null); }, ms);
    s.once('message', m => { clearTimeout(t); s.close(); resolve(m); });
    s.once('error', () => { clearTimeout(t); try { s.close(); } catch { /* closed */ } resolve(null); });
    s.send(payload, port, ip, err => { if (err) { clearTimeout(t); try { s.close(); } catch { /* closed */ } resolve(null); } });
  });
}

function httpPeek(ip, port, tls, pathName, ms) {
  return new Promise(resolve => {
    const mod = tls ? https : http;
    const req = mod.request({ host: ip, port, path: pathName, method: 'GET', timeout: ms, rejectUnauthorized: false, headers: { accept: 'text/html,application/xml,*/*', 'user-agent': 'HEAPY-Edge-scan' } }, res => {
      let body = '';
      res.setEncoding('latin1');
      res.on('data', c => { if (body.length < 8192) body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function arpTable() {
  const out = new Map();
  try {
    for (const line of fs.readFileSync('/proc/net/arp', 'utf8').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length >= 4 && f[3] !== '00:00:00:00:00:00') out.set(f[0], f[3]);
    }
  } catch { /* not linux */ }
  return out;
}

// What a host most likely is, from what answered.
function guess(h) {
  const s = h.services;
  if (s.bacnet) return { kind: 'bacnet', text: `BACnet device ${s.bacnet.instance}${s.bacnet.vendor_id != null ? ` (vendor ${s.bacnet.vendor_id})` : ''}` };
  if (s.niagara) return { kind: 'obix', text: 'Niagara station (oBIX or Haystack through its web service)' };
  if (s.obix) return { kind: 'obix', text: 'oBIX server' };
  if (s.haystack) return { kind: 'haystack', text: 'Haystack server' };
  if (s.modbus) return { kind: 'modbus', text: 'Modbus TCP device or gateway' };
  if (s.snmp) return { kind: 'snmp', text: `SNMP: ${s.snmp.descr.slice(0, 60)}` };
  if (s.web) return { kind: 'web', text: `Web page${s.web.title ? `: ${s.web.title.slice(0, 50)}` : ''}${s.web.server ? ` (${s.web.server.slice(0, 30)})` : ''}` };
  const names = Object.keys(s).filter(k => k !== 'tcp');
  if (s.tcp && s.tcp.length) return { kind: 'other', text: `Open: ${s.tcp.map(p => `${p} ${TCP_PORTS[p] || ''}`.trim()).join(', ')}` };
  return { kind: 'present', text: names.length ? names.join(', ') : 'Present (answers ARP), no known service' };
}

class NetScan {
  constructor({ store, log, settings }) {
    Object.assign(this, { store, log, settings });
    this.state = { running: false, progress: null, last_start: null, last_end: null, last_result: null, last_error: null, subnets: [] };
  }

  async probeHost(ip, t) {
    const h = { ip, services: {} };
    const open = [];
    await Promise.all(Object.keys(TCP_PORTS).map(async p => { if (await tcpOpen(ip, Number(p), t.tcp)) open.push(Number(p)); }));
    if (open.length) h.services.tcp = open.sort((a, b) => a - b);
    const [iam, snmp] = await Promise.all([
      udpAsk(ip, 47808, bacnetWhoIs(), t.udp).then(b => b && parseIAm(b)),
      udpAsk(ip, 161, snmpGet(t.community), t.udp).then(b => b && parseSnmpDescr(b)),
    ]);
    if (iam) h.services.bacnet = iam;
    if (snmp) h.services.snmp = { descr: snmp };
    if (open.includes(502)) h.services.modbus = { port: 502 };
    const webPorts = [[80, false], [443, true], [8080, false]].filter(([p]) => open.includes(p));
    for (const [port, tls] of webPorts) {
      const r = await httpPeek(ip, port, tls, '/', t.http);
      if (!r) continue;
      const server = String(r.headers.server || '');
      const title = (/<title[^>]*>([^<]{0,120})/i.exec(r.body) || [])[1];
      h.services.web = h.services.web || { port, tls, server, title: title ? title.trim() : '' };
      if (/niagara/i.test(server) || /niagara/i.test(r.body) || open.includes(1911) || open.includes(4911)) h.services.niagara = { port, tls };
      const ob = await httpPeek(ip, port, tls, '/obix/', t.http);
      if (ob && (ob.status === 200 && /obix/i.test(ob.body) || ob.status === 401 && /obix/i.test(String(ob.headers['www-authenticate'] || '') + ob.body))) h.services.obix = { port, tls, login: ob.status === 401 };
      const hs = await httpPeek(ip, port, tls, '/api/about', t.http);
      if (hs && (hs.status === 200 && /haystack|"vers"|ver:/i.test(hs.body) || hs.status === 401 && /scram|bearer|haystack/i.test(String(hs.headers['www-authenticate'] || '')))) h.services.haystack = { port, tls, login: hs.status === 401 };
      break;
    }
    if (open.includes(1911) || open.includes(4911)) h.services.niagara = h.services.niagara || { fox: true };
    return h;
  }

  // One socket asks every address the same question and files the answers by who sent them:
  // a whole /24 is asked in well under a second instead of one socket and one wait per host.
  udpSweep(hosts, port, payload, parse, waitMs, perSecond = 1500) {
    return new Promise(resolve => {
      const got = new Map(); const want = new Set(hosts);
      const s = dgram.createSocket('udp4');
      let done = false;
      const finish = () => { if (done) return; done = true; try { s.close(); } catch { /* closed */ } resolve(got); };
      s.on('error', finish);
      s.on('message', (m, r) => { if (want.has(r.address) && !got.has(r.address)) { const v = parse(m); if (v) got.set(r.address, v); } });
      s.bind(0, () => {
        let i = 0;
        const step = Math.max(1, Math.round(perSecond / 50));
        const t = setInterval(() => {
          for (let k = 0; k < step && i < hosts.length; k++) s.send(payload, port, hosts[i++], () => {});
          if (i >= hosts.length) { clearInterval(t); setTimeout(finish, waitMs); }
        }, 20);
      });
    });
  }

  async run(opts = {}) {
    if (this.state.running) return { already: true };
    const t = { tcp: opts.tcp_ms || 500, udp: opts.udp_ms || 1200, http: opts.http_ms || 2500, community: opts.community || 'public' };
    const own = ownSubnets();
    const subnets = (opts.subnets && opts.subnets.length ? opts.subnets.map(c => ({ cidr: c, iface: null })) : own);
    const hosts = []; const onLink = new Set();
    for (const s of subnets) {
      // addresses on the box's own wire answer ARP when alive, so the dead ones can be skipped after the first sweep
      const local = own.some(o => o.cidr === s.cidr || (o.address && cidrHosts(s.cidr).length <= 4096 && cidrHosts(s.cidr).includes(o.address)));
      for (const ip of cidrHosts(s.cidr)) { if (hosts.length >= MAX_HOSTS) break; hosts.push(ip); if (local) onLink.add(ip); }
    }
    if (!hosts.length) throw new Error('no subnet to scan (the box has no IPv4 address)');
    const t0 = Date.now();
    this.state = { ...this.state, running: true, progress: { done: 0, total: hosts.length }, last_start: t0, last_error: null, subnets: subnets.map(s => s.cidr) };
    this.log('info', `network scan: ${hosts.length} addresses in ${subnets.map(s => s.cidr).join(', ')}`);
    try {
      // 1. BACnet and SNMP: every address asked at once over two sockets
      const [bac, snmp] = await Promise.all([
        this.udpSweep(hosts, 47808, bacnetWhoIs(), parseIAm, t.udp),
        this.udpSweep(hosts, 161, snmpGet(t.community), parseSnmpDescr, t.udp),
      ]);
      // devices the BACnet driver already knows answer I-Am as a broadcast to port 47808, which this sweep's
      // socket does not hear: take them from the device list so they are named here too
      if (typeof this.store.devices === 'function') {
        for (const d of this.store.devices()) {
          const m = /^(\d+\.\d+\.\d+\.\d+)/.exec(String(d.route || '')); const inst = /^bacnet:\/\/(\d+)$/.exec(String(d.key || ''));
          if (m && inst && !bac.has(m[1]) && hosts.includes(m[1])) bac.set(m[1], { instance: Number(inst[1]), vendor_id: null, known: true });
        }
      }
      // 2. who is alive: on the box's own wire only addresses that answered ARP or a question go on
      let arp = arpTable();
      const alive = hosts.filter(ip => !onLink.has(ip) || arp.has(ip) || bac.has(ip) || snmp.has(ip));
      this.state.progress = { done: hosts.length - alive.length, total: hosts.length };
      // 3. TCP ports of the live addresses, many at once
      const ports = Object.keys(TCP_PORTS).map(Number);
      const open = new Map();
      const jobs = []; for (const ip of alive) for (const p of ports) jobs.push([ip, p]);
      let j = 0; const left = new Map(alive.map(ip => [ip, ports.length]));
      const tcpWorker = async () => {
        while (j < jobs.length) {
          const [ip, p] = jobs[j++];
          if (await tcpOpen(ip, p, t.tcp)) { if (!open.has(ip)) open.set(ip, []); open.get(ip).push(p); }
          left.set(ip, left.get(ip) - 1); if (left.get(ip) === 0) this.state.progress.done++;
        }
      };
      await Promise.all(Array.from({ length: Math.min(opts.concurrency || 256, jobs.length || 1) }, tcpWorker));
      // 4. what the web ports are (Niagara, oBIX, Haystack, a plain page)
      const found = [];
      const webQueue = [];
      for (const ip of alive) {
        const h = { ip, services: {} };
        const o = (open.get(ip) || []).sort((a, b) => a - b);
        if (o.length) h.services.tcp = o;
        if (bac.has(ip)) h.services.bacnet = bac.get(ip);
        if (snmp.has(ip)) h.services.snmp = { descr: snmp.get(ip) };
        if (o.includes(502)) h.services.modbus = { port: 502 };
        if (o.includes(1911) || o.includes(4911)) h.services.niagara = { fox: true };
        if (o.some(p => p === 80 || p === 443 || p === 8080)) webQueue.push(h);
        if (Object.keys(h.services).length) found.push(h);
      }
      let w = 0;
      const webWorker = async () => { while (w < webQueue.length) { const h = webQueue[w++]; try { await this.peekWeb(h, t); } catch { /* left as an open port */ } } };
      await Promise.all(Array.from({ length: Math.min(24, webQueue.length || 1) }, webWorker));
      arp = arpTable();
      const seen = new Set(found.map(h => h.ip));
      for (const [ip, mac] of arp) if (hosts.includes(ip) && !seen.has(ip)) found.push({ ip, mac, services: {} });
      const now = Date.now();
      const rows = found.map(h => { const g = guess(h); return { ip: h.ip, mac: h.mac || arp.get(h.ip) || null, services: h.services, kind: g.kind, text: g.text, seen: now }; });
      rows.sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
      this.store.replaceHosts(rows, now);
      this.state.last_result = { hosts: rows.length, by_kind: rows.reduce((m, r) => { m[r.kind] = (m[r.kind] || 0) + 1; return m; }, {}), subnets: subnets.map(s => s.cidr), narrowed: subnets.some(s => s.narrowed), took_ms: now - t0 };
      this.log('info', `network scan: ${rows.length} hosts in ${((now - t0) / 1000).toFixed(1)} s (${Object.entries(this.state.last_result.by_kind).map(([k, n]) => `${n} ${k}`).join(', ')})`);
      return this.state.last_result;
    } catch (e) {
      this.state.last_error = e.message;
      this.log('error', `network scan: ${e.message}`);
      throw e;
    } finally {
      this.state.running = false; this.state.last_end = Date.now(); this.state.progress = null;
    }
  }

  // Looks at a host's web port: server header and title, then the oBIX and Haystack doors.
  async peekWeb(h, t) {
    const o = h.services.tcp || [];
    for (const [port, tls] of [[80, false], [443, true], [8080, false]].filter(([p]) => o.includes(p))) {
      const r = await httpPeek(h.ip, port, tls, '/', t.http);
      if (!r) continue;
      const server = String(r.headers.server || '');
      const title = (/<title[^>]*>([^<]{0,120})/i.exec(r.body) || [])[1];
      h.services.web = { port, tls, server, title: title ? title.trim() : '' };
      if (/niagara/i.test(server) || /niagara/i.test(r.body) || o.includes(1911) || o.includes(4911)) h.services.niagara = { port, tls };
      const [ob, hs] = await Promise.all([httpPeek(h.ip, port, tls, '/obix/', t.http), httpPeek(h.ip, port, tls, '/api/about', t.http)]);
      if (ob && (ob.status === 200 && /obix/i.test(ob.body) || ob.status === 401 && /obix/i.test(String(ob.headers['www-authenticate'] || '') + ob.body))) h.services.obix = { port, tls, login: ob.status === 401 };
      if (hs && (hs.status === 200 && /haystack|"vers"|ver:/i.test(hs.body) || hs.status === 401 && /scram|bearer|haystack/i.test(String(hs.headers['www-authenticate'] || '')))) h.services.haystack = { port, tls, login: hs.status === 401 };
      break;
    }
  }
}

module.exports = { NetScan, cidrHosts, ownSubnets, parseIAm, parseSnmpDescr, snmpGet, bacnetWhoIs, guess, TCP_PORTS };
