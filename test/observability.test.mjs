import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFeedDelivery, confirmCheckChange, evaluateFallback, evaluateIngestion, evaluateKernelMemory, evaluateNetlifyReadiness, freshness, check, loadAiOperationTotals, loadPublishingHistory } from '../src/checks.mjs';
import { updateState, newState } from '../src/state.mjs';
import { verifyClaims, authenticator } from '../src/auth.mjs';
import { renderDailyReport } from '../src/report.mjs';

const time = Date.parse('2026-12-07T13:07:00Z');
const minutes = 60_000;
const row = (offset, reason) => ({ ai_provider: 'openai', reviewed_at: new Date(time + offset).toISOString(), reason });

test('AI operation totals count both providers and distinguish zero from unavailable data', async () => {
  const hours24 = 24 * 60 * minutes;
  const usage = (started, local, openai) => ({
    run_started_at: new Date(started).toISOString(), local_ai_call_count: local, openai_call_count: openai,
  });
  const response = usageRunRows => ({ rows: [{ usageRunRows }] });
  const totals = await loadAiOperationTotals(time, async (operation, options) => {
    assert.equal(operation, 'load-admin-ai-usage');
    assert.equal(options.since, new Date(time - hours24).toISOString());
    return response([usage(time - hours24, 4, 0), usage(time - minutes, 2, 1), usage(time + 1, 99, 99)]);
  });
  assert.deepEqual(totals, { local: 6, openai: 1 });
  assert.deepEqual(await loadAiOperationTotals(time, async () => response([])), { local: 0, openai: 0 });
  assert.equal(await loadAiOperationTotals(time, async () => response([usage(time, 6, null)])), null);
  assert.equal(await loadAiOperationTotals(time, async (_, { limit }) => response(Array(limit))), null);
  assert.equal(await loadAiOperationTotals(time, async () => { throw new Error('Backend unavailable'); }), null);
});

test('OpenAI credit incident stays open until a later successful review', () => {
  const failed = row(-9, 'OpenAI request failed: 429');
  assert.equal(evaluateFallback([failed, row(-10, 'Accepted for positive tone')], time).level, 'critical');
  assert.match(evaluateFallback([failed], time).detail, /HTTP 429/);
  assert.equal(evaluateFallback([failed, row(-5, 'Rejected for tone')], time).level, 'ok');
  assert.equal(evaluateFallback([], time).level, 'unknown');
});

test('publishing can be stale even with a healthy scheduled run', () => {
  const runs = [{ run_source: 'scheduled', run_started_at: new Date(time - 3 * minutes).toISOString(), success: true, shard_index: 1 }];
  assert.equal(evaluateIngestion(runs, time).level, 'ok');
  assert.equal(freshness('publishing', '2026-11-25T16:10:58Z', time, 360 * minutes, 720 * minutes, 'Last article').level, 'critical');
});

test('a later publication does not reset persistent feed delivery lag', () => {
  const observed = new Date(time - 20 * minutes).toISOString();
  const description = { current: 'Aligned', pending: 'Feed is lagging' };
  const first = compareFeedDelivery('databaseFeed', new Date(time - 7 * minutes).toISOString(), observed, time, description);
  assert.equal(first.level, 'warning');
  const later = compareFeedDelivery('databaseFeed', new Date(time + 9 * minutes).toISOString(), observed, time + 10 * minutes, description, first);
  assert.equal(later.level, 'critical');
  assert.equal(later.metrics.firstMissing, first.metrics.firstMissing);
  const aligned = compareFeedDelivery('databaseFeed', later.metrics.expectedLatest, later.metrics.expectedLatest, time + 10 * minutes, description, later);
  assert.equal(aligned.level, 'ok');
  assert.equal(aligned.metrics.firstMissing, undefined);
});

test('brief edge inconsistency does not open an incident, while consecutive lag does', () => {
  const healthy = check('edge', 'ok', 'Aligned');
  const lagging = check('edge', 'critical', 'Feed is lagging');
  const first = confirmCheckChange(lagging, healthy);
  assert.equal(first.level, 'ok');
  assert.equal(confirmCheckChange(healthy, first).pending, undefined);
  const second = confirmCheckChange(lagging, first);
  assert.equal(second.level, 'ok');
  assert.equal(confirmCheckChange(lagging, second).level, 'critical');
  assert.match(confirmCheckChange(healthy, lagging).detail, /Confirming recovery/);
});

test('edge lag allows two hours and retains warning and critical thresholds', () => {
  const expected = new Date(time).toISOString();
  const observed = new Date(time - 4 * 60 * minutes).toISOString();
  const description = { current: 'Current', pending: 'Behind' };
  for (const id of ['edge', 'localizedEdge']) {
    const state = newState();
    const checkAt = age => compareFeedDelivery(id, expected, observed, time + age * minutes, description);
    updateState(state, [checkAt(120)], time + 120 * minutes, 23);
    assert.equal(state.incidents[id], undefined);
    assert.equal(checkAt(179).level, 'ok');
    assert.equal(checkAt(180).level, 'warning');
    assert.equal(checkAt(359).level, 'warning');
    assert.equal(checkAt(360).level, 'critical');
  }
  assert.equal(compareFeedDelivery('readerFeed', expected, observed, time + 15 * minutes, description).level, 'critical');
});

test('Netlify standby verifies the production target and records build identity', () => {
  const payload = { ok: true, ready: true, deploymentTarget: 'netlify-production', sourceCommit: 'abcdef123', buildId: '10-1', productionWritesPaused: true };
  assert.deepEqual(evaluateNetlifyReadiness(payload).metrics, { sourceCommit: 'abcdef123', buildId: '10-1' });
  assert.equal(evaluateNetlifyReadiness(payload).level, 'ok');
  assert.equal(evaluateNetlifyReadiness({ ...payload, ready: false }).level, 'warning');
  assert.equal(evaluateNetlifyReadiness({ ...payload, deploymentTarget: 'vercel-production' }).level, 'warning');
});
test('kernel memory check distinguishes fresh process kills from old evidence and duplicate log lines', () => {
  const now = Date.parse('2026-01-01T01:00:00Z');
  const old = 'Dec 29 00:00:00 vps kernel: Memory cgroup out of memory: Killed process 11 (next-server)';
  const recent = 'Dec 31 23:00:00 vps kernel: Memory cgroup out of memory: Killed process 21 (next-server)';
  const invocation = 'Dec 31 23:00:00 vps kernel: next-server invoked oom-killer';
  const evidence = { available: true, _collector_cache: { collected_at: new Date(now).toISOString() } };
  assert.equal(evaluateKernelMemory({ ...evidence, recent_lines: [old] }, now).level, 'ok');
  const result = evaluateKernelMemory({ ...evidence, recent_lines: [old, recent, invocation] }, now);
  assert.equal(result.level, 'warning');
  assert.equal(result.metrics.kills24h, 1);
  assert.equal(result.metrics.lastKill, '2025-12-31T23:00:00.000Z');
});

test('incident email is deduplicated, unknown evidence does not resolve it, and recovery sends once', () => {
  const state = newState();
  updateState(state, [check('website', 'critical', 'HTTP 503')], time, 23);
  updateState(state, [check('website', 'critical', 'HTTP 502')], time + minutes, 23);
  updateState(state, [check('website', 'unknown', 'No evidence')], time + 2 * minutes, 23);
  assert.equal(state.outbox.length, 1);
  assert.equal(state.incidents.website.level, 'critical');
  updateState(state, [check('website', 'ok', 'HTTP 200')], time + 3 * minutes, 23);
  assert.equal(state.outbox.length, 2);
  assert.match(state.outbox[1].subject, /Recovered/);
});

test('daily report uses New York time and is queued once even after the scheduled minute', () => {
  const state = newState();
  updateState(state, [], time - 8 * minutes);
  assert.equal(state.outbox.length, 0);
  updateState(state, [], time);
  updateState(state, [], time + minutes);
  assert.deepEqual(state.outbox.map(message => message.id), ['daily/2026-12-07']);
  assert.match(state.outbox[0].html, /<h1[^>]*>Daily status<\/h1>/);
  assert.match(state.outbox[0].text, /NutsNews Daily Status/);
});

test('publishing chart counts Eastern calendar dates and distinguishes unavailable history from zero', async () => {
  const now = Date.parse('2026-12-08T01:00:00Z');
  const rows = [
    { id: 'future', published_on_site_at: '2026-12-08T02:00:00Z' },
    { id: 'today', published_on_site_at: '2026-12-08T00:15:00Z' },
    { id: 'today', published_on_site_at: '2026-12-08T00:15:00Z' },
    { id: 'yesterday', published_on_site_at: '2026-12-07T04:59:59Z' },
    { id: 'too-old', published_on_site_at: '2026-12-01T04:59:59Z' },
  ];
  const history = await loadPublishingHistory(now, async () => rows);
  assert.deepEqual(history.days.map(day => day.date), [
    '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07',
  ]);
  assert.deepEqual(history.days.map(day => day.count), [0, 0, 0, 0, 0, 1, 1]);
  assert.equal(await loadPublishingHistory(now, async () => { throw new Error('Backend unavailable'); }), null);
});

test('Gmail report leads with issues, presents chart values and escapes externally supplied text', () => {
  const state = newState();
  state.generatedAt = new Date(time).toISOString();
  state.checks = [
    check('articleApi', 'ok', 'Article API healthy', { titles: ['An <img> & a story'] }),
    check('publishing', 'ok', 'Publishing healthy', { last24Hours: 6, last7Days: 13 }),
    check('localAI', 'warning', 'HTTP 530'),
    check('fallback', 'ok', 'OpenAI served the latest review'),
    check('sources', 'ok', '38 of 49 feeds succeeded', { active: 49, healthy: 38, problems: [{ source: 'Source <one>', status: 'HTTP 403' }] }),
    check('host', 'ok', 'VPS healthy', { disk: 22, memory: 77, load: 6 }),
  ];
  const report = renderDailyReport(state, { days: [{ date: '2026-12-07', count: 6 }] });
  assert.ok(report.html.indexOf('1 check needs attention') < report.html.indexOf('Publishing by day'));
  assert.match(report.html, /An &lt;img&gt; &amp; a story/);
  assert.match(report.html, /Source &lt;one&gt;/);
  assert.match(report.html, /OpenAI fallback is working/);
  assert.match(report.html, /RSS fetch success[\s\S]*78%/);
  assert.match(report.html, /bgcolor="#7d3d20"/);
  assert.match(report.text, /Dec 7 · 6 public articles/);
  assert.doesNotMatch(report.html, /<img|<svg|<script|failures24h|\{"/);
  assert.doesNotMatch(report.text, /\{"/);
});

test('Google verified email and nonce must match the configured account and login', () => {
  const options = { clientId: 'client', email: 'allowed@example.test', nonce: 'nonce', now: time };
  const claims = {
    iss: 'https://accounts.google.com', sub: 'subject', aud: 'client', nonce: 'nonce',
    email: 'allowed@example.test', email_verified: true, exp: time / 1000 + 100, iat: time / 1000 - 10,
  };
  assert.equal(verifyClaims(claims, options), true);
  for (const overrides of [{ email: 'other@example.test' }, { email_verified: false }, { aud: 'other' }, { nonce: 'other' }, { exp: time / 1000 - 1 }]) {
    assert.equal(verifyClaims({ ...claims, ...overrides }, options), false);
  }
});

test('OAuth requests use a secure transient cookie, PKCE and the exact registered callback', async () => {
  const auth = authenticator({
    clientId: 'client', clientSecret: 'secret', signingKey: 'a-long-session-secret-not-for-production',
    publicOrigin: 'https://observability.nutsnews.com', email: 'allowed@example.test',
  });
  const result = auth.login();
  const url = new URL(result.location);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://observability.nutsnews.com/api/auth/callback/google');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(result.cookie, /__Host-.*; Secure; HttpOnly; SameSite=Lax/);
  assert.equal(auth.signedIn({ cookie: '__Host-nutsnews-observability=fake' }), false);
  const forged = await auth.callback({}, new URL('https://observability.nutsnews.com/api/auth/callback/google?state=forged&code=forged'));
  assert.equal(forged.status, 403);
});
