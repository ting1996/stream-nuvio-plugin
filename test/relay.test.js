'use strict';

// Unit + HTTP integration tests for relay/server.cjs (central cookie manager & health checker).
// Run: node --test test/relay.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const relay = require('../relay/server.cjs');

function makeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'HS256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

async function startTestServer(opts) {
  const server = relay.createRelayServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('parseEnvCookies combines FEBBOX_COOKIES and numbered slots and deduplicates ui= prefix', () => {
  const env = {
    FEBBOX_COOKIES: 'ckA, ui=ckB\nckC; ',
    FEBBOX_COOKIE: 'ui=ckA',
    FEBBOX_COOKIE_2: 'ckD',
    FEBBOX_COOKIE_4: 'ckE'
  };
  assert.deepEqual(relay.parseEnvCookies(env), ['ckA', 'ckB', 'ckC', 'ckD', 'ckE']);
});

test('decodeJwtMeta extracts uid/exp/daysLeft/jwtExpired without exposing token', () => {
  const nowSec = 1_800_000_000;
  const jwt = makeJwt({ iat: nowSec - 100, exp: nowSec + 10 * 86400, data: { uid: 42, token: 'secret-tok' } });
  const meta = relay.decodeJwtMeta(jwt, nowSec);
  assert.equal(meta.uid, 42);
  assert.equal(meta.daysLeft, 10);
  assert.equal(meta.jwtExpired, false);
  assert.ok(!('token' in meta));

  const expired = relay.decodeJwtMeta(makeJwt({ exp: nowSec - 60, data: { uid: 7 } }), nowSec);
  assert.equal(expired.jwtExpired, true);

  const nonJwt = relay.decodeJwtMeta('opaque-cookie', nowSec);
  assert.equal(nonJwt.jwtExpired, false);
  assert.equal(nonJwt.uid, null);
});

test('GET / returns healthcheck JSON and /cookies fails closed when RELAY_TOKEN is unset', async () => {
  const srv = await startTestServer({ env: { FEBBOX_COOKIES: 'abc' } });
  try {
    const rootRes = await fetch(srv.baseUrl + '/');
    assert.equal(rootRes.status, 200);
    const rootBody = await rootRes.json();
    assert.equal(rootBody.code, 0);

    const optRes = await fetch(srv.baseUrl + '/cookies', { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.match(optRes.headers.get('access-control-allow-headers'), /Authorization/i);

    const cRes = await fetch(srv.baseUrl + '/cookies');
    assert.equal(cRes.status, 503);
    const hRes = await fetch(srv.baseUrl + '/health/cookies');
    assert.equal(hRes.status, 503);
  } finally {
    await srv.close();
  }
});

test('auth accepts Bearer, X-Relay-Token, and ?token= while rejecting bad/missing token', async () => {
  const nowSec = 1_800_000_000;
  const goodJwt = makeJwt({ exp: nowSec + 200 * 86400, data: { uid: 1001, token: 'tok-secret' } });
  const srv = await startTestServer({
    env: { RELAY_TOKEN: 'my-secret-token', FEBBOX_COOKIES: goodJwt },
    nowFn: () => nowSec * 1000,
    fetchUserInfo: async () => ({ httpStatus: 200, json: { code: 1 }, error: null })
  });
  try {
    assert.equal((await fetch(srv.baseUrl + '/cookies')).status, 401);
    assert.equal((await fetch(srv.baseUrl + '/cookies', { headers: { Authorization: 'Bearer wrong' } })).status, 401);

    const r1 = await fetch(srv.baseUrl + '/cookies', { headers: { Authorization: 'Bearer my-secret-token' } });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await r1.json()).cookies, [goodJwt]);

    const r2 = await fetch(srv.baseUrl + '/cookies', { headers: { 'X-Relay-Token': 'my-secret-token' } });
    assert.equal(r2.status, 200);

    const r3 = await fetch(srv.baseUrl + '/cookies?token=my-secret-token');
    assert.equal(r3.status, 200);
  } finally {
    await srv.close();
  }
});

test('/health/cookies checks live status, caches, filters /cookies, supports strict=1 and notify=1 without leaking secrets', async () => {
  let nowMs = 1_800_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const healthyJwt = makeJwt({ exp: nowSec + 120 * 86400, data: { uid: 1, token: 'tok1' } });
  const soonJwt = makeJwt({ exp: nowSec + 10 * 86400, data: { uid: 2, token: 'tok2' } });
  const revokedJwt = makeJwt({ exp: nowSec + 120 * 86400, data: { uid: 3, token: 'tok3' } });
  const expiredJwt = makeJwt({ exp: nowSec - 86400, data: { uid: 4, token: 'tok4' } });

  let probeCalls = 0;
  const webhookCalls = [];

  const srv = await startTestServer({
    env: {
      RELAY_TOKEN: 'relay-sec',
      FEBBOX_COOKIES: [healthyJwt, soonJwt, revokedJwt, expiredJwt].join(','),
      ALERT_WARN_DAYS: '30',
      ALERT_WEBHOOK_URL: 'https://hooks.example.test/alert'
    },
    nowFn: () => nowMs,
    fetchUserInfo: async (ck) => {
      probeCalls++;
      if (ck === revokedJwt) return { httpStatus: 200, json: { code: -1, msg: 'Please login' }, error: null };
      return { httpStatus: 200, json: { code: 1 }, error: null };
    },
    postWebhook: async (url, payload) => {
      webhookCalls.push({ url, payload });
      return { ok: true, status: 204 };
    }
  });

  try {
    // First /health/cookies call probes 3 non-expired cookies (expired skipped without network)
    const h1Res = await fetch(srv.baseUrl + '/health/cookies?strict=1&notify=1', {
      headers: { Authorization: 'Bearer relay-sec' }
    });
    assert.equal(h1Res.status, 503);
    const h1Text = await h1Res.text();
    for (const secret of [healthyJwt, soonJwt, revokedJwt, expiredJwt, 'tok1', 'tok2', 'tok3', 'tok4', 'relay-sec']) {
      assert.ok(!h1Text.includes(secret), 'health response must not leak secrets');
    }
    const h1 = JSON.parse(h1Text);
    assert.equal(probeCalls, 3);
    assert.equal(h1.ok, false);
    assert.equal(h1.notified, true);
    assert.deepEqual(h1.summary, { total: 4, healthy: 2, expiringSoon: 1, invalid: 2 });
    assert.equal(h1.cookies[0].status, 'valid');
    assert.equal(h1.cookies[1].status, 'expiring_soon');
    assert.equal(h1.cookies[2].status, 'revoked');
    assert.equal(h1.cookies[3].status, 'expired');

    // Webhook payload must also contain zero secrets
    assert.equal(webhookCalls.length, 1);
    const whText = JSON.stringify(webhookCalls[0].payload);
    assert.ok(!whText.includes(revokedJwt) && !whText.includes(expiredJwt) && !whText.includes('tok3'));
    assert.match(webhookCalls[0].payload.content, /FebBox Cookie Health Alert/);

    // Cached second call does not re-probe
    const h2Res = await fetch(srv.baseUrl + '/health/cookies', { headers: { Authorization: 'Bearer relay-sec' } });
    assert.equal(h2Res.status, 200);
    assert.equal(probeCalls, 3);

    // ?refresh=1 forces re-probe
    const h3Res = await fetch(srv.baseUrl + '/health/cookies?refresh=1', { headers: { Authorization: 'Bearer relay-sec' } });
    assert.equal(h3Res.status, 200);
    assert.equal(probeCalls, 6);

    // /cookies excludes both expired and cached-revoked cookies
    const cRes = await fetch(srv.baseUrl + '/cookies', { headers: { Authorization: 'Bearer relay-sec' } });
    assert.equal(cRes.status, 200);
    const cBody = await cRes.json();
    assert.deepEqual(cBody.cookies, [healthyJwt, soonJwt]);
  } finally {
    await srv.close();
  }
});
