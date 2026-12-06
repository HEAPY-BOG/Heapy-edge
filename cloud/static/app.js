'use strict';
// HEAPY Edge Cloud pages: sites and boxes, one site, one box (devices, points,
// settings, commands, log), one point (trend), admin. Plain JS, no libraries.
(() => {
  const $ = s => document.querySelector(s);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ago = t => { if (!t) return '—'; const s = Math.round((Date.now() - t) / 1000); if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.round(s / 60)} min ago`; if (s < 86400) return `${Math.round(s / 3600)} h ago`; return new Date(t).toLocaleString(); };
  const ivText = s => s >= 3600 ? `${+(s / 3600).toFixed(2)} h` : s >= 60 ? `${+(s / 60).toFixed(1)} min` : `${s} s`;
  const num = n => (n ?? '—').toLocaleString ? Number(n).toLocaleString() : '—';
  const val = v => v === null || v === undefined ? '—' : (typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(3) : v);
  let me = null;
  // GET answers are kept for a few seconds and shared while in flight, so moving between a box's
  // tabs or going back a page shows at once; any change (a POST) empties the cache.
  const cache = new Map();
  const FRESH_MS = 8000;
  async function call(p, body, method) {
    const r = await fetch('/api/edge/' + p, body === undefined ? {} : { method: method || 'POST', headers: { 'content-type': 'application/json', 'x-heapy-atlas': '1' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Server said ${r.status}`);
    return j;
  }
  function api(p, body, method) {
    if (body !== undefined) { cache.clear(); return call(p, body, method); }
    const hit = cache.get(p);
    if (hit && Date.now() - hit.t < FRESH_MS) return hit.v;
    const v = call(p); cache.set(p, { t: Date.now(), v });
    v.catch(() => cache.delete(p));
    return v;
  }
  const warm = p => { api(p).catch(() => {}); };
  const main = $('#main');
  const canEdit = () => me && ['editor', 'admin'].includes(me.role);
  const page = (eyebrow, a, b, ctx, body) => `<div class="hp-pagehead"><div class="hp-eyebrow">${esc(eyebrow)}</div><h2 class="hp-title"><span>${esc(a)}</span><span>${esc(b)}</span></h2><div class="hp-pagehead__rule"><div class="hp-slashes"></div><div class="hp-ctx">${esc(ctx)}</div></div></div>${body}`;
  const dot = b => `<span class="dot ${b.online ? 'online' : (b.last_checkin ? 'offline' : 'new')}"></span>${b.online ? 'online' : (b.last_checkin ? 'offline' : 'never seen')}`;
  const health = h => h ? `${h.backlog_samples ?? 0} waiting · ${h.late_points ?? 0} late · ${h.devices_offline ?? 0} off · ${h.disk_free_mb != null ? Math.round(h.disk_free_mb / 1024) + ' GB free' : ''}` : '—';
  const fail = e => `<p class="err">${esc(e.message)}</p>`;

  async function boot() {
    try { me = await api('me'); } catch (e) { main.innerHTML = `<p class="hp-callout">Sign in is handled by HEAPY's proxy in front of this service. ${esc(e.message)}</p>`; return; }
    $('#meta').innerHTML = `<div class="hp-meta"><span class="hp-label">Signed in</span><span class="hp-num">${esc(me.name)} · ${esc(me.role)}</span></div>`;
    $('#foot').textContent = `v${me.version}`;
    window.addEventListener('hashchange', route);
    await route();
  }
  async function rail() {
    try { const s = await api('sites'); $('#rail-sites').innerHTML = s.map(x => `<a class="hp-rail__item" href="#/site/${x.id}">${esc(x.name)} <span class="hp-badge ${x.boxes_online === x.boxes && x.boxes ? 'is-pass' : x.boxes ? 'is-high' : ''}">${x.boxes_online}/${x.boxes}</span></a>`).join(''); } catch { /* */ }
    document.querySelectorAll('.hp-rail__item').forEach(a => a.classList.toggle('is-active', a.getAttribute('href') === location.hash || (location.hash === '' && a.getAttribute('href') === '#/')));
  }
  async function route() {
    const h = location.hash.replace(/^#\/?/, '');
    const seg = h.split('/');
    rail();   // the side list fills in beside the page, it does not hold the page up
    try {
      if (!h) return overview();
      if (seg[0] === 'site') return site(Number(seg[1]));
      if (seg[0] === 'box') return box(seg[1], seg[2] || 'devices', seg[3]);
      if (seg[0] === 'point') return point(Number(seg[1]));
      if (seg[0] === 'admin') return admin();
      main.innerHTML = '<p class="hp-empty">No such page.</p>';
    } catch (e) { main.innerHTML = fail(e); }
  }

  // ---- overview ----
  async function overview() {
    const o = await api('overview');
    const t = o.totals;
    const sites = new Map(o.sites.map(s => [s.id, s]));
    main.innerHTML = page('Fleet', 'Sites', 'and boxes', `${t.sites} sites · ${t.boxes} boxes · ${num(t.points)} points`, `
      <div class="hp-kpis">
        <div class="hp-kpi hp-kpi--accent"><div class="hp-kpi__value">${t.online}<span class="hp-kpi__unit">of ${t.boxes}</span></div><span class="hp-label">Boxes online</span><div class="hp-kpi__sub">Checked in within 15 minutes</div></div>
        <div class="hp-kpi"><div class="hp-kpi__value">${num(t.trended)}</div><span class="hp-label">Points trended</span><div class="hp-kpi__sub">${num(t.points)} found</div></div>
        <div class="hp-kpi"><div class="hp-kpi__value">${num(t.samples)}</div><span class="hp-label">Readings stored</span></div>
      </div>
      <section class="hp-card"><header class="hp-card__head">Sites <span class="r">${canEdit() ? '<button class="hp-btn hp-btn--sm hp-btn--primary" id="add-site">Add a site</button>' : ''}</span></header>
        <div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Site</th><th>Project</th><th class="num">Boxes</th><th class="num">Online</th></tr></thead><tbody>
        ${o.sites.map(s => `<tr><td><a href="#/site/${s.id}">${esc(s.name)}</a></td><td class="mono">${esc(s.project || '')}</td><td class="num">${s.boxes}</td><td class="num">${s.boxes_online}</td></tr>`).join('') || '<tr><td colspan="4" class="hp-empty">No sites yet. Add one, make a pairing code, and pair a box to it.</td></tr>'}
        </tbody></table></div></section>
      <section class="hp-card"><header class="hp-card__head">All boxes</header>
        <div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Status</th><th>Box</th><th>Site</th><th>Version</th><th>Last check-in</th><th class="num">Devices</th><th class="num">Trended</th><th>Health</th></tr></thead><tbody>
        ${o.boxes.map(b => `<tr><td>${dot(b)}</td><td><a href="#/box/${esc(b.id)}">${esc(b.name)}</a> <span class="mono">${esc(b.id)}</span></td><td>${esc(sites.get(b.site_id)?.name || b.site_id)}</td><td class="mono">${esc(b.version || '')}</td><td>${ago(b.last_checkin)}</td><td class="num">${b.devices}</td><td class="num">${b.trended} / ${b.points}</td><td class="small">${esc(health(b.health))}</td></tr>`).join('') || '<tr><td colspan="8" class="hp-empty">No boxes paired yet.</td></tr>'}
        </tbody></table></div></section>`);
    $('#add-site')?.addEventListener('click', async () => {
      const name = prompt('Site name (the building)'); if (!name) return;
      const project = prompt('Project number (optional)') || '';
      const s = await api('sites', { name, project }); location.hash = `#/site/${s.id}`;
    });
  }

  // ---- site ----
  async function site(id) {
    const s = await api(`sites/${id}`);
    main.innerHTML = page('Site', s.name, 'boxes', `${s.project ? 'project ' + s.project + ' · ' : ''}${s.boxes.length} boxes`, `
      <section class="hp-card"><header class="hp-card__head">Boxes <span class="r">${canEdit() ? '<button class="hp-btn hp-btn--sm hp-btn--primary" id="new-code">New pairing code</button>' : ''}</span></header>
        <div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Status</th><th>Box</th><th>Version</th><th>Hardware</th><th>Last check-in</th><th class="num">Devices</th><th class="num">Trended</th><th>Health</th></tr></thead><tbody>
        ${s.boxes.map(b => `<tr><td>${dot(b)}</td><td><a href="#/box/${esc(b.id)}">${esc(b.name)}</a> <span class="mono">${esc(b.id)}</span></td><td class="mono">${esc(b.version || '')}</td><td>${esc(b.hardware || '')}</td><td>${ago(b.last_checkin)}</td><td class="num">${b.devices}</td><td class="num">${b.trended} / ${b.points}</td><td class="small">${esc(health(b.health))}</td></tr>`).join('') || '<tr><td colspan="8" class="hp-empty">No box yet. Make a pairing code and type it on the box\'s setup page under Connect to HEAPY.</td></tr>'}
        </tbody></table></div></section>
      <section class="hp-card" id="codes-card"><header class="hp-card__head">Pairing codes</header><div class="hp-card__body" id="codes">
        ${s.codes.length ? s.codes.map(c => `<p><span class="code">${esc(c.code)}</span> <span class="hp-muted small">made by ${esc(c.made_by || '')}, good until ${new Date(c.expires).toLocaleString()}</span></p>`).join('') : '<p class="hp-muted small">No open codes. A code works once and for 24 hours.</p>'}
        <p class="hp-muted small">On the box: setup page → Connect to HEAPY → server address <span class="hp-num">${esc(me.public_url || location.origin)}</span> and the code.</p>
      </div></section>
      ${canEdit() ? `<section class="hp-card"><header class="hp-card__head">Site details</header><div class="hp-card__body"><form class="form" id="site-form">
        <label class="hp-label" for="s-name">Name</label><input class="hp-input" id="s-name" value="${esc(s.name)}">
        <label class="hp-label" for="s-proj">Project number</label><input class="hp-input" id="s-proj" value="${esc(s.project || '')}">
        <label class="hp-label" for="s-notes">Notes</label><input class="hp-input" id="s-notes" value="${esc(s.notes || '')}">
        <span></span><div><button class="hp-btn hp-btn--primary" type="submit">Save</button> <span class="ok" id="s-ok"></span></div></form></div></section>` : ''}`);
    $('#new-code')?.addEventListener('click', async () => { const c = await api(`sites/${id}/codes`, { hours: 24 }); $('#codes').insertAdjacentHTML('afterbegin', `<p><span class="code">${esc(c.code)}</span> <span class="hp-muted small">new, good until ${new Date(c.expires).toLocaleString()}</span></p>`); });
    $('#site-form')?.addEventListener('submit', async e => { e.preventDefault(); await api(`sites/${id}`, { name: $('#s-name').value, project: $('#s-proj').value, notes: $('#s-notes').value }); $('#s-ok').textContent = 'Saved'; rail(); });
  }

  // ---- box ----
  async function box(id, tab, arg) {
    // ask for what the tab needs while the box itself is on its way
    if (tab === 'devices' || tab === 'points') warm(`boxes/${id}/devices`);
    if (tab === 'points' && arg) warm(`boxes/${id}/points?device=${encodeURIComponent(decodeURIComponent(arg))}`);
    if (tab === 'commands') warm(`boxes/${id}/commands`);
    const b = await api(`boxes/${id}`);
    const h = b.health || {};
    const tabs = ['devices', 'points', 'network', 'settings', 'commands', 'log'];
    main.innerHTML = page('Box', b.name, b.id, `${b.hardware || ''} · v${b.version || '?'} · ${b.drivers.join(', ')}`, `
      <p class="crumbs"><a href="#/">Fleet</a> › <a href="#/site/${b.site_id}">Site</a> › ${esc(b.name)}</p>
      <div class="hp-kpis">
        <div class="hp-kpi ${b.online ? 'hp-kpi--pass' : 'hp-kpi--high'}"><div class="hp-kpi__value">${b.online ? 'Online' : 'Offline'}</div><span class="hp-label">Last check-in</span><div class="hp-kpi__sub">${ago(b.last_checkin)} · readings ${ago(b.last_ingest)}</div></div>
        <div class="hp-kpi"><div class="hp-kpi__value">${num(h.backlog_samples ?? 0)}</div><span class="hp-label">Readings waiting on the box</span><div class="hp-kpi__sub">oldest ${h.oldest_unsent_ms ? ago(h.oldest_unsent_ms) : '—'}</div></div>
        <div class="hp-kpi ${h.late_points ? 'hp-kpi--high' : ''}"><div class="hp-kpi__value">${h.late_points ?? 0}</div><span class="hp-label">Late points</span><div class="hp-kpi__sub">${h.devices_offline ?? 0} devices offline · ${h.points_with_errors ?? 0} point errors</div></div>
        <div class="hp-kpi"><div class="hp-kpi__value">${h.disk_free_mb != null ? Math.round(h.disk_free_mb / 1024) : '—'}<span class="hp-kpi__unit">GB</span></div><span class="hp-label">Disk free</span><div class="hp-kpi__sub">buffer ${h.buffer_mb ?? '—'} MB · up ${h.uptime_s ? Math.round(h.uptime_s / 3600) + ' h' : '—'}</div></div>
      </div>
      ${h.last_error ? `<p class="hp-callout">Last error on the box: ${esc(h.last_error)}</p>` : ''}
      ${b.config.version > b.box_config_version ? `<p class="hp-callout">Settings version ${b.config.version} is waiting for the box (it has ${b.box_config_version}); it applies at the next check-in.</p>` : ''}
      <nav class="hp-tabs">${tabs.map(t => `<a class="hp-tab ${t === tab ? 'is-active' : ''}" href="#/box/${esc(id)}/${t}">${t[0].toUpperCase() + t.slice(1)}</a>`).join('')}</nav>
      <div id="tab"></div>`);
    const el = $('#tab');
    if (tab === 'devices') {
      const devs = await api(`boxes/${id}/devices`);
      el.innerHTML = `<section class="hp-card"><header class="hp-card__head">Devices found <span class="r">${canEdit() ? `<button class="hp-btn hp-btn--sm" id="scan">Scan now</button>` : ''}</span></header>
        <div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Status</th><th>Name</th><th>Key</th><th>Address</th><th>Vendor / model</th><th class="num">Points</th><th class="num">Trended</th></tr></thead><tbody>
        ${devs.map(d => `<tr><td><span class="dot ${esc(d.status || '')}"></span>${esc(d.status || '')}</td><td><a href="#/box/${esc(id)}/points/${encodeURIComponent(d.key)}">${esc(d.label || d.name)}</a></td><td class="mono">${esc(d.key)}</td><td class="mono">${esc(d.route || '')}</td><td>${esc([d.vendor, d.model].filter(Boolean).join(' · '))}</td><td class="num">${d.points}</td><td class="num">${d.trended}</td></tr>`).join('') || '<tr><td colspan="7" class="hp-empty">Nothing yet. The box sends its devices after its first scan.</td></tr>'}
        </tbody></table></div></section>`;
      $('#scan')?.addEventListener('click', async () => { await api(`boxes/${id}/commands`, { cmd: 'scan' }); alert('Scan queued. The box starts it at its next check-in (within about a minute).'); });
    }
    if (tab === 'points') {
      const devs = await api(`boxes/${id}/devices`);
      const dev = arg ? decodeURIComponent(arg) : (devs[0] ? devs[0].key : '');
      let pts = dev ? await api(`boxes/${id}/points?device=${encodeURIComponent(dev)}`) : [];
      const pending = new Map();
      const draw = () => {
        const f = ($('#pt-filter')?.value || '').toLowerCase();
        const shown = pts.filter(p => !p.missing && (!f || `${p.name} ${p.label || ''} ${p.description || ''} ${p.key}`.toLowerCase().includes(f)));
        $('#pt-rows').innerHTML = shown.map(p => { const c = pending.get(p.key) || {}; const sel = c.selected ?? !!p.selected; const iv = c.interval_s ?? p.interval_s; return `<tr>
          <td>${canEdit() ? `<input type="checkbox" class="pt-sel" data-key="${esc(p.key)}" ${sel ? 'checked' : ''} aria-label="Trend ${esc(p.name)}">` : (sel ? 'yes' : 'no')}</td>
          <td><a href="#/point/${p.id}">${esc(p.label || p.name)}</a>${p.label ? ` <span class="hp-muted small">(${esc(p.name)})</span>` : ''}</td><td>${esc(p.description || '')}</td><td class="mono">${esc(p.key.split('/').pop())}</td><td>${esc(p.units || (p.states || []).join(' / '))}</td>
          <td class="num">${canEdit() ? `<select class="hp-select pt-iv" data-key="${esc(p.key)}">${[60, 300, 900, 1800, 3600].map(v => `<option value="${v}" ${v === iv ? 'selected' : ''}>${ivText(v)}</option>`).join('')}${[60, 300, 900, 1800, 3600].includes(iv) ? '' : `<option value="${iv}" selected>${ivText(iv)}</option>`}</select>` : ivText(iv)}</td>
          <td class="num">${val(p.last_v)}</td><td>${ago(p.last_t)}</td></tr>`; }).join('') || '<tr><td colspan="8" class="hp-empty">No points for this device.</td></tr>';
        $('#pt-count').textContent = `${shown.length} shown · ${pending.size} unsaved change${pending.size === 1 ? '' : 's'}`;
      };
      el.innerHTML = `<section class="hp-card"><header class="hp-card__head">Points <span class="r"><select class="hp-select" id="pt-device">${devs.map(d => `<option value="${esc(d.key)}" ${d.key === dev ? 'selected' : ''}>${esc(d.label || d.name)} (${d.points})</option>`).join('')}</select> <input class="hp-input" id="pt-filter" placeholder="Filter"></span></header>
        ${canEdit() ? `<div class="toolbar"><button class="hp-btn hp-btn--sm" id="pt-all">Trend all shown</button><button class="hp-btn hp-btn--sm" id="pt-none">Trend none shown</button><span class="hp-muted" id="pt-count"></span><span style="flex:1"></span><button class="hp-btn hp-btn--sm hp-btn--primary" id="pt-save">Send to box</button><span class="ok" id="pt-ok"></span></div>` : '<div class="toolbar"><span class="hp-muted" id="pt-count"></span></div>'}
        <div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Trend</th><th>Name</th><th>Description</th><th>Object</th><th>Units</th><th class="num">Interval</th><th class="num">Last value</th><th>Last read</th></tr></thead><tbody id="pt-rows"></tbody></table></div></section>`;
      draw();
      $('#pt-device').addEventListener('change', e => { location.hash = `#/box/${id}/points/${encodeURIComponent(e.target.value)}`; });
      $('#pt-filter').addEventListener('input', draw);
      el.addEventListener('change', e => {
        const s = e.target.closest('.pt-sel'); const v = e.target.closest('.pt-iv');
        if (s) pending.set(s.dataset.key, { ...(pending.get(s.dataset.key) || {}), selected: s.checked });
        if (v) pending.set(v.dataset.key, { ...(pending.get(v.dataset.key) || {}), interval_s: Number(v.value) });
        $('#pt-count').textContent = `${pending.size} unsaved change${pending.size === 1 ? '' : 's'}`;
      });
      const bulk = sel => { const f = ($('#pt-filter').value || '').toLowerCase(); for (const p of pts) if (!p.missing && (!f || `${p.name} ${p.label || ''} ${p.description || ''} ${p.key}`.toLowerCase().includes(f))) pending.set(p.key, { ...(pending.get(p.key) || {}), selected: sel }); draw(); };
      $('#pt-all')?.addEventListener('click', () => bulk(true));
      $('#pt-none')?.addEventListener('click', () => bulk(false));
      $('#pt-save')?.addEventListener('click', async () => {
        if (!pending.size) return;
        const r = await api(`boxes/${id}/points`, { changes: [...pending].map(([key, c]) => ({ key, ...c })) });
        pending.clear(); $('#pt-ok').textContent = `Sent as settings version ${r.version}; the box applies it at its next check-in.`;
        pts = await api(`boxes/${id}/points?device=${encodeURIComponent(dev)}`); draw();
      });
    }
    if (tab === 'settings') {
      const c = b.config.body || {};
      el.innerHTML = `<section class="hp-card"><header class="hp-card__head">Settings sent to the box</header><div class="hp-card__body">
        <p class="hp-muted small">These are pushed at the box's next check-in and override what is on its setup page. Leave a field empty to leave it as the box has it.</p>
        <form class="form" id="box-form">
          <label class="hp-label" for="b-name">Box name</label><input class="hp-input" id="b-name" value="${esc(c.name || b.name || '')}">
          <label class="hp-label" for="b-iv">Default interval for new points (s)</label><input class="hp-input" id="b-iv" type="number" min="10" value="${esc(c.poll?.default_interval_s ?? '')}">
          <label class="hp-label" for="b-win">Scan windows (any, or 22:00-06:00)</label><input class="hp-input" id="b-win" value="${esc((c.scan?.windows || []).join(', '))}">
          <label class="hp-label" for="b-every">Scan every (hours)</label><input class="hp-input" id="b-every" type="number" min="1" value="${esc(c.scan?.every_h ?? '')}">
          <label class="hp-label" for="b-auto">New points</label><select class="hp-select" id="b-auto"><option value="">(as on the box)</option><option value="all" ${c.scan?.auto_select === 'all' ? 'selected' : ''}>Trend all new points</option><option value="none" ${c.scan?.auto_select === 'none' ? 'selected' : ''}>Trend none until chosen</option></select>
          <label class="hp-label" for="b-up">Upload every (s)</label><input class="hp-input" id="b-up" type="number" min="10" value="${esc(c.upload?.every_s ?? '')}">
          <span></span><div>${canEdit() ? '<button class="hp-btn hp-btn--primary" type="submit">Send to box</button>' : ''} <span class="ok" id="b-ok"></span></div>
        </form>
        <h3>Box</h3>
        <dl class="kv"><dt>Paired</dt><dd>${new Date(b.paired_at).toLocaleString()}</dd><dt>Settings version</dt><dd>cloud ${b.config.version} · box ${b.box_config_version}</dd><dt>Drivers</dt><dd>${esc(b.drivers.join(', '))}</dd></dl>
        ${me.role === 'admin' ? '<p><button class="hp-btn" id="retire">Retire this box</button> <span class="hp-muted small">Its key stops working; its readings stay.</span></p>' : ''}
      </div></section>`;
      $('#box-form').addEventListener('submit', async e => {
        e.preventDefault(); const patch = {};
        if ($('#b-name').value.trim()) patch.name = $('#b-name').value.trim();
        if ($('#b-iv').value) patch.poll = { default_interval_s: Number($('#b-iv').value) };
        const scan = {}; if ($('#b-win').value.trim()) scan.windows = $('#b-win').value.split(',').map(s => s.trim()).filter(Boolean); if ($('#b-every').value) scan.every_h = Number($('#b-every').value); if ($('#b-auto').value) scan.auto_select = $('#b-auto').value; if (Object.keys(scan).length) patch.scan = scan;
        if ($('#b-up').value) patch.upload = { every_s: Number($('#b-up').value) };
        const r = await api(`boxes/${id}/settings`, patch); $('#b-ok').textContent = `Sent as version ${r.version}.`;
      });
      $('#retire')?.addEventListener('click', async () => { if (confirm(`Retire ${b.name}? Its key stops working.`)) { await api(`boxes/${id}`, { retire: true }); location.hash = `#/site/${b.site_id}`; } });
    }
    if (tab === 'commands') {
      const cmds = await api(`boxes/${id}/commands`);
      el.innerHTML = `<section class="hp-card"><header class="hp-card__head">Commands</header>
        ${canEdit() ? `<div class="toolbar"><button class="hp-btn hp-btn--sm" data-cmd="scan">Scan now</button><button class="hp-btn hp-btn--sm" data-cmd="log">Fetch log</button><button class="hp-btn hp-btn--sm" data-cmd="upload_now">Upload now</button><button class="hp-btn hp-btn--sm" data-cmd="update" data-version="latest">Update box</button><button class="hp-btn hp-btn--sm" data-cmd="reboot" data-confirm="Reboot this box now? Readings pause for about a minute.">Reboot</button>${b.drivers.map(d => `<button class="hp-btn hp-btn--sm" data-cmd="restart_driver" data-name="${esc(d.split('@')[0])}">Restart ${esc(d.split('@')[0])}</button>`).join('')}<span class="hp-muted small">Run at the box's next check-in (about a minute).</span></div>` : ''}
        <div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Sent</th><th>By</th><th>Command</th><th>State</th><th>Result</th></tr></thead><tbody>
        ${cmds.map(c => `<tr><td>${ago(c.created)}</td><td>${esc(c.made_by || '')}</td><td class="mono">${esc(c.cmd)} ${esc(Object.keys(c.args || {}).length ? JSON.stringify(c.args) : '')}</td><td>${c.done_at ? (c.ok ? 'done' : 'failed') : (c.sent_at ? 'running' : 'waiting')}</td><td class="mono small">${esc(c.result === null ? '' : JSON.stringify(c.result).slice(0, 200))}</td></tr>`).join('') || '<tr><td colspan="5" class="hp-empty">No commands yet.</td></tr>'}
        </tbody></table></div></section>`;
      el.querySelectorAll('[data-cmd]').forEach(btn => btn.addEventListener('click', async () => {
        if (btn.dataset.confirm && !confirm(btn.dataset.confirm)) return;
        const args = btn.dataset.name ? { name: btn.dataset.name } : btn.dataset.version ? { version: btn.dataset.version } : {};
        await api(`boxes/${id}/commands`, { cmd: btn.dataset.cmd, args }); box(id, 'commands');
      }));
    }
    if (tab === 'network') {
      const n = b.network || { hosts: [] };
      el.innerHTML = `<section class="hp-card"><header class="hp-card__head">What the box can see on its network <span class="r">${canEdit() ? '<button class="hp-btn hp-btn--sm" id="netscan-now">Scan the network</button>' : ''}</span></header>
        <div class="toolbar"><span class="hp-muted small">${n.at ? `Last scan sent ${ago(n.at)}: ${n.hosts.length} hosts.` : 'No network scan yet.'} A scan asks every address on the box's subnets for BACnet, SNMP, Modbus and web services; it reads only.</span></div>
        <div class="hp-table-wrap"><table class="hp-table"><thead><tr><th>Address</th><th>MAC</th><th>What it looks like</th><th>Answers</th><th>Seen</th></tr></thead><tbody>
        ${n.hosts.map(h => `<tr><td class="mono">${esc(h.ip)}</td><td class="mono">${esc(h.mac || '')}</td><td>${esc(h.text)}</td><td class="mono">${esc(Object.keys(h.services || {}).join(' '))}</td><td>${ago(h.seen)}</td></tr>`).join('') || '<tr><td colspan="5" class="hp-empty">Nothing yet.</td></tr>'}
        </tbody></table></div></section>`;
      $('#netscan-now')?.addEventListener('click', async () => { await api(`boxes/${id}/commands`, { cmd: 'netscan' }); alert('Requested. The box scans at its next check-in (the scan itself takes seconds) and sends the list with the check-in after that.'); });
    }
    if (tab === 'log') {
      el.innerHTML = `<section class="hp-card"><header class="hp-card__head">Box log <span class="r">${canEdit() ? '<button class="hp-btn hp-btn--sm" id="fetch-log">Fetch the latest</button>' : ''}</span></header>
        <div class="hp-card__body--flush"><pre class="log">${b.log.map(l => `<span class="${esc(l.level)}">${new Date(l.t).toLocaleString()} ${esc(l.level.toUpperCase())} ${esc(l.msg)}</span>`).join('\n') || 'No log yet. Use Fetch the latest; the box sends it at its next check-in.'}</pre></div></section>`;
      $('#fetch-log')?.addEventListener('click', async () => { await api(`boxes/${id}/commands`, { cmd: 'log' }); alert('Requested. Reopen this tab in a minute or two.'); });
    }
  }

  // ---- point ----
  async function point(id) {
    const pt = await api(`points/${id}`);
    const ranges = { '1d': 86400000, '3d': 3 * 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000, '90d': 90 * 86400000 };
    let range = '1d';
    main.innerHTML = page('Point', pt.label || pt.name, pt.units || (pt.states || []).join(' / ') || '', pt.key, `
      <p class="crumbs"><a href="#/">Fleet</a> › <a href="#/box/${esc(pt.box_id)}/points/${encodeURIComponent(pt.device_key || '')}">${esc(pt.box_id)}</a> › ${esc(pt.name)}</p>
      <section class="hp-card"><header class="hp-card__head">Trend <span class="r">${Object.keys(ranges).map(r => `<button class="hp-btn hp-btn--sm rng ${r === range ? 'hp-btn--primary' : ''}" data-r="${r}">${r}</button>`).join(' ')} <a class="hp-btn hp-btn--sm" id="csv" href="#">CSV</a></span></header>
        <div class="hp-card__body"><canvas class="chart" id="chart"></canvas><p class="hp-muted small" id="chart-note"></p></div></section>
      <section class="hp-card"><header class="hp-card__head">Point</header><div class="hp-card__body"><dl class="kv">
        <dt>BAS name</dt><dd>${esc(pt.name)}</dd><dt>Description</dt><dd>${esc(pt.description || '')}</dd><dt>Device</dt><dd>${esc(pt.device_key || '')}</dd><dt>Kind</dt><dd>${esc(pt.kind || '')}</dd>
        <dt>Trended</dt><dd>${pt.selected ? `every ${ivText(pt.interval_s)}` : 'no'}</dd><dt>Last value</dt><dd>${val(pt.last_v)} (${ago(pt.last_t)})</dd><dt>Notes</dt><dd>${esc(pt.notes || '')}</dd></dl></div></section>`);
    const load = async () => {
      const to = Date.now(), from = to - ranges[range];
      const t = await api(`points/${id}/trend?from=${from}&to=${to}&max=2000`);
      $('#csv').href = `/api/edge/points/${id}/trend.csv?from=${from}&to=${to}`;
      $('#chart-note').textContent = `${t.total.toLocaleString()} readings in range${t.thinned_every > 1 ? `, every ${t.thinned_every}th drawn` : ''}`;
      drawChart($('#chart'), t.samples, from, to, pt.states);
    };
    main.querySelectorAll('.rng').forEach(b => b.addEventListener('click', () => { range = b.dataset.r; main.querySelectorAll('.rng').forEach(x => x.classList.toggle('hp-btn--primary', x === b)); load(); }));
    await load();
  }
  function drawChart(cv, samples, from, to, states) {
    const css = getComputedStyle(document.documentElement);
    const col = v => css.getPropertyValue(v).trim();
    const W = cv.clientWidth || 800, H = cv.clientHeight || 320, dpr = window.devicePixelRatio || 1;
    cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext('2d'); g.scale(dpr, dpr);
    g.fillStyle = col('--hp-surface'); g.fillRect(0, 0, W, H);
    const L = 56, R = 12, T = 12, B = 28;
    const vals = samples.map(s => s[1]).filter(v => v !== null && v !== undefined);
    if (!vals.length) { g.fillStyle = col('--hp-dim'); g.font = '13px ' + col('--hp-sans'); g.fillText('No readings in this range.', L, H / 2); return; }
    let lo = Math.min(...vals), hi = Math.max(...vals); if (hi === lo) { hi += 1; lo -= 1; }
    const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
    const x = t => L + (t - from) / (to - from) * (W - L - R), y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    g.strokeStyle = col('--hp-rule'); g.fillStyle = col('--hp-dim'); g.font = '11px ' + col('--hp-mono'); g.lineWidth = 1;
    for (let i = 0; i <= 4; i++) { const v = lo + (hi - lo) * i / 4; const yy = y(v); g.beginPath(); g.moveTo(L, yy); g.lineTo(W - R, yy); g.stroke(); g.fillText(states ? (states[Math.round(v)] || '').slice(0, 8) : +v.toFixed(2), 4, yy + 4); }
    const span = to - from; const ticks = 6;
    for (let i = 0; i <= ticks; i++) { const t = from + span * i / ticks; const d = new Date(t); g.fillText(span > 2 * 86400000 ? `${d.getMonth() + 1}/${d.getDate()}` : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, x(t) - 14, H - 8); }
    g.strokeStyle = col('--hp-accent'); g.lineWidth = 1.5; g.beginPath(); let pen = false;
    for (const [t, v] of samples) { if (v === null || v === undefined) { pen = false; continue; } if (!pen) { g.moveTo(x(t), y(v)); pen = true; } else g.lineTo(x(t), y(v)); }
    g.stroke();
  }

  // ---- admin ----
  async function admin() {
    if (me.role !== 'admin') { main.innerHTML = page('Admin', 'Admin', 'only', '', '<p class="hp-callout">This page needs the admin role.</p>'); return; }
    const [keys, asst, users, audit] = await Promise.all([api('apikeys'), api('assistants'), api('users'), api('audit?limit=100')]);
    main.innerHTML = page('Admin', 'Keys, assistants', 'and audit', `${users.length} users`, `
      <section class="hp-card"><header class="hp-card__head">API keys (HEAPY Atlas and other programs) <span class="r"><button class="hp-btn hp-btn--sm hp-btn--primary" id="new-key">New key</button></span></header>
        <div class="hp-card__body" id="key-new"></div>
        <div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Name</th><th>Role</th><th>Starts with</th><th>Made</th><th>Last used</th><th></th></tr></thead><tbody>
        ${keys.map(k => `<tr><td>${esc(k.name)}</td><td>${esc(k.role)}</td><td class="mono">${esc(k.prefix)}…</td><td>${ago(k.created)} by ${esc(k.made_by || '')}</td><td>${ago(k.last_used)}</td><td><button class="hp-btn hp-btn--sm key-drop" data-h="${esc(k.hash)}">Remove</button></td></tr>`).join('') || '<tr><td colspan="6" class="hp-empty">No keys. Atlas reads this cloud with a read key: Authorization: Bearer &lt;key&gt;.</td></tr>'}
        </tbody></table></div></section>
      <section class="hp-card"><header class="hp-card__head">AI assistants</header><div class="hp-card__body">
        <p class="small">Mode: <b>${esc(asst.mode)}</b> (EDGE_CLOUD_ASSIST) · Allow-page password ${asst.password_set ? 'set' : '<span class="err">not set (EDGE_CLOUD_ASSIST_PASSWORD)</span>'} · MCP address <span class="hp-num">${esc(me.public_url || location.origin)}/mcp</span></p>
        <table class="hp-table"><thead><tr><th>Assistant</th><th>Connected</th><th>Last used</th><th></th></tr></thead><tbody>
        ${asst.assistants.map(a => `<tr><td>${esc(a.name)}${a.active ? '' : ' <span class="hp-muted">(signed out)</span>'}</td><td>${ago(a.connected)}</td><td>${ago(a.last_used)}</td><td><button class="hp-btn hp-btn--sm a-off" data-id="${esc(a.id)}">Disconnect</button></td></tr>`).join('') || '<tr><td colspan="4" class="hp-empty">None connected.</td></tr>'}
        </tbody></table></div></section>
      <section class="hp-card"><header class="hp-card__head">People</header><div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>Name</th><th>Role</th><th>First seen</th><th>Last seen</th></tr></thead><tbody>
        ${users.map(u => `<tr><td>${esc(u.name)}</td><td>${esc(u.role)}</td><td>${ago(u.first_seen)}</td><td>${ago(u.last_seen)}</td></tr>`).join('')}</tbody></table></div></section>
      <section class="hp-card"><header class="hp-card__head">Audit log</header><div class="hp-card__body--flush hp-table-wrap"><table class="hp-table"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead><tbody>
        ${audit.map(e => `<tr><td>${new Date(e.t).toLocaleString()}</td><td>${esc(e.who)}</td><td>${esc(e.action)}</td><td class="mono small">${esc(e.detail ? JSON.stringify(e.detail).slice(0, 160) : '')}</td></tr>`).join('')}</tbody></table></div></section>`);
    $('#new-key').addEventListener('click', async () => { const name = prompt('Key name (e.g. HEAPY Atlas)'); if (!name) return; const role = confirm('Allow edits with this key? OK = edit, Cancel = read only') ? 'edit' : 'read'; const r = await api('apikeys', { name, role }); $('#key-new').innerHTML = `<p>New key for <b>${esc(name)}</b> (shown once): <span class="code">${esc(r.key)}</span></p>`; });
    main.querySelectorAll('.key-drop').forEach(b => b.addEventListener('click', async () => { if (confirm('Remove this key?')) { await api('apikeys', { drop: b.dataset.h }); admin(); } }));
    main.querySelectorAll('.a-off').forEach(b => b.addEventListener('click', async () => { await api('assistants', { disconnect: b.dataset.id }); admin(); }));
  }

  boot();
})();
