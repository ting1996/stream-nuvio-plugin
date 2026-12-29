#!/usr/bin/env node
/**
 * ShowBox share-bridge relay + central FebBox cookie manager / health checker.
 *
 * Endpoints:
 *   GET /                           Healthcheck / backward-compat share-bridge root
 *   GET /index/share_link?id=&type= Forwards directly to showbox.media origin (CF bypass)
 *   GET /cookies                    (Auth: RELAY_TOKEN) Returns healthy non-expired cookies
 *   GET /health/cookies             (Auth: RELAY_TOKEN) Checks JWT expiry & FebCloud user_info
 *                                     ?refresh=1  bypass 5-min cache
 *                                     ?strict=1   return HTTP 503 if any cookie invalid/expiring
 *                                     ?notify=1   POST alert to ALERT_WEBHOOK_URL if unhealthy
 *
 * Env vars:
 *   PORT                Server port (default: 8788)
 *   RELAY_TOKEN         Secret token protecting /cookies and /health/cookies (fail closed if unset)
 *   FEBBOX_COOKIES      Comma/semicolon/newline-separated ui cookies (also reads FEBBOX_COOKIE, _2.._4)
 *   ALERT_WARN_DAYS     Days before JWT expiry to flag expiringSoon (default: 30)
 *   ALERT_WEBHOOK_URL   Optional Discord/Slack/generic webhook URL for ?notify=1 alerts
 *
 * Zero npm dependencies (Node stdlib only).
 */
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');

const ORIGIN_IP = '40.160.33.57';
const ORIGIN_HOST = 'www.showbox.media';
const ORIGIN_PATH = '/index/share_link';
const FEBCLOUD_USER_INFO_URL = 'https://www.febcloud.com/console/user_info';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_HEALTH_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_WARN_DAYS = 30;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, X-Relay-Token, Content-Type, Accept'
};

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders || {})
  });
  res.end(body);
}

function normalizeRawCookie(raw) {
  if (raw == null) return '';
  let c = String(raw).trim();
  if (!c) return '';
  if (c.indexOf('ui=') === 0) c = c.slice(3).trim();
  return c;
}

function parseEnvCookies(env) {
  const src = env || process.env;
  const list = [];
  const seen = new Set();
  const keys = ['FEBBOX_COOKIES', 'FEBBOX_COOKIE', 'FEBBOX_COOKIE_2', 'FEBBOX_COOKIE_3', 'FEBBOX_COOKIE_4'];
  for (const k of keys) {
    const val = src[k];
    if (!val) continue;
    for (const part of String(val).split(/[\r\n,;]+/)) {
      const normalized = normalizeRawCookie(part);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      list.push(normalized);
    }
  }
  return list;
}

function decodeJwtMeta(cookie, nowSec) {
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  const raw = normalizeRawCookie(cookie);
  const parts = raw.split('.');
  if (parts.length !== 3) {
    return { uid: null, iat: null, exp: null, expiresAt: null, daysLeft: null, jwtExpired: false };
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') {
      return { uid: null, iat: null, exp: null, expiresAt: null, daysLeft: null, jwtExpired: false };
    }
    const uid = (payload.data && payload.data.uid != null) ? payload.data.uid : null;
    const iat = typeof payload.iat === 'number' ? payload.iat : null;
    const exp = typeof payload.exp === 'number' ? payload.exp : null;
    const expiresAt = exp !== null ? new Date(exp * 1000).toISOString() : null;
    const daysLeft = exp !== null ? Math.floor((exp - now) / 86400) : null;
    const jwtExpired = exp !== null && exp <= now;
    return { uid, iat, exp, expiresAt, daysLeft, jwtExpired };
  } catch (e) {
    return { uid: null, iat: null, exp: null, expiresAt: null, daysLeft: null, jwtExpired: false };
  }
}

function timingSafeMatch(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function extractRequestToken(req, urlObj) {
  const auth = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (auth && typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m && m[1]) return m[1].trim();
  }
  const hdr = req.headers && (req.headers['x-relay-token'] || req.headers['X-Relay-Token']);
  if (hdr && typeof hdr === 'string') return hdr.trim();
  const qp = urlObj.searchParams.get('token');
  if (qp) return qp.trim();
  return '';
}

function defaultFetchUserInfo(cookie) {
  return new Promise((resolve) => {
    const req = https.request(FEBCLOUD_USER_INFO_URL, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        'x-requested-with': 'XMLHttpRequest',
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Referer': 'https://www.febcloud.com/',
        'Cookie': 'ui=' + normalizeRawCookie(cookie)
      },
      timeout: 10000
    }, (ur) => {
      let body = '';
      ur.on('data', (c) => { body += c; });
      ur.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (e) { json = null; }
        resolve({ httpStatus: ur.statusCode || 0, json, error: null });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => {
      resolve({ httpStatus: 0, json: null, error: e && e.message ? e.message : String(e) });
    });
    req.end();
  });
}

function defaultPostWebhook(webhookUrl, payload) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(webhookUrl); } catch (e) {
      resolve({ ok: false, error: 'invalid webhook url' });
      return;
    }
    const body = JSON.stringify(payload);
    const mod = target.protocol === 'http:' ? http : https;
    const req = mod.request(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 8000
    }, (ur) => {
      ur.resume();
      ur.on('end', () => {
        const status = ur.statusCode || 0;
        resolve({ ok: status >= 200 && status < 300, status });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('webhook timeout')); });
    req.on('error', (e) => {
      resolve({ ok: false, error: e && e.message ? e.message : String(e) });
    });
    req.write(body);
    req.end();
  });
}

async function checkCookieHealth(cookie, opts) {
  opts = opts || {};
  const nowSec = typeof opts.nowSec === 'number' ? opts.nowSec : Math.floor(Date.now() / 1000);
  const warnDays = typeof opts.warnDays === 'number' ? opts.warnDays : DEFAULT_WARN_DAYS;
  const fetchUserInfo = opts.fetchUserInfo || defaultFetchUserInfo;
  const meta = decodeJwtMeta(cookie, nowSec);
  const expiringSoon = meta.daysLeft !== null && !meta.jwtExpired && meta.daysLeft <= warnDays;

  if (meta.jwtExpired) {
    return {
      uid: meta.uid,
      valid: false,
      status: 'expired',
      httpStatus: 0,
      code: null,
      msg: 'JWT expired',
      expiresAt: meta.expiresAt,
      daysLeft: meta.daysLeft,
      expiringSoon: false
    };
  }

  const probe = await fetchUserInfo(cookie);
  const code = (probe && probe.json && probe.json.code != null) ? probe.json.code : null;
  const msg = (probe && probe.json && probe.json.msg) ? String(probe.json.msg) : (probe && probe.error ? probe.error : '');
  const httpStatus = (probe && probe.httpStatus) || 0;
  const valid = httpStatus === 200 && code === 1;
  let status = 'valid';
  if (!valid) {
    status = httpStatus === 0 ? 'network_error' : (code === -1 ? 'revoked' : 'invalid');
  } else if (expiringSoon) {
    status = 'expiring_soon';
  }

  return {
    uid: meta.uid,
    valid,
    status,
    httpStatus,
    code,
    msg,
    expiresAt: meta.expiresAt,
    daysLeft: meta.daysLeft,
    expiringSoon
  };
}

function buildAlertPayload(report) {
  const lines = [
    `FebBox Cookie Health Alert: ${report.summary.healthy}/${report.summary.total} healthy` +
      ` (${report.summary.invalid} invalid, ${report.summary.expiringSoon} expiring soon)`
  ];
  for (const c of report.cookies) {
    if (!c.valid || c.expiringSoon) {
      const uidLabel = c.uid != null ? `uid=${c.uid}` : 'uid=unknown';
      const expLabel = c.daysLeft !== null ? `${c.daysLeft}d left` : 'no exp';
      lines.push(`- Slot #${c.slot} (${uidLabel}): ${c.status}${c.msg ? ' - ' + c.msg : ''} (${expLabel})`);
    }
  }
  const text = lines.join('\n');
  return {
    content: text,
    text,
    summary: report.summary,
    cookies: report.cookies
  };
}

function createRelayServer(opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const fetchUserInfo = opts.fetchUserInfo || defaultFetchUserInfo;
  const postWebhook = opts.postWebhook || defaultPostWebhook;
  const cacheMs = typeof opts.cacheMs === 'number' ? opts.cacheMs : DEFAULT_HEALTH_CACHE_MS;
  const nowFn = opts.nowFn || (() => Date.now());
  const warnDays = Math.max(0, parseInt(env.ALERT_WARN_DAYS || String(DEFAULT_WARN_DAYS), 10) || DEFAULT_WARN_DAYS);

  let healthCache = null; // { timestampMs, report, validFlags }

  async function runHealthChecks(forceRefresh) {
    const cookies = parseEnvCookies(env);
    const nowMs = nowFn();
    const nowSec = Math.floor(nowMs / 1000);
    if (!forceRefresh && healthCache && (nowMs - healthCache.timestampMs) < cacheMs && healthCache.cookieCount === cookies.length) {
      return healthCache;
    }

    const entries = [];
    const validFlags = [];
    let healthy = 0;
    let expiringSoon = 0;
    let invalid = 0;

    for (let i = 0; i < cookies.length; i++) {
      const r = await checkCookieHealth(cookies[i], { nowSec, warnDays, fetchUserInfo });
      validFlags.push(r.valid);
      if (r.valid) healthy++;
      else invalid++;
      if (r.expiringSoon) expiringSoon++;
      entries.push({ slot: i + 1, ...r });
    }

    const report = {
      ok: cookies.length > 0 && invalid === 0 && expiringSoon === 0,
      checkedAt: new Date(nowMs).toISOString(),
      warnDays,
      summary: { total: cookies.length, healthy, expiringSoon, invalid },
      cookies: entries
    };
    healthCache = { timestampMs: nowMs, cookieCount: cookies.length, report, validFlags };
    return healthCache;
  }

  function requireRelayAuth(req, res, urlObj) {
    const expected = (env.RELAY_TOKEN || '').trim();
    if (!expected) {
      sendJson(res, 503, { ok: false, error: 'RELAY_TOKEN not configured' }, { 'Cache-Control': 'no-store' });
      return false;
    }
    const provided = extractRequestToken(req, urlObj);
    if (!timingSafeMatch(provided, expected)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' }, { 'Cache-Control': 'no-store' });
      return false;
    }
    return true;
  }

  function forwardShareBridge(res, id, type) {
    const options = {
      host: ORIGIN_IP,
      port: 443,
      path: ORIGIN_PATH + '?id=' + encodeURIComponent(id) + '&type=' + encodeURIComponent(type),
      method: 'GET',
      // The origin presents a self-signed fallback certificate when SNI does not
      // match a configured site — we connect by IP, so verification must be off.
      rejectUnauthorized: false,
      headers: {
        'Host': ORIGIN_HOST,
        'User-Agent': UA,
        'Accept': 'application/json',
        'Referer': 'https://www.showbox.media/'
      },
      timeout: 15000
    };

    const upstream = https.request(options, (ur) => {
      let body = '';
      ur.on('data', (c) => { body += c; });
      ur.on('end', () => {
        res.writeHead(ur.statusCode || 502, {
          ...CORS_HEADERS,
          'Content-Type': ur.headers['content-type'] || 'application/json; charset=utf-8'
        });
        res.end(body);
      });
    });
    upstream.on('timeout', () => { upstream.destroy(new Error('upstream timeout')); });
    upstream.on('error', (e) => {
      if (!res.headersSent) {
        sendJson(res, 502, { code: -1, msg: 'relay upstream error: ' + e.message });
      }
    });
    upstream.end();
  }

  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch (e) {
      sendJson(res, 400, { code: -1, msg: 'bad request' });
      return;
    }

    const pathname = u.pathname.replace(/\/+$/, '') || '/';

    // Central cookie pool for authenticated Nuvio devices
    if (pathname === '/cookies') {
      if (!requireRelayAuth(req, res, u)) return;
      const cookies = parseEnvCookies(env);
      const nowSec = Math.floor(nowFn() / 1000);
      const active = [];
      for (let i = 0; i < cookies.length; i++) {
        const meta = decodeJwtMeta(cookies[i], nowSec);
        if (meta.jwtExpired) continue;
        if (healthCache && healthCache.cookieCount === cookies.length && healthCache.validFlags[i] === false) {
          continue;
        }
        active.push(cookies[i]);
      }
      sendJson(res, 200, { ok: true, count: active.length, cookies: active }, { 'Cache-Control': 'no-store' });
      return;
    }

    // Cookie health check & optional webhook alert (never returns raw cookie strings)
    if (pathname === '/health/cookies') {
      if (!requireRelayAuth(req, res, u)) return;
      const refresh = u.searchParams.get('refresh') === '1';
      const strict = u.searchParams.get('strict') === '1';
      const notify = u.searchParams.get('notify') === '1';
      const state = await runHealthChecks(refresh);
      const report = { ...state.report };
      const unhealthy = report.summary.total === 0 || report.summary.healthy === 0 ||
                        report.summary.invalid > 0 || report.summary.expiringSoon > 0;

      if (notify && unhealthy && env.ALERT_WEBHOOK_URL) {
        const alertRes = await postWebhook(String(env.ALERT_WEBHOOK_URL).trim(), buildAlertPayload(report));
        report.notified = Boolean(alertRes && alertRes.ok);
      }

      const status = (strict && unhealthy) ? 503 : 200;
      sendJson(res, status, report, { 'Cache-Control': 'no-store' });
      return;
    }

    // Existing share-bridge routes
    if (pathname !== ORIGIN_PATH && pathname !== '/') {
      sendJson(res, 404, { code: -1, msg: 'not found' });
      return;
    }
    const id = u.searchParams.get('id') || '';
    const type = u.searchParams.get('type') || '';
    if (!id || !type) {
      // mirror the upstream app's own validation message (also used by Render healthcheck)
      sendJson(res, 200, { code: 0, msg: 'not id or type' });
      return;
    }
    forwardShareBridge(res, id, type);
  });
}

if (require.main === module) {
  const port = parseInt(process.argv[2] || process.env.PORT || '8788', 10);
  const server = createRelayServer();
  server.listen(port, () => {
    const cookieCount = parseEnvCookies(process.env).length;
    console.log('showbox share-bridge relay listening on :' + port);
    console.log('origin: https://' + ORIGIN_IP + ORIGIN_PATH + ' (Host: ' + ORIGIN_HOST + ', TLS verify off)');
    console.log('central cookies configured: ' + cookieCount + ' | RELAY_TOKEN: ' + (process.env.RELAY_TOKEN ? 'set' : 'NOT SET'));
  });
}

module.exports = {
  createRelayServer,
  parseEnvCookies,
  decodeJwtMeta,
  checkCookieHealth,
  buildAlertPayload,
  normalizeRawCookie
};
