'use strict';

// Unit + integration tests for the ShowBox/FebBox provider (providers/showbox.js).
// Deterministic: integration tests stub global fetch (no network, no live credentials).
//
// Run:  node --test test/showbox.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const sb = require('../providers/showbox.js');

/* ---------------- parseFileQualities ---------------- */

test('parseFileQualities extracts url/quality/name/size from .file_quality blocks', () => {
  const html = [
    '<div class="file_quality_list">',
    '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1080.m3u8" data-quality="1080p">',
    '<span class="name">1080p BluRay</span><span class="speed"><span>5.2 MB/s</span></span><span class="size">3.6 GB</span></div>',
    '<div class="file_quality" data-url="https://cdn.febcloud.com/v/720.m3u8" data-quality="720p">',
    '<span class="name">720p WEB-DL</span><span class="speed"><span>2.1 MB/s</span></span><span class="size">1.2 GB</span></div>',
    '</div>'
  ].join('');
  const out = sb.parseFileQualities(html);
  assert.equal(out.length, 2);
  assert.equal(out[0].url, 'https://cdn.febcloud.com/v/1080.m3u8');
  assert.equal(out[0].quality, '1080p');
  assert.equal(out[0].name, '1080p BluRay');
  assert.equal(out[0].size, '3.6 GB');
  assert.equal(out[1].url, 'https://cdn.febcloud.com/v/720.m3u8');
  assert.equal(out[1].quality, '720p');
});

test('parseFileQualities skips blocks without data-url and tolerates empty input', () => {
  assert.deepEqual(sb.parseFileQualities(''), []);
  assert.deepEqual(sb.parseFileQualities('<div class="file_quality" data-quality="noplink"></div>'), []);
});

/* ---------------- qualityFromLabel ---------------- */

test('qualityFromLabel maps known labels', () => {
  assert.equal(sb.qualityFromLabel('2160p'), '4K');
  assert.equal(sb.qualityFromLabel('4K'), '4K');
  assert.equal(sb.qualityFromLabel('UHD'), '4K');
  assert.equal(sb.qualityFromLabel('1080p'), '1080p');
  assert.equal(sb.qualityFromLabel('720p'), '720p');
  assert.equal(sb.qualityFromLabel('480p'), '480p');
  assert.equal(sb.qualityFromLabel('something-else'), '');
});

/* ---------------- episodeMatches & fileDisplayName ---------------- */

test('fileDisplayName prefers the live API field file_name and falls back to name', () => {
  assert.equal(sb.fileDisplayName({ file_name: 'Real.2010.mkv', name: 'Legacy.2010.mkv' }), 'Real.2010.mkv');
  assert.equal(sb.fileDisplayName({ name: 'Legacy.2010.mkv' }), 'Legacy.2010.mkv');
  assert.equal(sb.fileDisplayName({}), '');
  assert.equal(sb.fileDisplayName(null), '');
});

test('episodeMatches detects episode numbers in filenames', () => {
  assert.equal(sb.episodeMatches({ file_name: 'Show.S01E01.1080p.mkv' }, 1), true);
  assert.equal(sb.episodeMatches({ file_name: 'Show.S01E02.1080p.mkv' }, 1), false);
  assert.equal(sb.episodeMatches({ file_name: 'Show - Episode 3.mkv' }, 3), true);
  assert.equal(sb.episodeMatches({ file_name: 'Movie.2010.1080p.BluRay.mkv' }, 1), false);
  // legacy `name` field still supported via the defensive fallback
  assert.equal(sb.episodeMatches({ name: 'Show.S01E01.1080p.mkv' }, 1), true);
});

/* ---------------- Integration: full movie flow (mocked) ---------------- */

function mockFetch(routes, calls) {
  return async (url, opts) => {
    const u = String(url);
    const method = (opts && opts.method ? opts.method : 'GET').toUpperCase();
    if (calls) calls.push({ url: u, method, headers: (opts && opts.headers) || {} });
    for (const r of routes) {
      if (u.includes(r.match)) {
        const body = typeof r.res === 'function' ? r.res(u, opts) : r.res;
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
        };
      }
    }
    return { ok: false, status: 404, json: async () => null, text: async () => '' };
  };
}

const QUALITY_HTML = {
  html: [
    '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1080.m3u8" data-quality="1080p">',
    '<span class="name">1080p</span><span class="speed"><span>x</span></span><span class="size">3.6 GB</span></div>',
    '<div class="file_quality" data-url="https://cdn.febcloud.com/v/4k.m3u8" data-quality="2160p">',
    '<span class="name">4K</span><span class="speed"><span>x</span></span><span class="size">48 GB</span></div>'
  ].join('')
};

test('showboxStreams resolves a movie end-to-end (search -> bridge -> FebCloud) with cookie', async () => {
  const realFetch = global.fetch;
  const calls = [];
  const COOKIE_IN = '***' + 'def456';
  const routes = [
    { match: 'shegu.net', res: { code: 0, msg: '', total: 1, data: [{ id: 4059, box_type: 1, title: 'Inception' }] } },
    { match: 'showbox.media/index/share_link', res: { code: 0, data: { link: 'https://www.febbox.com/s/ABC123xyz' } } },
    { match: 'file_share_list', res: { code: 0, data: { file_list: [{ file_name: 'Inception.2010.1080p.BluRay.x264.mkv', fid: '111222', is_dir: 0 }] } } },
    { match: 'video_quality_list', res: QUALITY_HTML }
  ];
  global.fetch = mockFetch(routes, calls);
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  globalThis.SCRAPER_SETTINGS = { febboxCookie: COOKIE_IN };
  try {
    const streams = await sb.showboxStreams(
      { titles: ['Inception'], year: 2010, mediaType: 'movie', tmdbId: '27205' },
      'movie'
    );
    assert.ok(streams.length >= 1, 'expected at least one stream');
    const urls = streams.map(s => s.url);
    assert.ok(urls.includes('https://cdn.febcloud.com/v/1080.m3u8'), '1080p stream present');
    assert.ok(urls.includes('https://cdn.febcloud.com/v/4k.m3u8'), '4K stream present');
    assert.equal(streams[0].provider, 'ShowBox');
    // cookie must be sent to FebCloud as ui=<value> (build expected via concat — credential-like literals get masked by the tool layer)
    const febCall = calls.find(c => c.url.includes('file_share_list'));
    assert.ok(febCall, 'FebCloud file_share_list was called');
    assert.ok(String(febCall.headers.Cookie).indexOf('ui=') === 0, 'cookie header must start with ui=');
    assert.ok(String(febCall.headers.Cookie).indexOf(COOKIE_IN) >= 0, 'cookie header must carry the configured value');
    // bridge was called with the ShowBox id + box_type
    const bridgeCall = calls.find(c => c.url.includes('showbox.media/index/share_link'));
    assert.ok(bridgeCall && bridgeCall.url.includes('id=4059') && bridgeCall.url.includes('type=1'));
  } finally {
    global.fetch = realFetch;
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('showboxStreams returns no streams when the bridge is Cloudflare-blocked', async () => {
  const realFetch = global.fetch;
  const routes = [
    { match: 'shegu.net', res: { code: 0, data: [{ id: 4059, box_type: 1, title: 'Inception' }] } },
    { match: 'showbox.media/index/share_link', res: { code: 0, data: {} } } // no link -> null share key
  ];
  global.fetch = mockFetch(routes, null);
  try {
    const streams = await sb.showboxStreams(
      { titles: ['Inception'], year: 2010, mediaType: 'movie', tmdbId: '27205' },
      'movie'
    );
    assert.equal(streams.length, 0, 'bridge failure must yield no streams (graceful)');
  } finally {
    global.fetch = realFetch;
  }
});

test('showboxStreams returns no streams when search finds nothing', async () => {
  const realFetch = global.fetch;
  global.fetch = mockFetch([{ match: 'shegu.net', res: { code: 0, data: [] } }], null);
  try {
    const streams = await sb.showboxStreams(
      { titles: ['zzz-not-found-xyz'], year: 2020, mediaType: 'movie', tmdbId: '1' },
      'movie'
    );
    assert.equal(streams.length, 0);
  } finally {
    global.fetch = realFetch;
  }
});

/* ---------------- Integration: getStreams ENTRY POINT (runtime contract: tmdbId -> streams) ---------------- */

test('getStreams resolves a TMDB id end-to-end (TMDB title -> ShowBox -> bridge -> FebCloud)', async () => {
  const realFetch = global.fetch;
  const calls = [];
  const routes = [
    { match: 'api.themoviedb.org', res: { title: 'Kẻ Đánh Cắp Giấc Mơ', original_title: 'Inception', release_date: '2010-07-15' } },
    { match: 'shegu.net', res: { code: 0, data: [{ id: 4059, box_type: 1, title: 'Inception' }] } },
    { match: 'showbox.media/index/share_link', res: { code: 0, data: { link: 'https://www.febbox.com/s/ENTRY123' } } },
    { match: 'file_share_list', res: { code: 0, data: { file_list: [{ file_name: 'Inception.2010.1080p.BluRay.mkv', fid: 'f1', is_dir: 0 }] } } },
    { match: 'video_quality_list', res: { html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1080.m3u8" data-quality="1080p"><span class="name">1080p</span><span class="speed"><span>x</span></span><span class="size">3.6 GB</span></div>' } }
  ];
  global.fetch = mockFetch(routes, calls);
  const prevKey = globalThis.TMDB_API_KEY;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  globalThis.TMDB_API_KEY = 'test-tmdb-key';
  globalThis.SCRAPER_SETTINGS = { febboxCookie: 'entryc0okie' };
  try {
    const streams = await sb.getStreams('27205', 'movie');
    assert.ok(streams.length >= 1, 'entry point should yield streams');
    assert.ok(String(streams[0].url).includes('cdn.febcloud.com'), 'stream url comes from FebCloud');
    assert.equal(streams[0].provider, 'ShowBox');
    const tmdbCall = calls.find(c => c.url.includes('api.themoviedb.org'));
    assert.ok(tmdbCall && tmdbCall.url.includes('/movie/27205'), 'TMDB resolved by id');
  } finally {
    global.fetch = realFetch;
    globalThis.TMDB_API_KEY = prevKey;
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('getStreams returns no streams when the TMDB key is missing', async () => {
  const realFetch = global.fetch;
  const realKey = globalThis.TMDB_API_KEY;
  globalThis.TMDB_API_KEY = '';
  global.fetch = mockFetch([], null);
  try {
    const streams = await sb.getStreams('27205', 'movie');
    assert.equal(streams.length, 0);
  } finally {
    global.fetch = realFetch;
    globalThis.TMDB_API_KEY = realKey;
  }
});

/* ---------------- shareBridgeUrl & showboxShareKey ---------------- */

test('shareBridgeUrl resolves default, full URL, origin-only, and query-string URLs', () => {
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  try {
    delete globalThis.SCRAPER_SETTINGS;
    assert.equal(sb.shareBridgeUrl(), 'https://www.showbox.media/index/share_link');

    globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: '  ' };
    assert.equal(sb.shareBridgeUrl(), 'https://www.showbox.media/index/share_link');

    globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: 'https://mirror.example.com/custom/bridge/' };
    assert.equal(sb.shareBridgeUrl(), 'https://mirror.example.com/custom/bridge');

    globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: 'https://mirror.example.com/' };
    assert.equal(sb.shareBridgeUrl(), 'https://mirror.example.com/index/share_link');

    globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: 'https://proxy.example.com/share?region=us' };
    assert.equal(sb.shareBridgeUrl(), 'https://proxy.example.com/share?region=us');
  } finally {
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('showboxShareKey honors SCRAPER_SETTINGS.shareBridgeUrl, Referer, and existing query params', async () => {
  const realFetch = global.fetch;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  const calls = [];
  global.fetch = mockFetch([
    { match: 'proxy.example.com/share', res: { code: 0, data: { link: 'https://www.febcloud.com/s/CUSTOM99' } } }
  ], calls);
  globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: 'https://proxy.example.com/share?region=us' };
  try {
    const key = await sb.showboxShareKey(4059, 1);
    assert.equal(key, 'CUSTOM99');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://proxy.example.com/share?region=us&id=4059&type=1');
    assert.equal(calls[0].headers.Referer, 'https://proxy.example.com/');
  } finally {
    global.fetch = realFetch;
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('showboxShareKey warns and returns null on non-OK HTTP status and fetch errors', async () => {
  const realFetch = global.fetch;
  const realWarn = console.warn;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: 'https://bridge.example.com/index/share_link' };
  try {
    global.fetch = async () => ({ ok: false, status: 403, json: async () => null });
    assert.equal(await sb.showboxShareKey(4059, 1), null);
    assert.ok(warnings.some(w => w.includes('HTTP 403') && w.includes('bridge.example.com')), 'expected HTTP 403 warning');

    warnings.length = 0;
    global.fetch = async () => {
      const err = new TypeError('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    };
    assert.equal(await sb.showboxShareKey(4059, 1), null);
    assert.ok(warnings.some(w => w.includes('fetch failed') && w.includes('ECONNREFUSED')), 'expected fetch error + cause code warning');
  } finally {
    global.fetch = realFetch;
    console.warn = realWarn;
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

/* ---------------- Cloudflare bypass: layered bridge resolver ---------------- */

test('shareBridgeEndpoints orders relay -> default -> origin, with Host header on origin', () => {
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  try {
    delete globalThis.SCRAPER_SETTINGS;
    let eps = sb.shareBridgeEndpoints(4059, 1);
    assert.equal(eps.length, 2, 'no relay configured -> default + origin only');
    assert.equal(eps[0].label, 'default');
    assert.equal(eps[0].url, 'https://www.showbox.media/index/share_link?id=4059&type=1');
    assert.equal(eps[0].headers.Referer, 'https://www.showbox.media/');
    assert.equal(eps[1].label, 'origin');
    assert.equal(eps[1].url, 'https://40.160.33.57/index/share_link?id=4059&type=1');
    assert.equal(eps[1].headers.Host, 'www.showbox.media', 'origin layer must spoof the Host header');

    globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: 'https://relay.example.com/bridge' };
    eps = sb.shareBridgeEndpoints(4059, 1);
    assert.deepEqual(eps.map(e => e.label), ['relay', 'default', 'origin'], 'relay tried first when configured');
    assert.equal(eps[0].url, 'https://relay.example.com/bridge?id=4059&type=1');
    assert.equal(eps[0].headers.Referer, 'https://relay.example.com/');

    // relay identical to the default bridge -> no duplicate layer
    globalThis.SCRAPER_SETTINGS = { shareBridgeUrl: 'https://www.showbox.media/index/share_link' };
    eps = sb.shareBridgeEndpoints(4059, 1);
    assert.deepEqual(eps.map(e => e.label), ['default', 'origin']);
  } finally {
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('showboxShareKey falls back to the origin layer when the default bridge is Cloudflare-challenged', async () => {
  const realFetch = global.fetch;
  const realWarn = console.warn;
  const calls = [];
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  global.fetch = async (url, opts) => {
    const u = String(url);
    calls.push({ url: u, headers: (opts && opts.headers) || {} });
    if (u.includes('www.showbox.media')) {
      // Cloudflare managed challenge: 403 + HTML body
      return { ok: false, status: 403, json: async () => { throw new Error('not json'); } };
    }
    if (u.includes('40.160.33.57')) {
      return { ok: true, status: 200, json: async () => ({ code: 1, msg: 'success', data: { link: 'https://www.febbox.com/share/ORIGIN99' } }) };
    }
    return { ok: false, status: 404, json: async () => null };
  };
  try {
    const diag = {};
    const key = await sb.showboxShareKey(4059, 1, diag);
    assert.equal(key, 'ORIGIN99', 'origin layer must resolve the share key when CF blocks the default bridge');
    assert.equal(calls.length, 2, 'default tried first, then origin');
    assert.ok(calls[0].url.includes('www.showbox.media/index/share_link'));
    assert.ok(calls[1].url.includes('40.160.33.57/index/share_link'));
    assert.equal(calls[1].headers.Host, 'www.showbox.media', 'origin request carries the Host header');
    assert.equal(diag.error, null);
    assert.equal(diag.via, 'origin');
    assert.ok(warnings.some(w => w.includes('[default] failed') && w.includes('HTTP 403')), 'default-layer failure is logged');
  } finally {
    global.fetch = realFetch;
    console.warn = realWarn;
  }
});

test('showboxShareKey stops early with a clear diagnostic when the backend authoritatively has no share', async () => {
  const realFetch = global.fetch;
  const realWarn = console.warn;
  const calls = [];
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  // Exactly what the live origin returns for a catalog entry without uploaded files
  // (observed for Harry Potter 2026, id=23367&type=2): {"code":1,"msg":"success","data":{"link":""}}
  global.fetch = async (url, opts) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ code: 1, msg: 'success', data: { link: '' } }) };
  };
  try {
    const diag = {};
    const key = await sb.showboxShareKey(23367, 2, diag);
    assert.equal(key, null);
    assert.equal(diag.noShare, true);
    assert.match(diag.error, /no FebBox share for this title yet/);
    assert.match(diag.error, /id=23367/);
    assert.equal(calls.length, 1, 'must not waste attempts on layers that cannot answer differently');
    assert.ok(warnings.some(w => w.includes('no FebBox share')), 'clear warning logged');
  } finally {
    global.fetch = realFetch;
    console.warn = realWarn;
  }
});

test('fetchBridgeEndpoint does not classify non-success responses as noShare', async () => {
  const realFetch = global.fetch;
  try {
    // code=0 error shape (e.g. missing params) -> generic failure, layers keep trying
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ code: 0, msg: 'not id or type' }) });
    const r1 = await sb.fetchBridgeEndpoint({ label: 'default', url: 'https://x/index/share_link', headers: {} });
    assert.equal(r1.noShare, false);
    assert.equal(r1.key, null);
    // HTTP error -> generic failure
    global.fetch = async () => ({ ok: false, status: 403, json: async () => { throw new Error('html'); } });
    const r2 = await sb.fetchBridgeEndpoint({ label: 'default', url: 'https://x/index/share_link', headers: {} });
    assert.equal(r2.noShare, false);
    assert.match(r2.error, /HTTP 403/);
  } finally {
    global.fetch = realFetch;
  }
});

test('showboxShareKey returns null with aggregated per-layer diagnostics when every layer fails', async () => {
  const realFetch = global.fetch;
  const realWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  global.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  try {
    const diag = {};
    const key = await sb.showboxShareKey(4059, 1, diag);
    assert.equal(key, null);
    assert.match(diag.error, /share bridge failed at all 2 layer/);
    assert.match(diag.error, /default: fetch failed \(ECONNREFUSED\)/);
    assert.match(diag.error, /origin: fetch failed \(ECONNREFUSED\)/);
  } finally {
    global.fetch = realFetch;
    console.warn = realWarn;
  }
});

test('showboxStreams completes end-to-end via the origin layer when the default bridge is CF-blocked', async () => {
  const realFetch = global.fetch;
  const routes = [
    { match: 'shegu.net', res: { code: 0, data: [{ id: 4059, box_type: 1, title: 'Inception' }] } },
    { match: 'www.showbox.media/index/share_link', res: { ok: false, status: 403 } }, // CF challenge (handled below)
    { match: '40.160.33.57', res: { code: 1, data: { link: 'https://www.febbox.com/share/CFBYPASS' } } },
    { match: 'file_share_list', res: { code: 1, data: { file_list: [{ name: 'Inception.2010.1080p.BluRay.mkv', fid: 'f1', is_dir: 0 }] } } },
    { match: 'video_quality_list', res: { html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1080.m3u8" data-quality="1080p"><span class="name">1080p</span></div>' } }
  ];
  global.fetch = async (url, opts) => {
    const u = String(url);
    for (const r of routes) {
      if (u.includes(r.match)) {
        if (r.res && r.res.ok === false) return { ok: false, status: r.res.status, json: async () => { throw new Error('challenge html'); } };
        return { ok: true, status: 200, json: async () => r.res, text: async () => JSON.stringify(r.res) };
      }
    }
    return { ok: false, status: 404, json: async () => null };
  };
  try {
    const streams = await sb.showboxStreams({ titles: ['Inception'], year: 2010, mediaType: 'movie', tmdbId: '27205' }, 'movie');
    assert.ok(streams.length >= 1, 'streams resolve through the origin fallback');
    assert.ok(streams[0].url.includes('cdn.febcloud.com'));
  } finally {
    global.fetch = realFetch;
  }
});

/* ---------------- manifest.json & onSettings ---------------- */

test('manifest.json enables hasSettings on showbox scraper', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  const showbox = manifest.scrapers.find(s => s.id === 'showbox');
  assert.ok(showbox, 'showbox scraper entry present');
  assert.equal(showbox.hasSettings, true);
});

test('onSettings returns febboxCookie and shareBridgeUrl schema and binds globalThis.onSettings', async () => {
  assert.equal(globalThis.onSettings, sb.onSettings);
  const fields = await sb.onSettings();
  assert.ok(Array.isArray(fields) && fields.length >= 2);
  const cookieField = fields.find(f => f.key === 'febboxCookie');
  assert.ok(cookieField, 'febboxCookie field present');
  assert.equal(cookieField.type, 'text');
  assert.equal(cookieField.isPassword, true);
  const bridgeField = fields.find(f => f.key === 'shareBridgeUrl');
  assert.ok(bridgeField, 'shareBridgeUrl field present');
  assert.equal(bridgeField.type, 'text');
  const tmdbField = fields.find(f => f.key === 'tmdbApiKey');
  assert.ok(tmdbField, 'tmdbApiKey field present');
  assert.equal(tmdbField.type, 'text');
  assert.equal(tmdbField.isPassword, true);
  const debugField = fields.find(f => f.key === 'debugMode');
  assert.ok(debugField, 'debugMode field present');
  assert.equal(debugField.type, 'toggle');
  assert.equal(debugField.defaultValue, false);
});

test('getStreams uses SCRAPER_SETTINGS.tmdbApiKey fallback when global TMDB_API_KEY is missing', async () => {
  const realFetch = global.fetch;
  const prevKey = globalThis.TMDB_API_KEY;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  const calls = [];
  globalThis.TMDB_API_KEY = '';
  globalThis.SCRAPER_SETTINGS = { tmdbApiKey: 'settings-tmdb-key', febboxCookie: 'ck123' };
  global.fetch = mockFetch([
    { match: 'api.themoviedb.org', res: { title: 'Inception', original_title: 'Inception', release_date: '2010-07-15' } },
    { match: 'shegu.net', res: { code: 0, data: [{ id: 4059, box_type: 1, title: 'Inception' }] } },
    { match: 'showbox.media/index/share_link', res: { code: 0, data: { link: 'https://www.febcloud.com/s/FALLBACK1' } } },
    { match: 'file_share_list', res: { code: 0, data: { file_list: [{ file_name: 'Inception.2010.mkv', fid: 'f1', is_dir: 0 }] } } },
    { match: 'video_quality_list', res: { html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1080.m3u8" data-quality="1080p"><span class="name">1080p</span></div>' } }
  ], calls);
  try {
    const streams = await sb.getStreams('27205', 'movie');
    assert.equal(streams.length, 1);
    const tmdbCall = calls.find(c => c.url.includes('api.themoviedb.org'));
    assert.ok(tmdbCall && tmdbCall.url.includes('api_key=settings-tmdb-key'));
  } finally {
    global.fetch = realFetch;
    globalThis.TMDB_API_KEY = prevKey;
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('debugMode returns diagnostic item for missing TMDB key, bridge HTTP 403, and FebCloud errors without leaking cookie', async () => {
  const realFetch = global.fetch;
  const prevKey = globalThis.TMDB_API_KEY;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  const SECRET_COOKIE = 'super-secret-cookie-value';
  try {
    // (a) Missing TMDB key with debugMode: true
    globalThis.TMDB_API_KEY = '';
    globalThis.SCRAPER_SETTINGS = { febboxCookie: SECRET_COOKIE, debugMode: true };
    global.fetch = mockFetch([], null);
    let out = await sb.getStreams('27205', 'movie');
    assert.equal(out.length, 1);
    assert.ok(out[0].name.startsWith('Debug: '));
    assert.match(out[0].name, /TMDB_API_KEY missing/);
    assert.match(out[0].title, /TMDB_API_KEY missing/);
    assert.match(out[0].description, /TMDB_API_KEY missing/);
    assert.match(out[0].title, /cookie=yes/);
    assert.ok(!out[0].name.includes(SECRET_COOKIE));
    assert.ok(!out[0].title.includes(SECRET_COOKIE));

    // (a2) Default debugMode: false returns []
    globalThis.SCRAPER_SETTINGS = { febboxCookie: SECRET_COOKIE };
    out = await sb.getStreams('27205', 'movie');
    assert.equal(out.length, 0);

    // (b) Bridge HTTP 403 (all layers challenged/blocked)
    globalThis.SCRAPER_SETTINGS = { febboxCookie: SECRET_COOKIE, debugMode: true };
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 4059, box_type: 1, title: 'Inception' }] }) };
      return { ok: false, status: 403, json: async () => null };
    };
    out = await sb.showboxStreams({ titles: ['Inception'] }, 'movie');
    assert.equal(out.length, 1);
    assert.ok(out[0].name.startsWith('Debug: '));
    // aggregated diagnostics must name every failed layer (default + origin) with its status
    assert.match(out[0].name, /share bridge failed at all 2 layer/);
    assert.match(out[0].name, /default: HTTP 403/);
    assert.match(out[0].name, /origin: HTTP 403/);
    assert.ok(!out[0].name.includes(SECRET_COOKIE));
    assert.ok(!out[0].title.includes(SECRET_COOKIE));

    // (c) FebCloud file_share_list error
    global.fetch = mockFetch([
      { match: 'shegu.net', res: { code: 0, data: [{ id: 4059, box_type: 1, title: 'Inception' }] } },
      { match: 'showbox.media/index/share_link', res: { code: 0, data: { link: 'https://www.febcloud.com/s/KEY1' } } },
      { match: 'file_share_list', res: { code: -1, msg: 'Please login' } }
    ], null);
    out = await sb.showboxStreams({ titles: ['Inception'] }, 'movie');
    assert.equal(out.length, 1);
    assert.ok(out[0].name.startsWith('Debug: '));
    assert.match(out[0].name, /file_share_list/);
    assert.match(out[0].title, /file_share_list/);
    assert.match(out[0].title, /Please login/);
    assert.ok(!out[0].name.includes(SECRET_COOKIE));
    assert.ok(!out[0].title.includes(SECRET_COOKIE));
  } finally {
    global.fetch = realFetch;
    globalThis.TMDB_API_KEY = prevKey;
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

/* ---------------- formatFileSize, parseSizeToBytes, parseReleaseInfo ---------------- */

test('formatFileSize normalizes units and formats byte counts', () => {
  assert.equal(sb.formatFileSize('3.61GB'), '3.61 GB');
  assert.equal(sb.formatFileSize('960.6 mb'), '960.6 MB');
  assert.equal(sb.formatFileSize(1073741824), '1.00 GB');
  assert.equal(sb.formatFileSize('51518131241'), '48.0 GB');
  assert.equal(sb.formatFileSize(524288000), '500.0 MB');
  assert.equal(sb.formatFileSize(2048), '2 KB');
  assert.equal(sb.formatFileSize(''), '');
  assert.equal(sb.formatFileSize(null), '');
  assert.equal(sb.formatFileSize(0), '');
});

test('parseSizeToBytes converts size labels to comparable bytes', () => {
  assert.ok(sb.parseSizeToBytes('48 GB') > sb.parseSizeToBytes('3.6 GB'));
  assert.ok(sb.parseSizeToBytes('1.2 GB') > sb.parseSizeToBytes('960 MB'));
  assert.equal(sb.parseSizeToBytes(''), 0);
  assert.equal(sb.parseSizeToBytes('invalid'), 0);
});

test('parseReleaseInfo extracts resolution, source, video codec, HDR, audio, and container', () => {
  assert.deepEqual(
    sb.parseReleaseInfo('Inception.2010.2160p.BluRay.REMUX.HEVC.DV.HDR10+.TrueHD.7.1.Atmos-FGT.mkv'),
    {
      resolution: '4K',
      source: 'REMUX',
      videoCodec: 'HEVC',
      hdr: 'DV · HDR10+',
      audio: 'TrueHD 7.1 Atmos',
      container: 'MKV'
    }
  );
  assert.deepEqual(
    sb.parseReleaseInfo('Movie.2024.1080p.WEB-DL.DDP5.1.H.264.mkv'),
    {
      resolution: '1080p',
      source: 'WEB-DL',
      videoCodec: 'H.264',
      hdr: '',
      audio: 'EAC3 5.1',
      container: 'MKV'
    }
  );
  assert.deepEqual(
    sb.parseReleaseInfo('Film.2023.2160p.UHD.BluRay.AV1.DTS-HD.MA.5.1.mkv'),
    {
      resolution: '4K',
      source: 'BluRay',
      videoCodec: 'AV1',
      hdr: '',
      audio: 'DTS-HD MA 5.1',
      container: 'MKV'
    }
  );
});

test('parseFileQualities extracts nested size markup and normalizes spacing', () => {
  const html = [
    '<div class="file_quality" data-url="https://cdn.febcloud.com/v/org.mkv" data-quality="ORG">',
    '<span class="name">ORG</span><div class="file_size"><span>47.98GB</span></div></div>'
  ].join('');
  const out = sb.parseFileQualities(html);
  assert.equal(out.length, 1);
  assert.equal(out[0].size, '47.98 GB');
});

test('showboxStreams enriches matching/ORG streams, protects transcodes, dedupes URLs, and sorts by quality then size', async () => {
  const realFetch = global.fetch;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  globalThis.SCRAPER_SETTINGS = { febboxCookie: 'ck123' };
  const routes = [
    { match: 'shegu.net', res: { code: 0, data: [{ id: 1660, box_type: 1, title: 'Interstellar' }] } },
    { match: 'showbox.media/index/share_link', res: { code: 0, data: { link: 'https://www.febcloud.com/s/META1' } } },
    {
      match: 'file_share_list',
      res: {
        code: 0,
        data: {
          file_list: [
            {
              file_name: 'Interstellar.2014.1080p.WEB-DL.DDP5.1.H.264.mkv',
              file_size: '3.6 GB',
              fid: 'f1080small',
              is_dir: 0
            },
            {
              file_name: 'Interstellar.2014.2160p.BluRay.REMUX.HEVC.DV.HDR10+.TrueHD.7.1.Atmos.mkv',
              file_size: 51518131241,
              fid: 'f4k',
              is_dir: 0
            },
            {
              file_name: 'Interstellar.2014.1080p.BluRay.x264.DTS-HD.MA.5.1.mkv',
              file_size: '12.4 GB',
              fid: 'f1080big',
              is_dir: 0
            }
          ]
        }
      }
    },
    {
      match: 'fid=f1080small',
      res: {
        html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1080s.m3u8" data-quality="1080p"><span class="name">1080p</span><span class="size">3.6 GB</span></div>'
      }
    },
    {
      match: 'fid=f4k',
      res: {
        html: [
          '<div class="file_quality" data-url="https://cdn.febcloud.com/v/720t.m3u8" data-quality="720p"><span class="name">720p</span><span class="size">1.5 GB</span></div>',
          '<div class="file_quality" data-url="https://cdn.febcloud.com/v/4k-org.mkv" data-quality="ORG"><span class="name">ORG</span></div>',
          '<div class="file_quality" data-url="https://cdn.febcloud.com/v/4k-org.mkv" data-quality="ORG"><span class="name">ORG</span></div>'
        ].join('')
      }
    },
    {
      match: 'fid=f1080big',
      res: {
        html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1080b.m3u8" data-quality="1080p"><span class="name">1080p</span><span class="size">12.4 GB</span></div>'
      }
    }
  ];
  global.fetch = mockFetch(routes, null);
  try {
    const streams = await sb.showboxStreams({ titles: ['Interstellar'], year: 2014 }, 'movie');
    assert.equal(streams.length, 4, 'duplicate 4K URL should be removed');

    // Sorted: 4K -> 1080p (12.4 GB) -> 1080p (3.6 GB) -> 720p
    assert.deepEqual(streams.map(s => s.quality), ['4K', '1080p', '1080p', '720p']);
    assert.equal(streams[1].size, '12.4 GB');
    assert.equal(streams[2].size, '3.6 GB');

    // 4K ORG inherits resolution + byte file_size + full codec/HDR/audio tags
    assert.equal(streams[0].size, '48.0 GB');
    assert.equal(streams[0].name, 'ShowBox · 48.0 GB · REMUX · HEVC · DV · HDR10+ · TrueHD 7.1 Atmos');
    assert.equal(streams[0].title, streams[0].description);
    assert.match(streams[0].title, /4K/);
    assert.match(streams[0].title, /Interstellar\.2014\.2160p\.BluRay\.REMUX/);

    // 720p transcode of the 4K REMUX must NOT inherit REMUX/DV/TrueHD/48 GB
    assert.equal(streams[3].size, '1.5 GB');
    assert.equal(streams[3].name, 'ShowBox · 1.5 GB · HLS');
    assert.ok(!streams[3].name.includes('REMUX'));
    assert.ok(!streams[3].name.includes('TrueHD'));
    assert.ok(!streams[3].name.includes('48.0 GB'));
  } finally {
    global.fetch = realFetch;
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

/* ---------------- Multi-cookie parsing, rotation & failover ---------------- */

test('febCookies parses slots #1-#4, comma/newline/semicolon lists, and deduplicates ui= prefixes', () => {
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  try {
    globalThis.SCRAPER_SETTINGS = {
      febboxCookie: 'ckA, ui=ckB\nckC;  ',
      febboxCookie2: 'ui=ckA',
      febboxCookie3: 'ckD',
      febboxCookie4: '   '
    };
    assert.deepEqual(sb.febCookies(), ['ckA', 'ui=ckB', 'ckC', 'ckD']);

    globalThis.SCRAPER_SETTINGS = { febboxCookies: ['ckX', 'ui=ckX', 'ckY'] };
    assert.deepEqual(sb.febCookies(), ['ckX', 'ckY']);

    delete globalThis.SCRAPER_SETTINGS;
    assert.deepEqual(sb.febCookies(), []);
  } finally {
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('orderedFebCookies supports round-robin, failover, and random rotation modes', () => {
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  const prevRandom = Math.random;
  try {
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = {
      febboxCookie: 'c1',
      febboxCookie2: 'c2',
      febboxCookie3: 'c3',
      cookieRotation: 'round-robin'
    };
    assert.deepEqual(sb.orderedFebCookies().map(x => x.cookie), ['c1', 'c2', 'c3']);
    assert.deepEqual(sb.orderedFebCookies().map(x => x.cookie), ['c2', 'c3', 'c1']);
    assert.deepEqual(sb.orderedFebCookies().map(x => x.cookie), ['c3', 'c1', 'c2']);
    assert.deepEqual(sb.orderedFebCookies().map(x => x.cookie), ['c1', 'c2', 'c3']);

    globalThis.SCRAPER_SETTINGS.cookieRotation = 'failover';
    assert.deepEqual(sb.orderedFebCookies().map(x => x.cookie), ['c1', 'c2', 'c3']);
    assert.deepEqual(sb.orderedFebCookies().map(x => x.cookie), ['c1', 'c2', 'c3']);

    globalThis.SCRAPER_SETTINGS.cookieRotation = 'random';
    Math.random = () => 0.7; // index 2 of 3
    assert.deepEqual(sb.orderedFebCookies().map(x => x.cookie), ['c3', 'c1', 'c2']);
  } finally {
    Math.random = prevRandom;
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

test('onSettings exposes febboxCookie2-4 and cookieRotation select', async () => {
  const fields = await sb.onSettings();
  for (const key of ['febboxCookie2', 'febboxCookie3', 'febboxCookie4']) {
    const f = fields.find(x => x.key === key);
    assert.ok(f, `${key} field present`);
    assert.equal(f.type, 'text');
    assert.equal(f.isPassword, true);
  }
  const rot = fields.find(x => x.key === 'cookieRotation');
  assert.ok(rot, 'cookieRotation field present');
  assert.equal(rot.type, 'select');
  assert.equal(rot.defaultValue, 'round-robin');
  assert.deepEqual(rot.options.map(o => o.value), ['round-robin', 'random', 'failover']);
});

test('showboxStreams rotates cookies round-robin and fails over on file_share_list and quality errors', async () => {
  const realFetch = global.fetch;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  const seenCookies = [];
  const C1 = 'cookie-one-secret';
  const C2 = 'cookie-two-secret';

  try {
    // 1) Round-robin cycles Cookie header across consecutive calls
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = { febboxCookie: C1, febboxCookie2: C2, cookieRotation: 'round-robin' };
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('file_share_list')) seenCookies.push(opts.headers.Cookie);
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 1, box_type: 1, title: 'T' }] }) };
      if (u.includes('share_link')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { link: 'https://www.febcloud.com/s/K1' } }) };
      if (u.includes('file_share_list')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { file_list: [{ file_name: 'T.2024.1080p.mkv', fid: 'f1', is_dir: 0 }] } }) };
      if (u.includes('video_quality_list')) return { ok: true, status: 200, json: async () => ({ html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/1.m3u8" data-quality="1080p"><span class="name">1080p</span></div>' }) };
      return { ok: false, status: 404, json: async () => null };
    };
    const r1 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    const r2 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r1[0].headers.Cookie, 'ui=' + C1);
    assert.equal(r2[0].headers.Cookie, 'ui=' + C2);
    assert.deepEqual(seenCookies, ['ui=' + C1, 'ui=' + C2]);

    // 2) Failover when Cookie #1 fails at file_share_list
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = { febboxCookie: C1, febboxCookie2: C2, cookieRotation: 'failover' };
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 1, box_type: 1, title: 'T' }] }) };
      if (u.includes('share_link')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { link: 'https://www.febcloud.com/s/K1' } }) };
      if (u.includes('file_share_list')) {
        if (opts.headers.Cookie === 'ui=' + C1) {
          return { ok: true, status: 200, json: async () => ({ code: -1, msg: 'Please login' }) };
        }
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { file_list: [{ file_name: 'T.2024.1080p.mkv', fid: 'f1', is_dir: 0 }] } }) };
      }
      if (u.includes('video_quality_list')) return { ok: true, status: 200, json: async () => ({ html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/ok2.m3u8" data-quality="1080p"><span class="name">1080p</span></div>' }) };
      return { ok: false, status: 404, json: async () => null };
    };
    const r3 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r3.length, 1);
    assert.equal(r3[0].headers.Cookie, 'ui=' + C2);

    // 3) Failover when Cookie #1 returns 0 qualities at video_quality_list
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 1, box_type: 1, title: 'T' }] }) };
      if (u.includes('share_link')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { link: 'https://www.febcloud.com/s/K1' } }) };
      if (u.includes('file_share_list')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { file_list: [{ file_name: 'T.2024.1080p.mkv', fid: 'f1', is_dir: 0 }] } }) };
      if (u.includes('video_quality_list')) {
        if (opts.headers.Cookie === 'ui=' + C1) {
          return { ok: true, status: 200, json: async () => ({ code: -1, msg: 'Traffic limit reached', html: '' }) };
        }
        return { ok: true, status: 200, json: async () => ({ html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/okq.m3u8" data-quality="1080p"><span class="name">1080p</span></div>' }) };
      }
      return { ok: false, status: 404, json: async () => null };
    };
    const r4 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r4.length, 1);
    assert.equal(r4[0].headers.Cookie, 'ui=' + C2);

    // 4) All cookies failing in debugMode shows cookie=yes(2) and never leaks secret
    globalThis.SCRAPER_SETTINGS = { febboxCookie: C1, febboxCookie2: C2, cookieRotation: 'failover', debugMode: true };
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 1, box_type: 1, title: 'T' }] }) };
      if (u.includes('share_link')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { link: 'https://www.febcloud.com/s/K1' } }) };
      if (u.includes('file_share_list')) return { ok: true, status: 200, json: async () => ({ code: -1, msg: 'Please login' }) };
      return { ok: false, status: 404, json: async () => null };
    };
    const r5 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r5.length, 1);
    assert.ok(r5[0].name.startsWith('Debug: '));
    assert.match(r5[0].name, /cookie=yes\(2\)/);
    assert.ok(!r5[0].name.includes(C1) && !r5[0].name.includes(C2));
    assert.ok(!r5[0].title.includes(C1) && !r5[0].title.includes(C2));
  } finally {
    global.fetch = realFetch;
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});

/* ---------------- Expired JWT guard & remote relay cookies ---------------- */

function makeTestJwt(payload) {
  const h = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'HS256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

test('isCookieExpired detects expired JWTs and preserves valid/non-JWT cookies', () => {
  const nowSec = 1_800_000_000;
  const expired = makeTestJwt({ exp: nowSec - 10, data: { uid: 1 } });
  const valid = makeTestJwt({ exp: nowSec + 3600, data: { uid: 2 } });
  assert.equal(sb.isCookieExpired(expired, nowSec), true);
  assert.equal(sb.isCookieExpired('ui=' + expired, nowSec), true);
  assert.equal(sb.isCookieExpired(valid, nowSec), false);
  assert.equal(sb.isCookieExpired('plain-cookie', nowSec), false);
});

test('onSettings exposes relayToken password field', async () => {
  const fields = await sb.onSettings();
  const rt = fields.find(f => f.key === 'relayToken');
  assert.ok(rt, 'relayToken field present');
  assert.equal(rt.type, 'text');
  assert.equal(rt.isPassword, true);
});

test('showboxStreams fetches & caches cookies from relay /cookies and falls back to local on failure', async () => {
  const realFetch = global.fetch;
  const prevSettings = globalThis.SCRAPER_SETTINGS;
  const nowSec = Math.floor(Date.now() / 1000);
  const REMOTE_CK = makeTestJwt({ exp: nowSec + 86400, data: { uid: 99 } });
  const EXPIRED_REMOTE = makeTestJwt({ exp: nowSec - 86400, data: { uid: 98 } });
  const LOCAL_CK = makeTestJwt({ exp: nowSec + 86400, data: { uid: 100 } });
  let relayCookieCalls = 0;

  try {
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = {
      shareBridgeUrl: 'https://relay.example.test/index/share_link',
      relayToken: 'test-relay-token',
      cookieRotation: 'failover'
    };
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u === 'https://relay.example.test/cookies') {
        relayCookieCalls++;
        assert.equal(opts.headers.Authorization, 'Bearer test-relay-token');
        return { ok: true, status: 200, json: async () => ({ ok: true, cookies: [EXPIRED_REMOTE, REMOTE_CK] }) };
      }
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 1, box_type: 1, title: 'T' }] }) };
      if (u.includes('relay.example.test/index/share_link')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { link: 'https://www.febcloud.com/s/K1' } }) };
      if (u.includes('file_share_list')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { file_list: [{ file_name: 'T.2024.1080p.mkv', fid: 'f1', is_dir: 0 }] } }) };
      if (u.includes('video_quality_list')) return { ok: true, status: 200, json: async () => ({ html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/r.m3u8" data-quality="1080p"><span class="name">1080p</span></div>' }) };
      return { ok: false, status: 404, json: async () => null };
    };
    const r1 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r1.length, 1);
    assert.equal(r1[0].headers.Cookie, 'ui=' + REMOTE_CK);
    assert.equal(relayCookieCalls, 1);

    // Second call hits 5-minute remote cache
    const r2 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r2.length, 1);
    assert.equal(relayCookieCalls, 1);

    // Relay /cookies failure falls back to local cookie
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = {
      shareBridgeUrl: 'https://relay.example.test/index/share_link',
      relayToken: 'test-relay-token',
      febboxCookie: LOCAL_CK,
      cookieRotation: 'failover'
    };
    global.fetch = async (url) => {
      const u = String(url);
      if (u === 'https://relay.example.test/cookies') return { ok: false, status: 502, json: async () => null };
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 1, box_type: 1, title: 'T' }] }) };
      if (u.includes('relay.example.test/index/share_link')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { link: 'https://www.febcloud.com/s/K1' } }) };
      if (u.includes('file_share_list')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { file_list: [{ file_name: 'T.2024.1080p.mkv', fid: 'f1', is_dir: 0 }] } }) };
      if (u.includes('video_quality_list')) return { ok: true, status: 200, json: async () => ({ html: '<div class="file_quality" data-url="https://cdn.febcloud.com/v/l.m3u8" data-quality="1080p"><span class="name">1080p</span></div>' }) };
      return { ok: false, status: 404, json: async () => null };
    };
    const r3 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r3.length, 1);
    assert.equal(r3[0].headers.Cookie, 'ui=' + LOCAL_CK);

    // All local cookies expired in debugMode reports clearly
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = { febboxCookie: EXPIRED_REMOTE, debugMode: true };
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('shegu.net')) return { ok: true, status: 200, json: async () => ({ code: 0, data: [{ id: 1, box_type: 1, title: 'T' }] }) };
      if (u.includes('share_link')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { link: 'https://www.febcloud.com/s/K1' } }) };
      return { ok: false, status: 404, json: async () => null };
    };
    const r4 = await sb.showboxStreams({ titles: ['T'] }, 'movie');
    assert.equal(r4.length, 1);
    assert.match(r4[0].name, /all configured cookies expired/);
    assert.match(r4[0].name, /cookie=expired/);
  } finally {
    global.fetch = realFetch;
    sb.resetCookieRotation();
    globalThis.SCRAPER_SETTINGS = prevSettings;
  }
});