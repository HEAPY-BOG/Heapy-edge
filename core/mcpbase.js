'use strict';
// Shared by the box and the cloud: an MCP server (Streamable HTTP, JSON-RPC over
// POST /mcp) with a sign-in like Novant's. The assistant registers itself, the
// person signs in on the Allow page and clicks Allow, and a revocable token is
// issued (OAuth 2.1: dynamic client registration, PKCE S256, refresh, revoke).
// Subclasses supply the store, the password check, the mode and the tools.
const crypto = require('node:crypto');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const CODE_TTL = 5 * 60000;

const b64url = buf => Buffer.from(buf).toString('base64url');
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

class McpService {
  constructor() {
    this.codes = new Map();      // auth codes waiting for the token call
    this.fails = [];
    this.serverName = 'HEAPY Edge';
    this.styles = ['/brand.css', '/app.css'];
    this.logo = '/logo.png';
    this.homePath = '/';
  }
  // ---- hooks a subclass provides ----
  get store() { throw new Error('store'); }
  get version() { return '0'; }
  mode() { return 'edit'; }                 // off | read | edit
  tokenDays() { return 90; }
  productName() { return 'HEAPY Edge'; }    // shown on the Allow page band
  checkPassword() { return false; }         // true | false | 'unset'
  consentText() { return 'read everything'; }
  onAllowed() {}
  logInfo() {}
  tools() { return []; }
  instructions() { return ''; }
  publicUrl() { return null; }
  settingsHint() { return 'Settings → AI assistants'; }

  // The service's own address as the assistant sees it (behind a proxy: the forwarded one).
  base(req) {
    const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    const host = (req.headers['x-forwarded-host'] || req.headers.host || 'box').split(',')[0].trim();
    const pub = this.publicUrl();
    return pub ? String(pub).replace(/\/+$/, '') : `${proto}://${host}`;
  }
  // ---------------------------------------------------------------- routing
  async handle(req, res, url) {
    const p = url.pathname;
    if (p === '/.well-known/oauth-authorization-server' || p.startsWith('/.well-known/oauth-authorization-server/')) return this.metaAuth(req, res);
    if (p === '/.well-known/oauth-protected-resource' || p.startsWith('/.well-known/oauth-protected-resource/')) return this.metaResource(req, res);
    if (p === '/oauth/register' && req.method === 'POST') return this.register(req, res);
    if (p === '/oauth/authorize') return req.method === 'POST' ? this.authorizePost(req, res, url) : this.authorizeGet(req, res, url);
    if (p === '/oauth/token' && req.method === 'POST') return this.token(req, res);
    if (p === '/oauth/revoke' && req.method === 'POST') return this.revoke(req, res);
    if (p === '/mcp') return this.mcp(req, res);
    return false;
  }
  json(res, code, obj, extra = {}) {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...extra });
    res.end(JSON.stringify(obj));
  }
  html(res, code, body) {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:" });
    res.end(body);
  }
  readBody(req, limit = 1e6) {
    return new Promise((resolve, reject) => {
      let n = 0; const chunks = [];
      req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }
  async readJson(req) { const t = await this.readBody(req); try { return t ? JSON.parse(t) : {}; } catch { return null; } }
  async readForm(req) {
    const t = await this.readBody(req);
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('application/json')) { try { return JSON.parse(t); } catch { return {}; } }
    return Object.fromEntries(new URLSearchParams(t));
  }

  // ------------------------------------------------------------ OAuth 2.1
  metaAuth(req, res) {
    const b = this.base(req);
    return this.json(res, 200, {
      issuer: b, authorization_endpoint: `${b}/oauth/authorize`, token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`, revocation_endpoint: `${b}/oauth/revoke`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['read', 'edit'], service_documentation: `${b}${this.homePath}`,
    });
  }
  metaResource(req, res) {
    const b = this.base(req);
    return this.json(res, 200, { resource: `${b}/mcp`, authorization_servers: [b], scopes_supported: ['read', 'edit'], bearer_methods_supported: ['header'], resource_name: `${this.productName()} (HEAPY Edge)` });
  }
  async register(req, res) {
    if (this.mode() === 'off') return this.json(res, 403, { error: 'access_denied', error_description: 'AI assistants are turned off on this box.' });
    const b = await this.readJson(req);
    if (!b) return this.json(res, 400, { error: 'invalid_client_metadata' });
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter(u => typeof u === 'string' && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$))/.test(u)) : [];
    if (!uris.length) return this.json(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https, or http on localhost' });
    const c = { id: 'edge-' + b64url(crypto.randomBytes(12)), name: String(b.client_name || 'AI assistant').slice(0, 80), redirect_uris: uris.slice(0, 10) };
    this.store.addAssistClient(c);
    this.logInfo(`AI assistant registered: ${c.name}`);
    return this.json(res, 201, { client_id: c.id, client_name: c.name, redirect_uris: c.redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], client_id_issued_at: Math.floor(Date.now() / 1000) });
  }
  authParams(q) {
    const client = q.client_id && this.store.assistClient(q.client_id);
    const redirect = q.redirect_uri;
    if (!client) return { error: 'This assistant is not registered with the box. Add the connector again.' };
    if (!redirect || !client.redirect_uris.includes(redirect)) return { error: 'The assistant asked to be sent back to an address it did not register.' };
    if (q.response_type !== 'code') return { client, redirect, error: 'unsupported_response_type' };
    if (!q.code_challenge || (q.code_challenge_method || 'S256') !== 'S256') return { client, redirect, error: 'PKCE (S256) is required.' };
    const scope = String(q.scope || 'read edit').split(/[\s+]+/).filter(s => ['read', 'edit'].includes(s));
    return { client, redirect, scope: scope.length ? scope : ['read', 'edit'], challenge: q.code_challenge, state: q.state || '' };
  }
  authorizeGet(req, res, url) {
    const q = Object.fromEntries(url.searchParams);
    const a = this.authParams(q);
    if (a.error && !a.redirect) return this.html(res, 400, this.page('Cannot sign in', `<p class="err">${esc(a.error)}</p>`));
    if (a.error) return this.back(res, a.redirect, { error: 'invalid_request', error_description: a.error, state: q.state });
    if (this.mode() === 'off') return this.html(res, 403, this.page('AI assistants are off', '<p>AI assistants are turned off here. Turn them on under ${esc(this.settingsHint())}, then try again.</p>'));
    return this.html(res, 200, this.consentPage(q, a, ''));
  }
  async authorizePost(req, res, url) {
    const q = { ...Object.fromEntries(url.searchParams), ...(await this.readForm(req)) };
    const a = this.authParams(q);
    if (a.error && !a.redirect) return this.html(res, 400, this.page('Cannot sign in', `<p class="err">${esc(a.error)}</p>`));
    if (a.error) return this.back(res, a.redirect, { error: 'invalid_request', error_description: a.error, state: q.state });
    if (q.decision !== 'allow') return this.back(res, a.redirect, { error: 'access_denied', state: a.state });
    if (this.mode() === 'off') return this.back(res, a.redirect, { error: 'access_denied', error_description: 'AI assistants are turned off on this box', state: a.state });
    const now = Date.now();
    this.fails = this.fails.filter(t => t > now - 15 * 60000);
    if (this.fails.length >= 10) return this.html(res, 429, this.consentPage(q, a, 'Too many tries. Wait 15 minutes.'));
    const ok = this.checkPassword(String(q.password || ''));
    if (ok === 'unset') return this.html(res, 409, this.consentPage(q, a, 'Set the password first.'));
    if (!ok) { this.fails.push(now); return this.html(res, 401, this.consentPage(q, a, 'Wrong password.')); }
    const scope = this.mode() === 'read' ? ['read'] : a.scope;
    const code = b64url(crypto.randomBytes(24));
    this.codes.set(code, { client_id: a.client.id, redirect: a.redirect, challenge: a.challenge, scope, exp: now + CODE_TTL });
    for (const [k, v] of this.codes) if (v.exp < now) this.codes.delete(k);
    this.onAllowed(a.client, scope);
    this.logInfo(`AI assistant allowed: ${a.client.name} (${scope.join(' ')})`);
    return this.back(res, a.redirect, { code, state: a.state });
  }
  back(res, redirect, params) {
    const u = new URL(redirect);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
    res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store' });
    res.end();
  }
  async token(req, res) {
    const b = await this.readForm(req);
    const now = Date.now();
    const days = Math.max(1, Number(this.tokenDays()) || 90);
    const issue = (client_id, scope) => {
      const access = 'edg_' + b64url(crypto.randomBytes(32)), refresh = 'edr_' + b64url(crypto.randomBytes(32));
      this.store.addAssistToken({ hash: sha256(access), client_id, kind: 'access', scope: scope.join(' '), expires: now + days * 86400000 });
      this.store.addAssistToken({ hash: sha256(refresh), client_id, kind: 'refresh', scope: scope.join(' '), expires: now + 2 * days * 86400000 });
      this.store.pruneAssistTokens();
      return this.json(res, 200, { access_token: access, token_type: 'Bearer', expires_in: days * 86400, refresh_token: refresh, scope: scope.join(' ') });
    };
    if (this.mode() === 'off') return this.json(res, 400, { error: 'invalid_grant', error_description: 'AI assistants are turned off on this box' });
    if (b.grant_type === 'authorization_code') {
      const c = this.codes.get(b.code);
      this.codes.delete(b.code); // one use only
      if (!c || c.exp < now) return this.json(res, 400, { error: 'invalid_grant', error_description: 'code unknown or expired' });
      if (b.client_id && b.client_id !== c.client_id) return this.json(res, 400, { error: 'invalid_grant', error_description: 'client mismatch' });
      if (b.redirect_uri && b.redirect_uri !== c.redirect) return this.json(res, 400, { error: 'invalid_grant', error_description: 'redirect mismatch' });
      if (!b.code_verifier || b64url(crypto.createHash('sha256').update(b.code_verifier).digest()) !== c.challenge) return this.json(res, 400, { error: 'invalid_grant', error_description: 'PKCE check failed' });
      return issue(c.client_id, c.scope);
    }
    if (b.grant_type === 'refresh_token') {
      const t = b.refresh_token && this.store.assistToken(sha256(b.refresh_token));
      if (!t || t.kind !== 'refresh' || t.expires < now) return this.json(res, 400, { error: 'invalid_grant', error_description: 'refresh token unknown or expired' });
      if (b.client_id && b.client_id !== t.client_id) return this.json(res, 400, { error: 'invalid_grant' });
      this.store.deleteAssistToken(t.hash);
      let scope = String(t.scope || 'read').split(' ');
      if (this.mode() === 'read') scope = ['read'];
      return issue(t.client_id, scope);
    }
    return this.json(res, 400, { error: 'unsupported_grant_type' });
  }
  async revoke(req, res) {
    const b = await this.readForm(req);
    if (b.token) this.store.deleteAssistToken(sha256(String(b.token)));
    return this.json(res, 200, {});
  }
  // Who is calling /mcp? null = not signed in.
  bearer(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (!m) return null;
    const t = this.store.assistToken(sha256(m[1]));
    if (!t || t.kind !== 'access' || t.expires < Date.now()) return null;
    this.store.touchAssistToken(t.hash);
    const client = this.store.assistClient(t.client_id);
    return { client, scope: String(t.scope || 'read').split(' ') };
  }

  // ------------------------------------------------------------------ pages
  page(title, body) {
    const name = esc(this.productName());
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${name}</title>
${this.styles.map(s => `<link rel="stylesheet" href="${s}">`).join('')}</head><body>
<header class="hp-band"><div class="hp-logo"><img alt="HEAPY" src="${this.logo}"></div><div class="hp-band__title"><h1 class="hp-title"><span>${esc(this.serverName)}</span><span>${name}</span></h1></div></header>
<div class="login"><div class="hp-card"><div class="hp-card__head">${esc(title)}</div><div class="hp-card__body">${body}</div></div></div>
<footer class="hp-footer"><span class="hp-slashes"></span><span>HEAPY Edge · read-only BAS data collection</span></footer></body></html>`;
  }
  consentPage(q, a, err) {
    const host = (() => { try { return new URL(a.redirect).host; } catch { return a.redirect; } })();
    const hidden = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
      .filter(k => q[k] !== undefined).map(k => `<input type="hidden" name="${k}" value="${esc(q[k])}">`).join('');
    const can = this.consentText(this.mode() === 'read' || !a.scope.includes('edit'));
    return this.page('Allow an AI assistant?', `
<p><b>${esc(a.client.name)}</b> wants to connect to ${esc(this.productName())} as you. It will be sent back to <span class="hp-num">${esc(host)}</span>.</p>
<p class="small">With your permission it can ${can} Everything it changes appears in the audit log. You can disconnect it any time under ${esc(this.settingsHint())}.</p>
<form method="post" action="/oauth/authorize">${hidden}
<label class="hp-label" for="pw">Setup page password</label>
<input class="hp-input wide" id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
<p class="err">${esc(err)}</p>
<button class="hp-btn hp-btn--primary" type="submit" name="decision" value="allow">Allow</button>
<button class="hp-btn" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
</form>`);
  }

  // -------------------------------------------------------------------- MCP
  async mcp(req, res) {
    const b = this.base(req);
    const chal = { 'www-authenticate': `Bearer resource_metadata="${b}/.well-known/oauth-protected-resource"` };
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id' }); return res.end(); }
    if (req.method === 'DELETE') return this.json(res, 200, {});
    if (req.method !== 'POST') return this.json(res, 405, { error: 'POST JSON-RPC here; this box does not stream' }, { allow: 'POST, DELETE' });
    if (this.mode() === 'off') return this.json(res, 403, { error: 'AI assistants are turned off' });
    const who = this.bearer(req);
    if (!who) return this.json(res, 401, { error: 'sign in first' }, chal);
    const body = await this.readJson(req);
    if (!body) return this.json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'bad JSON' } });
    const msgs = Array.isArray(body) ? body : [body];
    const out = [];
    for (const m of msgs) {
      if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') { out.push({ jsonrpc: '2.0', id: m && m.id !== undefined ? m.id : null, error: { code: -32600, message: 'bad request' } }); continue; }
      if (m.id === undefined) { this.notify(m); continue; }  // notification: no answer
      try { out.push({ jsonrpc: '2.0', id: m.id, result: await this.rpc(m, who) }); }
      catch (e) { out.push({ jsonrpc: '2.0', id: m.id, error: { code: e.code || -32603, message: e.message } }); }
    }
    if (!out.length) { res.writeHead(202, { 'access-control-allow-origin': '*' }); return res.end(); }
    return this.json(res, 200, Array.isArray(body) ? out : out[0]);
  }
  notify() { /* initialized, cancelled: nothing to do */ }
  async rpc(m, who) {
    const p = m.params || {};
    switch (m.method) {
      case 'initialize': {
        const v = PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0];
        return { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: this.serverName, title: this.productName(), version: this.version }, instructions: this.instructions(who) };
      }
      case 'ping': return {};
      case 'tools/list': return { tools: this.tools(who).map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema })) };
      case 'tools/call': {
        const t = this.tools(who).find(x => x.name === p.name);
        if (!t) throw Object.assign(new Error(`unknown tool ${p.name}`), { code: -32602 });
        try {
          const r = await t.run(p.arguments || {}, who);
          return { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }], structuredContent: typeof r === 'object' ? r : undefined, isError: false };
        } catch (e) {
          return { content: [{ type: 'text', text: e.message }], isError: true };
        }
      }
      case 'resources/list': return { resources: [] };
      case 'prompts/list': return { prompts: [] };
      default: throw Object.assign(new Error(`method not found: ${m.method}`), { code: -32601 });
    }
  }
}

module.exports = { McpService, PROTOCOLS, b64url, sha256, esc };
