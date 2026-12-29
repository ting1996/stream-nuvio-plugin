#!/usr/bin/env node
/**
 * ShowBox share-bridge relay — Cloudflare bypass for the Nuvio plugin.
 *
 * The default bridge (https://www.showbox.media/index/share_link) sits behind a
 * Cloudflare managed challenge that blocks non-browser clients on many networks
 * (including some residential ISPs). This relay forwards the request straight to
 * the showbox.media ORIGIN server (40.160.33.57, SafeLine WAF) with the proper
 * Host header and TLS verification disabled — Cloudflare is never involved, so
 * the relay works from any host (VPS, home server, your PC).
 *
 * Usage:
 *   node relay/server.cjs [port]        (default port: 8788, or set PORT env)
 *
 * Then in Nuvio -> Settings -> Plugins -> ShowBox / FebBox -> Settings:
 *   Share Bridge Relay URL = http://<this-host>:8788/index/share_link
 *
 * The plugin tries the relay BEFORE the default bridge, so once configured the
 * CF-challenged default is only used if the relay is unreachable.
 */
'use strict';

const http = require('http');
const https = require('https');

const ORIGIN_IP = '40.160.33.57';
const ORIGIN_HOST = 'www.showbox.media';
const ORIGIN_PATH = '/index/share_link';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const port = parseInt(process.argv[2] || process.env.PORT || '8788', 10);

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) {
    sendJson(res, 400, { code: -1, msg: 'bad request' });
    return;
  }
  if (u.pathname !== ORIGIN_PATH && u.pathname !== '/') {
    sendJson(res, 404, { code: -1, msg: 'not found' });
    return;
  }
  const id = u.searchParams.get('id') || '';
  const type = u.searchParams.get('type') || '';
  if (!id || !type) {
    // mirror the upstream app's own validation message
    sendJson(res, 200, { code: 0, msg: 'not id or type' });
    return;
  }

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
        'Content-Type': ur.headers['content-type'] || 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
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
});

server.listen(port, () => {
  console.log('showbox share-bridge relay listening on :' + port);
  console.log('origin: https://' + ORIGIN_IP + ORIGIN_PATH + ' (Host: ' + ORIGIN_HOST + ', TLS verify off)');
  console.log('point the plugin Share Bridge Relay URL at: http://<this-host>:' + port + ORIGIN_PATH);
});