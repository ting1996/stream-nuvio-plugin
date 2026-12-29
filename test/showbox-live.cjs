// LIVE probe: exercise the real showbox.js provider code against the live API.
// Run: node test/showbox-live.cjs [keyword]
// Optional env vars:
//   FEBBOX_COOKIE=<ui cookie value>   (passed to FebCloud; never printed)
//   SHARE_BRIDGE_URL=<custom bridge>  (overrides default showbox.media bridge)
//   SHARE_KEY=<febbox share key>      (fallback if the bridge fails, to still test steps 4-5)
const sb = require('../providers/showbox.js');

const cookie = (process.env.FEBBOX_COOKIE || '').trim();
const shareBridgeUrl = (process.env.SHARE_BRIDGE_URL || '').trim();
const fallbackShareKey = (process.env.SHARE_KEY || '').trim();

const settings = {};
if (cookie) settings.febboxCookie = cookie;
if (shareBridgeUrl) settings.shareBridgeUrl = shareBridgeUrl;
if (Object.keys(settings).length) globalThis.SCRAPER_SETTINGS = settings;
const activeCookie = sb.febCookie();
const cookieCount = sb.febCookies().length;

(async () => {
  const kw = process.argv[2] || 'inception';
  console.log('Config: cookies=' + cookieCount +
    ' | shareBridgeUrl=' + sb.shareBridgeUrl() +
    ' | fallbackShareKey=' + (fallbackShareKey ? 'configured' : 'none'));
  console.log('=== 1. ShowBox Search5 (live, via plugin crypto) keyword=' + kw + ' ===');
  const results = await sb.showboxSearch(kw, 'movie', 1, 10);
  if (!Array.isArray(results)) { console.log('  search returned non-array:', JSON.stringify(results).slice(0, 200)); return; }
  console.log('  results:', results.length);
  if (!results.length) return;
  const first = results[0];
  console.log('  first:', JSON.stringify({ id: first.id, box_type: first.box_type, title: first.title }).slice(0, 200));

  console.log('\n=== 2. Movie_detail (live) mid=' + first.id + ' ===');
  const detail = await sb.showboxMovieDetail(first.id);
  if (detail) {
    console.log('  title:', detail.title, '| year:', detail.year, '| imdb:', detail.imdb_id, '| tmdb:', detail.tmdb_id);
    console.log('  quality:', JSON.stringify(detail.quality), '| file count:', Array.isArray(detail.file) ? detail.file.length : 'n/a');
  } else console.log('  detail: null');

  console.log('\n=== 3. Bridge showboxShareKey (' + sb.shareBridgeUrl() + ') ===');
  let shareKey = await sb.showboxShareKey(first.id, first.box_type);
  console.log('  shareKey:', shareKey || '(null — likely blocked or unreachable from this host)');
  if (!shareKey && fallbackShareKey) {
    shareKey = fallbackShareKey;
    console.log('  using fallback SHARE_KEY env var for steps 4-5');
  }

  if (shareKey) {
    const cookieLabel = activeCookie ? 'with cookie' : 'no cookie';
    console.log('\n=== 4. FebCloud file_share_list (' + cookieLabel + ') ===');
    const files = await sb.febFileList(shareKey, 0, activeCookie);
    console.log('  files:', Array.isArray(files) ? files.length : JSON.stringify(files).slice(0, 150));
    if (Array.isArray(files) && files.length) {
      const vid = files.find(f => f && !f.is_dir && /\.(mp4|mkv|avi|ts)$/i.test(sb.fileDisplayName(f)));
      if (vid) {
        console.log('\n=== 5. FebCloud video_quality_list fid=' + vid.fid + ' (' + cookieLabel + ') ===');
        const quals = await sb.febVideoQualities(shareKey, vid.fid, activeCookie);
        console.log('  qualities:', Array.isArray(quals) ? quals.length : JSON.stringify(quals).slice(0, 150));
        if (Array.isArray(quals)) quals.slice(0, 5).forEach(q => console.log('   -', q.quality || q.name, '|', String(q.url).slice(0, 70)));
      }
    }
  }
  console.log('\nDONE');
})().catch(e => { console.error('PROBE ERROR:', e && e.message); process.exit(1); });