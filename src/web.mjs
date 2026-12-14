import { createServer } from 'node:http';
import { authenticator, callbackPath, cookie, sessionCookie } from './auth.mjs';
import { loadState } from './state.mjs';
import { createAdminGateway, isAdminPath } from './admin-gateway.mjs';

const env = process.env;
const publicOrigin = env.PUBLIC_ORIGIN || 'https://observability.nutsnews.com';
const stateDir = env.OBSERVABILITY_STATE_DIR || '/var/lib/nutsnews-observability';
const port = Number(env.PORT || 4727);
for (const name of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'SESSION_SIGNING_KEY', 'ALLOWED_EMAIL']) {
  if (!env[name]) throw new Error(`Missing ${name}`);
}
if (Buffer.byteLength(env.SESSION_SIGNING_KEY) < 32) throw new Error('SESSION_SIGNING_KEY is too short');
if (new URL(publicOrigin).protocol !== 'https:') throw new Error('PUBLIC_ORIGIN must use HTTPS');

const auth = authenticator({
  clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
  signingKey: env.SESSION_SIGNING_KEY, publicOrigin, email: env.ALLOWED_EMAIL,
});
const adminGateway = env.ADMIN_ORIGIN_SIGNING_KEY_FILE && createAdminGateway({
  keyFile: env.ADMIN_ORIGIN_SIGNING_KEY_FILE, publicOrigin, email: env.ALLOWED_EMAIL.toLowerCase(),
});
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const levels = { ok: 'Healthy', warning: 'Degraded', critical: 'Critical', unknown: 'Unknown', recovered: 'Recovered' };
const timestamp = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const displayTime = value => Number.isFinite(Date.parse(value)) ? timestamp.format(new Date(value)) : 'Awaiting first check';
const stale = state => !state.generatedAt || Date.now() - Date.parse(state.generatedAt) > 120_000;
const countFormat = new Intl.NumberFormat('en-US');

const styles = `
:root{color-scheme:dark;--bg:#101411;--panel:#181e19;--stroke:#303b32;--muted:#b2bdb4;--text:#edf3ed;--accent:#d1f28c;--danger:#ffaeaa;--warning:#f2d28a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 system-ui,sans-serif}a{color:inherit}.shell{width:min(1150px,calc(100% - 40px));margin:auto}.top{border-bottom:1px solid var(--stroke);display:flex;justify-content:space-between;align-items:center;padding:17px 0}.brand{font-weight:720;font-size:19px;letter-spacing:.01em}.brand b{color:var(--accent)}.small,.muted{color:var(--muted)}.small{font-size:.82rem}.top form{margin:0}button,.button{background:transparent;border:1px solid var(--stroke);color:var(--text);padding:7px 13px;border-radius:7px;font:inherit;text-decoration:none;cursor:pointer}.button:hover,button:hover{border-color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:4px}.hero{padding:31px 0 24px;display:flex;justify-content:space-between;align-items:end;gap:20px}.hero h1{margin:0;font-size:clamp(32px,6vw,57px);line-height:1.08;letter-spacing:-.055em}.hero p{margin:8px 0 0}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.card{background:var(--panel);border:1px solid var(--stroke);border-radius:9px;padding:12px 15px}.card strong{display:block;font-size:24px;line-height:1.3}.card span{font-size:.85rem;color:var(--muted)}.grid{display:grid;grid-template-columns:1fr .57fr;gap:23px;margin:25px 0 48px;align-items:start}.panel{background:var(--panel);border:1px solid var(--stroke);border-radius:10px;overflow:hidden}.panel h2{font-size:1.1rem;margin:0;padding:15px 16px;border-bottom:1px solid var(--stroke)}.groups{margin:0}.groups h3{font-size:.77rem;font-weight:650;color:var(--muted);margin:0;padding:12px 16px 5px;letter-spacing:.06em;text-transform:uppercase}.groups+.groups{border-top:1px solid var(--stroke)}.rows{list-style:none;padding:0;margin:0 0 6px}.row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:center;padding:7px 16px 9px}.row strong,.row span.detail{display:block}.row span.detail{color:var(--muted);font-size:.83rem;overflow-wrap:anywhere}.pill{font-size:.76rem;white-space:nowrap;border:1px solid currentColor;border-radius:20px;padding:2px 8px}.ok,.recovered{color:var(--accent)}.warning{color:var(--warning)}.critical{color:var(--danger)}.unknown{color:var(--muted)}.events{list-style:none;padding:0;margin:0}.events li{padding:10px 16px;border-bottom:1px solid var(--stroke);overflow-wrap:anywhere}.events li:last-child{border-bottom:0}.events time{color:var(--muted);font-size:.8rem}.events p{margin:3px 0 0;font-size:.86rem;color:var(--muted)}.titles{padding:10px 17px;margin:0;list-style:none}.titles li{padding:5px 0}.subpanel{margin-top:14px}.notice{padding:10px 14px;border:1px solid var(--warning);border-radius:7px;color:var(--warning);margin-bottom:12px}.login{max-width:460px;margin:14vh auto;padding:25px 27px}.login h1{border:0;margin:10px 0 7px;font-size:35px;line-height:1.1;letter-spacing:-.045em}.login .button{display:inline-block;margin:12px 0}.signin{color:#172017;background:var(--accent);font-weight:700}.signin:hover{background:#e1ffa3}
@media(max-width:760px){.grid{grid-template-columns:1fr}.hero{display:block}.hero p{margin-top:11px}.cards{grid-template-columns:repeat(2,1fr)}}@media(max-width:470px){.shell{width:calc(100% - 24px)}.row{padding-inline:12px}.login{margin-inline:14px}}
`;

function layout(title, body, refresh = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="60">' : ''}<title>${escape(title)}</title><style>${styles}</style></head><body>${body}</body></html>`;
}

function loginPage(detail, returnTo) {
  const signinHref = returnTo ? `/signin?returnTo=${encodeURIComponent(returnTo)}` : '/signin';
  return layout('Sign in · NutsNews Observability', `<main class="panel login"><div class="brand"><b>Nuts</b>News</div><h1>Observability</h1><p class="muted">${escape(detail)}</p><a class="button signin" href="${signinHref}">Continue with Google</a></main>`);
}

function aiOperationsPanel(usage) {
  const totals = usage?.totals;
  const checkedAt = Number.isFinite(usage?.checkedAt) ? new Date(usage.checkedAt).toISOString() : null;
  return `<section class="panel subpanel"><h2>AI operations in the last 24 hours</h2>
<p class="titles muted">Article reviews and summary translations recorded by NutsNews Workers.</p>
${totals ? `<dl class="rows">
<div class="row"><dt>Local AI (primary)</dt><dd><strong>${countFormat.format(totals.local)}</strong></dd></div>
<div class="row"><dt>OpenAI (fallback)</dt><dd><strong>${countFormat.format(totals.openai)}</strong></dd></div>
</dl>` : '<p class="titles muted">Provider totals are unavailable.</p>'}
${checkedAt ? `<p class="titles small">Last checked <time datetime="${checkedAt}">${displayTime(checkedAt)}</time></p>` : ''}</section>`;
}

function dashboard(state) {
  const groups = Map.groupBy(state.checks, row => row.group);
  const count = level => state.checks.filter(row => row.level === level).length;
  const signal = state.checks.find(row => row.id === 'publishing')?.metrics;
  const titles = state.checks.find(row => row.id === 'articleApi')?.metrics?.titles ?? [];
  const rssProblems = state.checks.find(row => row.id === 'sources')?.metrics?.problems ?? [];
  const checks = [...groups].map(([group, rows]) => `<section class="groups"><h3>${escape(group)}</h3><ul class="rows">${rows.map(row => `<li class="row"><div><strong>${escape(row.label)}</strong><span class="detail">${escape(row.detail)}${row.durationMs === undefined ? '' : ` · ${row.durationMs} ms`}</span></div><span class="pill ${row.level}">${levels[row.level]}</span></li>`).join('')}</ul></section>`).join('');
  const timeline = [...Map.groupBy(state.history.slice(0, 30), event => `${event.id}/${event.level}`).values()].slice(0, 10)
    .map(([event, ...previous]) => `<li><time datetime="${escape(event.at)}">${displayTime(event.at)}</time><div><strong class="${event.level}">${levels[event.level]}</strong> · ${escape(event.label)}${previous.length ? ` · ${previous.length + 1} events` : ''}</div><p>${escape(event.detail)}</p></li>`).join('');
  const openIncidents = Object.entries(state.incidents).sort(([, a], [, b]) => Number(b.level === 'critical') - Number(a.level === 'critical'))
    .map(([id, incident]) => {
      const row = state.checks.find(check => check.id === id);
      return `<li><time datetime="${escape(incident.since)}">Open since ${displayTime(incident.since)}</time><div><strong class="${incident.level}">${levels[incident.level]}</strong> · ${escape(row?.label ?? id)}</div><p>${escape(row?.detail ?? 'Awaiting a new measurement')}</p></li>`;
    }).join('');
  const simpleList = items => `<ul class="titles">${items.map(text => `<li>${escape(text)}</li>`).join('')}</ul>`;
  return layout('NutsNews Observability', `<div class="shell"><header class="top"><span class="brand"><b>Nuts</b>News</span>${adminGateway ? '<a class="button" href="/admin">Admin dashboards</a>' : ''}<form method="post" action="/signout"><button type="submit">Sign out</button></form></header><main>
<section class="hero"><div><h1>Production health</h1><p class="muted">Live checks and incidents for NutsNews</p></div><p class="small">Last checked <time datetime="${escape(state.generatedAt)}">${displayTime(state.generatedAt)}</time></p></section>
${stale(state) ? '<p class="notice">Monitoring data is stale. Check the collector before relying on these results.</p>' : ''}
<div class="cards"><div class="card"><strong class="ok">${count('ok')}</strong><span>Healthy checks</span></div><div class="card"><strong class="warning">${count('warning')}</strong><span>Degraded checks</span></div><div class="card"><strong class="critical">${count('critical')}</strong><span>Critical checks</span></div><div class="card"><strong>${Number.isFinite(signal?.last24Hours) ? signal.last24Hours : '—'}</strong><span>Articles published in 24 hr</span></div></div>
<div class="grid"><section class="panel"><h2>Component checks</h2>${checks || '<p class="titles muted">The first monitoring cycle is pending.</p>'}</section><div>
<section class="panel"><h2>Open incidents</h2>${openIncidents ? `<ul class="events">${openIncidents}</ul>` : '<p class="titles muted">No incidents are open.</p>'}</section>
${aiOperationsPanel(state.aiUsage)}
<section class="panel subpanel"><h2>Recent incidents</h2>${timeline ? `<ul class="events">${timeline}</ul>` : '<p class="titles muted">No incident changes recorded.</p>'}</section>
${titles.length ? `<section class="panel subpanel"><h2>Latest public articles</h2>${simpleList(titles)}</section>` : ''}
${rssProblems.length ? `<section class="panel subpanel"><h2>RSS failures</h2>${simpleList(rssProblems.map(feed => `${feed.source} · ${feed.status}`))}</section>` : ''}
</div></div></main></div>`, true);
}

const headers = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
};

function respond(res, status, content, extra = {}) {
  res.writeHead(status, { ...headers, 'Content-Type': 'text/html; charset=utf-8', ...extra });
  res.end(content);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, publicOrigin);
    if (url.origin !== publicOrigin) return respond(res, 404, 'Not found');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const state = await loadState(stateDir);
      const mailFailure = state.email?.ok === false && Date.now() - Date.parse(state.email.failureSince) > 300_000;
      const healthy = !stale(state) && !mailFailure;
      return respond(res, healthy ? 200 : 503, healthy ? 'ok\n' : 'unavailable\n', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (req.method === 'GET' && url.pathname === '/signin') {
      const result = auth.login(url.searchParams.get('returnTo'));
      return respond(res, 303, '', { Location: result.location, 'Set-Cookie': result.cookie });
    }
    if (req.method === 'GET' && url.pathname === callbackPath) {
      const result = await auth.callback(req.headers, url);
      if (result.session) return respond(res, 303, '', { Location: result.returnTo, 'Set-Cookie': [result.clear, result.session] });
      return respond(res, 403, loginPage('Access is limited to the authorized Google account.'), { 'Set-Cookie': result.clear });
    }
    if (req.method === 'POST' && url.pathname === '/signout' && req.headers.origin === publicOrigin) {
      return respond(res, 303, '', { Location: '/', 'Set-Cookie': cookie(sessionCookie, '', 0) });
    }
    if (!auth.signedIn(req.headers)) {
      const returnTo = adminGateway && req.method === 'GET' && isAdminPath(url.pathname) ? url.pathname + url.search : undefined;
      return respond(res, 401, loginPage('Sign in with your authorized Google account.', returnTo));
    }
    if (adminGateway && req.method === 'GET' && url.pathname === '/admin/login') {
      return respond(res, 303, '', { Location: '/admin' });
    }
    if (adminGateway?.(req, res, url)) return;
    if (req.method !== 'GET' || url.pathname !== '/') return respond(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
    return respond(res, 200, dashboard(await loadState(stateDir)));
  } catch {
    return respond(res, 503, 'Service temporarily unavailable', { 'Content-Type': 'text/plain' });
  }
});

server.headersTimeout = 12_000;
server.requestTimeout = 15_000;
server.listen(port, '127.0.0.1', () => console.log(`Observability web is listening on loopback port ${port}`));
