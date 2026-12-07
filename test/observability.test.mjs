import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateFallback, evaluateIngestion, freshness, check } from '../src/checks.mjs';
import { updateState, newState } from '../src/state.mjs';
import { verifyClaims, authenticator } from '../src/auth.mjs';

const time = Date.parse('2026-12-07T13:07:00Z');
const minutes = 60_000;
const row = (offset, reason) => ({ ai_provider: 'openai', reviewed_at: new Date(time + offset).toISOString(), reason });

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
