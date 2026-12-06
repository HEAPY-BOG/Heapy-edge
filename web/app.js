'use strict';
(() => {
  const $ = s => document.querySelector(s);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ago = t => {
    if (!t) return '—';
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`; return new Date(t).toLocaleString();
  };
  const ivText = s => s >= 3600 ? `${s / 3600} h` : s >= 60 ? `${s / 60} min` : `${s} s`;

  async function api(path, body) {
    const opt = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-edge': '1' }, body: JSON.stringify(body) };
    const r = await fetch('/api/' + path, opt);
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && path !== 'login') { showLogin(); throw new Error('signed out'); }
    if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
    return j;
  }

  // ---- sign in ----
  let setupMode = false;
  async function boot() {
    const s = await api('session');
    if (s.authed) return showMain();
    showLogin(s.needs_password);
  }
  function showLogin(needs) {
    $('#main').hidden = true; $('#login').hidden = false;
    if (needs !== undefined) setupMode = needs;
    $('#login-title').textContent = setupMode ? 'Set a password' : 'Sign in';
    $('#login-help').textContent = setupMode ? 'First start: choose a password for this setup page (at least 10 characters).' : 'Enter the setup page password for this box.';
    $('#pw2').hidden = $('#pw2-label').hidden = !setupMode;
    $('#login-btn').textContent = setupMode ? 'Set password' : 'Sign in';
  }
  $('#login-form').addEventListener('submit', async e => {
    e.preventDefault();
    $('#login-err').textContent = '';
    try {
      if (setupMode) {
        if ($('#pw').value !== $('#pw2').value) throw new Error('The two passwords are different.');
        await api('setup-password', { password: $('#pw').value });
      } else await api('login', { password: $('#pw').value });
      $('#pw').value = $('#pw2').value = '';
      showMain();
    } catch (err) { $('#login-err').textContent = err.message; }
  });
  $('#logout').addEventListener('click', async () => { await api('logout', {}); showLogin(false); });

  // ---- tabs ----
  let tab = 'status';
  try { tab = localStorage.getItem('edge.tab') || 'status'; } catch { /* no storage */ }
  let settingsShown = false;
  function setTab(t) {
    tab = t;
    settingsShown = false;
    try { localStorage.setItem('edge.tab', t); } catch { /* no storage */ }
    document.querySelectorAll('.hp-tab').forEach(b => b.classList.toggle('is-active', b.dataset.tab === t));
    document.querySelectorAll('[data-page]').forEach(p => { p.hidden = p.dataset.page !== t; });
    refresh();
  }
  $('#tabs').addEventListener('click', e => { const b = e.target.closest('.hp-tab'); if (b) setTab(b.dataset.tab); });

  let timer;
  function showMain() {
    $('#login').hidden = true; $('#main').hidden = false;
    setTab(tab);
    clearInterval(timer);
    timer = setInterval(() => { if (['status', 'devices', 'log', 'network'].includes(tab)) refresh(); }, 5000);
  }

  // The status and the tab's own data are asked for together, and a table is rebuilt only when
  // what it shows has changed, so the 5-second refresh costs nothing when the site is quiet.
  const drawn = {};
  const changed = (k, data) => { const j = JSON.stringify(data); if (drawn[k] === j) return false; drawn[k] = j; return true; };
  async function refresh() {
    try {
      const stP = api('status');
      const jobs = [stP.then(st => { renderMeta(st); if (tab === 'status') renderStatus(st); if (tab === 'connect') renderConnect(st); })];
      if (tab === 'devices') jobs.push(renderDevices());
      if (tab === 'points') jobs.push(renderPoints());
      if (tab === 'network') jobs.push(renderNetwork());
      if (tab === 'settings' && !settingsShown) { settingsShown = true; jobs.push(renderSettings().then(renderConn).then(renderAssist)); }
      if (tab === 'system' && !settingsShown) { settingsShown = true; jobs.push(renderSystem()); }
      if (tab === 'log') jobs.push(renderLog());
      await Promise.all(jobs);
    } catch (e) { if (e.message !== 'signed out') console.error(e); }
  }

  function renderMeta(st) {
    const l = st.link;
    $('#tab-system').hidden = !(st.system && st.system.image);
    $('#meta').innerHTML = `
      <div class="hp-meta"><span class="hp-label">Box</span><span class="hp-num">${esc(st.name)}</span></div>
      <div class="hp-meta"><span class="hp-label">Connected to HEAPY</span><span class="hp-num">${l.paired ? esc(l.site || l.box_id) : 'Not yet'}</span></div>
      <div class="hp-meta"><span class="hp-label">Version</span><span class="hp-num">${esc(st.version)}</span></div>`;
    $('#foot').textContent = `${st.host} · up ${Math.round(st.health.uptime_s / 3600)} h`;
  }

  // ---- setting-up steps (shown until the box is connected and has found devices) ----
  let stepsHidden = false;
  try { stepsHidden = localStorage.getItem('edge.steps') === 'hide'; } catch { /* no storage */ }
  $('#steps-hide').addEventListener('click', () => { stepsHidden = true; try { localStorage.setItem('edge.steps', 'hide'); } catch { /* no storage */ } $('#steps-card').hidden = true; });
  function renderSteps(st) {
    const h = st.health, l = st.link;
    const done = { password: true, network: !st.system.image || !!st.system.network_set, connect: l.paired, scan: h.devices > 0 };
    const all = done.connect && done.scan;
    $('#steps-card').hidden = stepsHidden || all;
    if ($('#steps-card').hidden) return;
    const li = (ok, text, tabName) => `<li class="${ok ? 'done' : ''}">${text}${ok ? ' <span class="hp-tag hp-tag--pass">done</span>' : tabName ? ` <a href="#" data-go="${tabName}">Open</a>` : ''}</li>`;
    $('#steps').innerHTML =
      li(done.password, 'Set the setup page password.') +
      (st.system.image ? li(done.network, 'Give the box its network address (DHCP is fine for most sites).', 'system') : '') +
      li(done.connect, 'Connect the box to HEAPY Edge Cloud with a pairing code.', 'connect') +
      li(done.scan, 'Scan the BAS network. Devices and points appear within a few minutes.', 'status');
    $('#steps').querySelectorAll('[data-go]').forEach(a => a.addEventListener('click', e => { e.preventDefault(); setTab(a.dataset.go); }));
  }

  function renderStatus(st) {
    renderSteps(st);
    const h = st.health;
    const k = (v, label, sub, cls = '') => `<div class="hp-kpi ${cls}"><div class="hp-kpi__value">${esc(v)}</div><span class="hp-label">${label}</span><div class="hp-kpi__sub">${sub}</div></div>`;
    $('#kpis').innerHTML =
      k(h.devices, 'Devices', `${h.devices_offline} not answering`, h.devices_offline ? 'hp-kpi--high' : 'hp-kpi--accent') +
      k(h.selected, 'Points trended', `of ${h.points} found`) +
      k(h.late_points, 'Late points', 'missed 2 or more readings', h.late_points ? 'hp-kpi--high' : 'hp-kpi--pass') +
      k(h.backlog_samples ?? '—', 'Waiting to send', h.oldest_unsent_ms ? `oldest ${ago(h.oldest_unsent_ms)}` : 'nothing waiting') +
      k(`${h.buffer_mb} MB`, 'Buffer', h.disk_free_mb != null ? `${Math.round(h.disk_free_mb / 1024)} GB free` : '');
    const sc = st.scan;
    const r = sc.last_result;
    $('#scan-box').innerHTML = `<dl class="kv">
      <dt>Now</dt><dd>${sc.running ? `${esc(sc.phase)}${sc.progress ? ` ${sc.progress.done}/${sc.progress.of} ${esc(sc.progress.device || '')}` : ''}` : 'idle'}</dd>
      <dt>Last scan</dt><dd>${ago(sc.last_end)}</dd>
      ${r ? `<dt>Found</dt><dd>${r.devices} devices (${r.new_devices} new), ${r.points_new} new points, ${r.points_missing} gone</dd>` : ''}
      ${sc.last_error ? `<dt>Problem</dt><dd>${esc(sc.last_error)}</dd>` : ''}
      <dt>Reads</dt><dd>${st.poll.reads} (${st.poll.read_errors} failed), ${st.poll.samples} values</dd>
      <dt>Drivers</dt><dd>${Object.entries(st.drivers).map(([n, d]) => `${esc(n)} ${d.ready ? 'ready' : 'not running'}`).join(', ') || 'none'}</dd></dl>`;
    $('#scan-now').disabled = sc.running;
    $('#send-box').innerHTML = Object.entries(st.destinations).map(([n, d]) => `<dl class="kv">
      <dt>${esc(n)}</dt><dd>${d.enabled ? 'on' : 'off'}${d.url ? ' · ' + esc(d.url) : ''}</dd>
      ${d.enabled ? `<dt>Last sent</dt><dd>${ago(d.last_ok)}</dd><dt>Waiting</dt><dd>${d.backlog} values</dd>${d.last_error ? `<dt>Problem</dt><dd>${esc(d.last_error)}</dd>` : ''}` : ''}</dl>`).join('<hr>');
  }
  $('#scan-now').addEventListener('click', async () => { try { await api('scan', {}); refresh(); } catch (e) { alertBox(e.message); } });

  let devices = [];
  async function renderDevices() {
    devices = await api('devices');
    drawDevices();
  }
  function drawDevices() {
    const f = $('#dev-filter').value.toLowerCase();
    if (!changed('devices', [devices, f])) return;
    $('#dev-rows').innerHTML = devices.filter(d => !f || `${d.name} ${d.key} ${d.vendor} ${d.model} ${d.route}`.toLowerCase().includes(f)).map(d => `<tr>
      <td><span class="dot ${d.points ? esc(d.status) : ''}"></span>${d.points ? esc(d.status) : 'no points'}</td><td>${esc(d.label || d.name)}${d.label ? ` <span class="hp-muted small">(${esc(d.name)})</span>` : ''}</td><td class="mono">${esc(d.key)}</td><td class="mono">${esc(d.route)}</td>
      <td>${esc([d.vendor, d.model].filter(Boolean).join(' · '))}</td><td class="num">${d.points}</td><td class="num">${d.selected || 0}</td><td>${esc(d.last_error || '')}</td></tr>`).join('') ||
      '<tr><td colspan="8" class="hp-empty">No devices yet. Check the BAS port address in Settings, then Scan now.</td></tr>';
  }
  $('#dev-filter').addEventListener('input', drawDevices);   // filtering is local: no request per keystroke

  let points = [];
  async function renderPoints() {
    if (!devices.length) devices = await api('devices');
    const sel = $('#pt-device');
    const cur = sel.value;
    sel.innerHTML = devices.map(d => `<option value="${d.id}">${esc(d.name)} (${d.points})</option>`).join('');
    if (cur) sel.value = cur;
    if (!sel.value) { $('#pt-rows').innerHTML = '<tr><td colspan="8" class="hp-empty">No devices yet.</td></tr>'; return; }
    points = await api('points?device=' + sel.value);
    drawPoints();
  }
  function shownPoints() {
    const f = $('#pt-filter').value.toLowerCase();
    return points.filter(p => !p.missing && (!f || `${p.name} ${p.label || ''} ${p.description} ${p.key}`.toLowerCase().includes(f)));
  }
  function drawPoints() {
    const shown = shownPoints();
    $('#pt-count').textContent = `${shown.length} shown, ${points.filter(p => p.selected).length} trended`;
    $('#pt-rows').innerHTML = shown.map(p => `<tr>
      <td><input type="checkbox" class="pt-sel" data-key="${esc(p.key)}" ${p.selected ? 'checked' : ''} aria-label="Trend ${esc(p.name)}"></td>
      <td>${esc(p.label || p.name)}${p.label ? ` <span class="hp-muted small">(${esc(p.name)})</span>` : ''}</td><td>${esc(p.description)}</td><td class="mono">${esc(p.key.split('/').pop())}</td><td>${esc(p.units || (p.states || []).join(' / '))}</td>
      <td class="num">${ivText(p.interval_s)}${p.cov_active ? ' + COV' : ''}</td><td class="num">${p.last_v ?? '—'}</td><td>${ago(p.last_t)}</td></tr>`).join('');
  }
  $('#pt-device').addEventListener('change', renderPoints);
  $('#pt-filter').addEventListener('input', drawPoints);
  $('#pt-rows').addEventListener('change', async e => {
    const c = e.target.closest('.pt-sel'); if (!c) return;
    await api('points', { changes: [{ key: c.dataset.key, selected: c.checked }] });
    const p = points.find(x => x.key === c.dataset.key); if (p) p.selected = c.checked ? 1 : 0;
    drawPoints();
  });
  async function bulk(change) { await api('points', { changes: shownPoints().map(p => ({ key: p.key, ...change })) }); renderPoints(); }
  $('#pt-all').addEventListener('click', () => bulk({ selected: true }));
  $('#pt-none').addEventListener('click', () => bulk({ selected: false }));
  $('#pt-iv-apply').addEventListener('click', () => bulk({ interval_s: Number($('#pt-iv').value) }));

  function renderConnect(st) {
    const l = st.link;
    $('#pair-state').innerHTML = l.paired
      ? `<p>Connected to <b>${esc(l.server)}</b> as <b>${esc(l.box_id)}</b>${l.site ? ` for ${esc(l.site)}` : ''}. Last check-in ${ago(l.last_checkin)}${l.last_error ? ` · problem: ${esc(l.last_error)}` : ''}.</p>
         <p><button class="hp-btn hp-btn--sm" id="unpair">Disconnect</button></p>`
      : '<p>This box is not connected yet. Make a pairing code in HEAPY Edge Cloud (open the site, then Pairing codes) and enter it here.</p>';
    $('#pair-form').hidden = l.paired;
    const u = $('#unpair');
    if (u) u.addEventListener('click', async () => { await api('unpair', {}); refresh(); });
  }
  $('#pair-form').addEventListener('submit', async e => {
    e.preventDefault(); $('#pair-err').textContent = '';
    try { await api('pair', { url: $('#pair-url').value, code: $('#pair-code').value }); $('#pair-code').value = ''; refresh(); } catch (err) { $('#pair-err').textContent = err.message; }
  });

  let settings;
  async function renderSettings() {
    settings = await api('settings');
    const b = settings.drivers['bacnet-ip'];
    $('#s-name').value = settings.name;
    $('#s-addr').value = b.settings.address || 'host';
    $('#s-inst').value = b.settings.instance;
    $('#s-bbmd').value = b.settings.foreign_bbmd || '';
    $('#s-rate').value = b.rate_per_device;
    $('#s-win').value = (settings.scan.windows || ['any']).join(', ');
    $('#s-every').value = settings.scan.every_h;
    $('#s-auto').value = settings.scan.auto_select;
    $('#s-iv').value = String(settings.poll.default_interval_s);
    $('#s-cov').value = String(!!settings.poll.use_cov);
    $('#s-keep').value = settings.buffer.keep_days;
    $('#s-files').value = String(!!(settings.destinations.find(d => d.name === 'files') || {}).enabled);
  }
  $('#set-form').addEventListener('submit', async e => {
    e.preventDefault(); $('#set-err').textContent = ''; $('#set-ok').textContent = '';
    const b = settings.drivers['bacnet-ip'];
    const bs = { ...b.settings, address: $('#s-addr').value.trim() || 'host', instance: Number($('#s-inst').value) };
    if ($('#s-bbmd').value.trim()) bs.foreign_bbmd = $('#s-bbmd').value.trim(); else delete bs.foreign_bbmd;
    try {
      await api('settings', {
        name: $('#s-name').value.trim() || 'HEAPY Edge',
        drivers: { 'bacnet-ip': { settings: bs, rate_per_device: Number($('#s-rate').value) } },
        scan: { windows: $('#s-win').value.split(',').map(s => s.trim()).filter(Boolean), every_h: Number($('#s-every').value), auto_select: $('#s-auto').value },
        poll: { default_interval_s: Number($('#s-iv').value), use_cov: $('#s-cov').value === 'true' },
        buffer: { keep_days: Number($('#s-keep').value) },
        destinations: settings.destinations.map(d => d.name === 'files' ? { ...d, enabled: $('#s-files').value === 'true' } : d),
      });
      $('#set-ok').textContent = 'Saved';
      renderSettings();
    } catch (err) { $('#set-err').textContent = err.message; }
  });

  // ---- AI assistants ----
  async function renderAssist() {
    const a = await api('assist');
    $('#assist-url').textContent = `${location.origin}/mcp`;
    $('#a-mode').value = a.mode; $('#a-days').value = a.token_days;
    $('#a-rows').innerHTML = a.assistants.map(c => `<tr><td>${esc(c.name)}${c.active ? '' : ' <span class="hp-muted">(signed out)</span>'}</td><td>${ago(c.connected)}</td><td>${ago(c.last_used)}</td>
      <td><button class="hp-btn hp-btn--sm a-off" data-id="${esc(c.id)}">Disconnect</button></td></tr>`).join('') || '<tr><td colspan="4" class="hp-empty">No assistant has connected yet.</td></tr>';
    $('#a-audit').innerHTML = a.recent.map(e => `<tr><td>${esc(new Date(e.t).toLocaleString())}</td><td>${esc(e.who)}</td><td>${esc(e.action)}</td><td class="mono">${esc(auditText(e))}</td></tr>`).join('') || '<tr><td colspan="4" class="hp-empty">Nothing yet.</td></tr>';
  }
  function auditText(e) {
    const d = e.detail || {};
    if (e.action === 'changes applied') return (d.changes || []).map(c => `${c.point || c.device}: ` + Object.keys(c.after).map(k => `${k} ${JSON.stringify(c.before[k])} → ${JSON.stringify(c.after[k])}`).join(', ')).join('; ') + (d.scan ? '; scan started' : '') + (d.reason ? ` (${d.reason})` : '');
    if (e.action === 'points changed') return `${d.count} point(s)`;
    if (e.action === 'settings changed') return (d.keys || []).join(', ');
    return d.assistant ? d.assistant + (d.scope ? ` (${d.scope.join(' ')})` : '') : '';
  }
  $('#assist-form').addEventListener('submit', async e => {
    e.preventDefault(); $('#a-err').textContent = ''; $('#a-ok').textContent = '';
    try { await api('assist', { mode: $('#a-mode').value, token_days: Number($('#a-days').value) }); $('#a-ok').textContent = 'Saved'; renderAssist(); }
    catch (err) { $('#a-err').textContent = err.message; }
  });
  $('#a-rows').addEventListener('click', async e => {
    const b = e.target.closest('.a-off'); if (!b) return;
    await api('assist', { disconnect: b.dataset.id }); renderAssist();
  });

  // ---- network scan ----
  const ADD = { modbus: 'modbus', snmp: 'snmp', haystack: 'haystack', obix: 'obix' };
  async function renderNetwork(st) {
    const n = await api('netscan');
    if (!changed('netscan', n)) return;
    const s = n.state;
    $('#ns-state').textContent = s.running ? `Scanning ${s.subnets.join(', ')}: ${s.progress ? `${s.progress.done} of ${s.progress.total} addresses` : 'starting'}…`
      : s.last_end ? `Last scan ${ago(s.last_end)}${s.last_result ? `: ${s.last_result.hosts} hosts in ${s.last_result.subnets.join(', ')}${s.last_result.narrowed ? ' (a large subnet was narrowed to /20 around the box)' : ''}` : ''}${s.last_error ? ` · problem: ${s.last_error}` : ''}`
      : `No scan yet. The box's subnets: ${n.subnets.map(x => `${x.cidr} (${x.iface})`).join(', ') || 'none'}.`;
    $('#netscan-now').disabled = !!s.running;
    $('#ns-rows').innerHTML = n.hosts.map(h => `<tr><td class="mono">${esc(h.ip)}</td><td class="mono">${esc(h.mac || '')}</td><td>${esc(h.text)}</td><td class="mono">${esc(Object.keys(h.services).join(' '))}</td><td>${ago(h.seen)}</td>
      <td>${ADD[h.kind] ? `<button class="hp-btn hp-btn--sm" data-add="${ADD[h.kind]}" data-ip="${esc(h.ip)}" data-tls="${h.services[h.kind] && h.services[h.kind].tls ? 1 : 0}" data-port="${esc((h.services[h.kind] && h.services[h.kind].port) || '')}">Add as ${ADD[h.kind]}</button>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="6" class="hp-empty">Nothing found yet. Scan the network.</td></tr>';
    $('#ns-rows').querySelectorAll('[data-add]').forEach(b => b.addEventListener('click', () => addFromHost(b.dataset.add, b.dataset.ip, b.dataset.tls === '1', b.dataset.port)));
  }
  $('#netscan-now').addEventListener('click', async () => {
    const subnets = $('#ns-subnets').value.split(',').map(x => x.trim()).filter(Boolean);
    try { await api('netscan', { subnets }); } catch (err) { $('#ns-state').textContent = err.message; }
    refresh();
  });
  // Pre-fill the matching connection with the host, then open the editor.
  async function addFromHost(kind, ip, tls, port) {
    await renderSettings(); await renderConn();
    const cur = JSON.parse(JSON.stringify(settings.drivers[kind].settings || {}));
    const tag = ip.replace(/\./g, '-');
    if (kind === 'modbus') { cur.connections = cur.connections || []; cur.connections.push({ name: `tcp-${tag}`, type: 'tcp', host: ip, port: 502 }); cur.devices = cur.devices || []; cur.devices.push({ name: `device-${tag}`, connection: `tcp-${tag}`, unit: 1, points: [{ name: 'Example', table: 'holding', address: 0, type: 'u16' }] }); }
    if (kind === 'snmp') { cur.devices = cur.devices || []; cur.devices.push({ name: `snmp-${tag}`, host: ip, version: '2c', community: 'public', template: 'ups-mib' }); }
    if (kind === 'haystack') { cur.servers = cur.servers || []; cur.servers.push({ name: `haystack-${tag}`, url: `${tls ? 'https' : 'http'}://${ip}${port && port !== '80' && port !== '443' ? ':' + port : ''}/api/demo`, user: '', password: '', filter: 'point and cur' }); }
    if (kind === 'obix') { cur.stations = cur.stations || []; cur.stations.push({ name: `station-${tag}`, url: `${tls ? 'https' : 'http'}://${ip}${port && port !== '80' && port !== '443' ? ':' + port : ''}/obix`, user: '', password: '', roots: ['config/Drivers/'] }); }
    setTab('settings'); settingsShown = true;
    await renderSettings(); await renderConn(); await renderAssist();
    openConn(kind);
    $('#conn-json').value = JSON.stringify(cur, null, 2);
    $('#conn-on').checked = true;
    $('#conn-ok').textContent = `Added ${ip}. Fill in the names, login and points, then Save.`;
    $('#conn-edit').scrollIntoView({ behavior: 'smooth' });
  }

  // ---- other connections (MS/TP, Modbus, SNMP, Haystack, oBIX) ----
  const CONN = {
    'bacnet-mstp': { label: 'BACnet MS/TP (RS-485 adapter on the box)', example: { serial: '/dev/ttyUSB0', baud: 'auto', mac: 'auto', instance: 4194002 } },
    modbus: { label: 'Modbus TCP / RTU', example: {
      connections: [{ name: 'meters', type: 'tcp', host: '10.1.2.50', port: 502 }, { name: 'rs485', type: 'rtu', serial: '/dev/ttyUSB1', baud: 9600, parity: 'N' }],
      templates: { meter: { points: [{ name: 'Power', table: 'holding', address: 0, type: 'f32', order: 'ABCD', units: 'kilowatts' },
        { name: 'Energy', table: 'holding', address: 2, type: 'u32', scale: 0.1, units: 'kilowatt-hours' }] } },
      devices: [{ name: 'main-meter', connection: 'meters', unit: 1, template: 'meter' }, { name: 'boiler-1', connection: 'rs485', unit: 5, points: [{ name: 'Water temp', register: 30001, type: 'i16', scale: 0.1 }] }] } },
    snmp: { label: 'SNMP (UPS, PDU, generator)', example: { devices: [
      { name: 'ups-1', host: '10.1.2.60', version: '2c', community: 'public', template: 'ups-mib' },
      { name: 'ups-2', host: '10.1.2.61', version: '3', template: 'ups-mib', v3: { user: 'heapy', auth: 'SHA', auth_key: 'secret-1', priv: 'AES', priv_key: 'secret-2' } }] } },
    haystack: { label: 'Project Haystack (SkySpark, Niagara nHaystack)', example: { servers: [
      { name: 'skyspark', url: 'https://skyspark.site.local/api/demo', user: 'heapy', password: 'secret', filter: 'point and cur' }] } },
    obix: { label: 'Niagara oBIX (JACE or Supervisor)', example: { stations: [
      { name: 'jace-1', url: 'https://10.1.2.5/obix', user: 'heapy', password: 'secret', roots: ['config/Drivers/'] }] } },
  };
  let connName = null;
  async function renderConn() {
    const s = await api('settings'); const st = await api('status');
    settings = s;
    $('#conn-list').innerHTML = '<table class="hp-table"><tbody>' + Object.entries(CONN).filter(([n]) => s.drivers[n]).map(([n, c]) => {
      const d = s.drivers[n], run = st.drivers[n];
      const state = !d.enabled ? 'off' : run && run.ready ? 'running' : 'not running';
      const warn = run && run.warnings && run.warnings.length ? `<div class="err small">${run.warnings.map(esc).join('<br>')}</div>` : '';
      return `<tr><td>${esc(c.label)}${warn}</td><td>${state}</td><td><button class="hp-btn" data-conn="${n}">Edit</button></td></tr>`;
    }).join('') + '</tbody></table>';
    document.querySelectorAll('[data-conn]').forEach(b => b.addEventListener('click', () => openConn(b.dataset.conn)));
  }
  function openConn(n) {
    connName = n;
    $('#conn-title').textContent = CONN[n].label;
    $('#conn-on').checked = !!settings.drivers[n].enabled;
    $('#conn-json').value = JSON.stringify(settings.drivers[n].settings || {}, null, 2);
    $('#conn-err').textContent = ''; $('#conn-ok').textContent = '';
    $('#conn-edit').hidden = false;
  }
  $('#conn-example').addEventListener('click', e => { e.preventDefault(); $('#conn-json').value = JSON.stringify(CONN[connName].example, null, 2); });
  $('#conn-cancel').addEventListener('click', e => { e.preventDefault(); $('#conn-edit').hidden = true; });
  $('#conn-save').addEventListener('click', async e => {
    e.preventDefault(); $('#conn-err').textContent = ''; $('#conn-ok').textContent = '';
    let js;
    try { js = JSON.parse($('#conn-json').value); } catch (err) { $('#conn-err').textContent = `Not valid JSON: ${err.message}`; return; }
    try {
      await api('settings', { drivers: { [connName]: { enabled: $('#conn-on').checked, settings: js } } });
      $('#conn-ok').textContent = 'Saved. The connection restarts and a scan runs; problems with the list show above.';
      setTimeout(renderConn, 4000);
    } catch (err) { $('#conn-err').textContent = err.message; }
  });

  // ---- System (HEAPY Edge image only): network, box, update, SSH, power ----
  const gb = n => `${(n / 1e9).toFixed(1)} GB`;
  async function renderSystem() {
    const sys = await api('system');
    if (!sys.available) return;
    const i = sys.info || {}, n = sys.net || {};
    const kv = pairs => pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
    $('#sys-info').innerHTML = i.error ? `<dt>Problem</dt><dd>${esc(i.error)}</dd>` : kv([
      ['Board', i.board || '—'], ['Software', i.version || '—'], ['Name', i.hostname || '—'],
      ['Up', `${Math.round((i.uptime_s || 0) / 3600)} h`], ['Storage free', i.disk ? `${gb(i.disk.free)} of ${gb(i.disk.total)}` : '—'],
      ['Memory free', i.memory ? `${gb(i.memory.available)} of ${gb(i.memory.total)}` : '—'], ['Temperature', i.temp_c != null ? `${i.temp_c} °C` : '—'],
      ['Firewall', i.firewall ? 'on (outbound only)' : 'OFF'], ['Clock', i.time || '—']]);
    if (n.error) { $('#net-now').innerHTML = `<dt>Problem</dt><dd>${esc(n.error)}</dd>`; } else {
      const b = n.bas || {};
      $('#n-host').value = n.hostname || '';
      $('#n-iface').innerHTML = (n.ifaces || []).filter(x => x.type === 'ethernet').map(x => `<option value="${esc(x.iface)}" ${x.iface === b.iface ? 'selected' : ''}>${esc(x.iface)} (${esc(x.state)}${x.mac ? ', ' + x.mac : ''})</option>`).join('') || '<option value="">(none found)</option>';
      $('#n-method').value = b.method || 'dhcp'; $('#n-addr').value = b.address || ''; $('#n-gw').value = b.gateway || ''; $('#n-dns').value = (b.dns || []).join(', ');
      netMode();
      $('#net-now').innerHTML = kv((n.ifaces || []).map(x => [x.iface, `${x.state}${x.addresses && x.addresses.length ? ' · ' + x.addresses.join(' ') : ''}${x.gateway ? ' · gw ' + x.gateway : ''}`]));
    }
    const inst = i.install || {};
    $('#install-card').hidden = !i.boot_removable && !inst.phase;
    if (!$('#install-card').hidden) {
      $('#inst-state').textContent = inst.phase ? `${inst.phase}: ${inst.message || ''}` : '';
      if (inst.phase && inst.phase !== 'done') setTimeout(() => { settingsShown = false; refresh(); }, 3000);   // follow the copy
      if (!inst.phase || inst.phase === 'done') {
        try {
          const d = await api('system', { action: 'disks' });
          $('#inst-disk').innerHTML = (d.disks || []).filter(x => !x.boot).map(x => `<option value="${esc(x.dev)}">${esc(x.dev)} · ${gb(x.size)} · ${esc(x.model || x.tran || 'drive')}${x.removable ? ' (removable)' : ''}</option>`).join('') || '<option value="">(no other drive found)</option>';
        } catch (e) { $('#inst-err').textContent = e.message; }
      }
    }
    const u = i.update || {};
    $('#upd-state').textContent = u.phase ? `${u.phase}: ${u.message} (${new Date(u.at).toLocaleString()})` : 'No update has run on this box.';
    $('#ssh-state').textContent = i.ssh ? 'SSH is ON.' : 'SSH is off.';
    $('#ssh-on').hidden = !!i.ssh; $('#ssh-pw').hidden = !!i.ssh; $('#ssh-off').hidden = !i.ssh;
  }
  function netMode() { const st = $('#n-method').value === 'static'; for (const id of ['#n-addr', '#n-gw', '#n-dns']) $(id).disabled = !st; }
  $('#n-method').addEventListener('change', netMode);
  $('#net-form').addEventListener('submit', async e => {
    e.preventDefault(); $('#n-err').textContent = ''; $('#n-ok').textContent = '';
    const network = { iface: $('#n-iface').value, method: $('#n-method').value, hostname: $('#n-host').value.trim(),
      address: $('#n-addr').value.trim(), gateway: $('#n-gw').value.trim(), dns: $('#n-dns').value.split(',').map(x => x.trim()).filter(Boolean) };
    if (network.method === 'static' && !confirm(`Set a fixed address ${network.address}? If it is wrong you will need the console to get back in.`)) return;
    try { await api('system', { action: 'network', network }); $('#n-ok').textContent = 'Applied. If the address changed, open the setup page at the new address.'; settingsShown = false; setTimeout(refresh, 3000); } catch (err) { $('#n-err').textContent = err.message; }
  });
  $('#upd-check').addEventListener('click', async () => {
    $('#upd-err').textContent = '';
    try { const r = await api('system', { action: 'check' }); $('#upd-state').textContent = r.update_available ? `Version ${r.latest} is available (this box runs ${r.current}).` : `Up to date (${r.current}).`; } catch (err) { $('#upd-err').textContent = err.message; }
  });
  $('#upd-apply').addEventListener('click', async () => {
    if (!confirm('Update this box to the newest HEAPY Edge release? Readings pause for about a minute.')) return;
    $('#upd-err').textContent = '';
    try { await api('system', { action: 'update' }); $('#upd-state').textContent = 'Update started. This page reconnects when the box is back.'; setTimeout(() => { settingsShown = false; refresh(); }, 90000); } catch (err) { $('#upd-err').textContent = err.message; }
  });
  $('#upd-back').addEventListener('click', async () => {
    if (!confirm('Go back to the previous version?')) return;
    try { await api('system', { action: 'rollback' }); $('#upd-state').textContent = 'Going back. Give it a minute.'; } catch (err) { $('#upd-err').textContent = err.message; }
  });
  $('#ssh-form').addEventListener('submit', async e => {
    e.preventDefault(); $('#ssh-err').textContent = '';
    try { await api('system', { action: 'ssh', on: true, password: $('#ssh-pw').value }); $('#ssh-pw').value = ''; settingsShown = false; refresh(); } catch (err) { $('#ssh-err').textContent = err.message; }
  });
  $('#ssh-off').addEventListener('click', async () => { try { await api('system', { action: 'ssh', on: false }); settingsShown = false; refresh(); } catch (err) { $('#ssh-err').textContent = err.message; } });
  $('#install-form').addEventListener('submit', async e => {
    e.preventDefault(); $('#inst-err').textContent = '';
    const target = $('#inst-disk').value;
    if (!target) return;
    if (!confirm(`Erase ${target} and install HEAPY Edge on it? This cannot be undone.`)) return;
    try { await api('system', { action: 'install', target }); $('#inst-state').textContent = 'Copying…'; setTimeout(() => { settingsShown = false; refresh(); }, 2500); } catch (err) { $('#inst-err').textContent = err.message; }
  });
  $('#sys-restart').addEventListener('click', async () => { if (confirm('Restart HEAPY Edge? Readings pause for a few seconds.')) { await api('system', { action: 'restart' }); } });
  $('#sys-reboot').addEventListener('click', async () => { if (confirm('Reboot the box? It is back in about a minute.')) { await api('system', { action: 'reboot' }); } });

  async function renderLog() {
    const rows = await api('log');
    if (!changed('log', rows.length ? [rows.length, rows[rows.length - 1].t] : 0)) return;
    $('#log').innerHTML = rows.slice().reverse().map(r => `<span class="${esc(r.level)}">${new Date(r.t).toLocaleString()}  ${esc(r.msg)}</span>`).join('\n');
  }

  function alertBox(msg) { $('#scan-box').insertAdjacentHTML('afterbegin', `<p class="err">${esc(msg)}</p>`); }

  boot();
})();
