# Stream Nuvio Plugin — ShowBox / FebBox

International movie & TV stream scraper plugin for **Nuvio** (QuickJS runtime), moved from [`ting1996/vietstream-nuvio-addon`](https://github.com/ting1996/vietstream-nuvio-addon).

Provides the **ShowBox / FebBox** scraper (`providers/showbox.js`), which resolves international movies and TV series through the ShowBox catalog (`com.tdo.showbox`) and streams via FebBox / FebCloud (including 4K/2160p tiers when available).

## Manifest Install URL

```
https://raw.githubusercontent.com/ting1996/stream-nuvio-plugin/main/manifest.json
```

## Installation in Nuvio

> **Important:** You must use the **full** build from
> [NuvioMobile GitHub Releases](https://github.com/NuvioMedia/NuvioMobile/releases)
> (or NuvioTV). The **Google Play** build (`playstore` flavor) disables plugins entirely.

1. Open **Nuvio → Settings → Plugins → + / Add repository** and paste the manifest URL above.
2. Enable **ShowBox / FebBox (4K international)**.
3. Open a movie or TV episode — Nuvio queries TMDB and displays available FebCloud streams by quality.

## Configuration — FebBox Cookie (`ui`)

A FebBox `ui` cookie is required for full quality and quota (including 4K):

1. Sign in to [febcloud.com](https://www.febcloud.com) / [febbox.com](https://www.febbox.com) (Google login works, including new accounts). Note that the plugin sends the `ui` cookie to `www.febcloud.com`, so prefer copying it from `https://www.febcloud.com` if `febbox.com` gives a different session.
2. Open DevTools (`F12`) → **Application** → **Cookies** → `https://www.febcloud.com` (or `https://www.febbox.com`) and copy the value of the **`ui`** cookie.
3. Do not log out (keeps the session token valid). Paste it in **Settings → Plugins → repo → ShowBox/FebBox → settings**:
   ```json
   {
     "febboxCookie": "YOUR_UI_COOKIE_VALUE",
     "shareBridgeUrl": "https://www.showbox.media/index/share_link"
   }
   ```
   - `febboxCookie`: both raw value and `ui=...` prefix are accepted — the plugin normalizes it automatically.
   - `shareBridgeUrl` *(optional)*: overrides the default `https://www.showbox.media/index/share_link` bridge endpoint (if you provide only an origin like `https://mirror.example.com`, `/index/share_link` is appended automatically).

## Flow

`TMDB id` → title lookup (TMDB, original title first) → ShowBox search (`mbpapi.shegu.net`, 3DES+MD5 signed) → share bridge (`showbox.media/index/share_link`) → FebBox share key → `febbox.com/file_share_list` → `video_quality_list` → per-quality stream URLs.

## Cloudflare Bridge Caveat

`showbox.media/index/share_link` is protected by a Cloudflare JS challenge (direct `curl` / Node requests from outside are typically blocked). Residential IPs / on-device app stacks may pass. If no streams appear:

- Check **Settings → Plugin Tester** logs.
- If `shareKey` is `null` or the bridge fails, check the `ShowBox: share bridge ...` warning in the logs (HTTP status vs. network error such as `ECONNREFUSED`). If `showbox.media` is blocked or unreachable from your network, you can try a VPN, alternate DNS, or configure `SCRAPER_SETTINGS.shareBridgeUrl` to point at a reachable mirror/relay.
- If a `shareKey` is returned but no streams appear, check your `febboxCookie` or content availability.

## Technical Notes

- Written as a single QuickJS-compatible file (`providers/showbox.js`) with no `Buffer` or `setTimeout` dependency.
- Because the Nuvio host only exposes AES/SHA/base64 (not DES/MD5), **MD5 + 3DES (CBC/PKCS7/base64)** are implemented in pure JS and verified against Node's built-in `crypto` module (`test/showbox-crypto.test.js`).
- Implements the Nuvio runtime contract `getStreams(tmdbId, mediaType, season, episode)`.

## Local Testing (Node.js ≥ 18)

```bash
# Offline unit, integration, and crypto vector tests
npm test

# Live API probe (requires network; share bridge may be blocked/unreachable)
node test/showbox-live.cjs inception

# Optional env vars for live testing:
#   FEBBOX_COOKIE=<ui cookie>         sent to FebCloud (never printed)
#   SHARE_BRIDGE_URL=<custom url>     overrides default showbox.media bridge
#   SHARE_KEY=<febbox share key>      fallback if the bridge fails, to test steps 4-5
FEBBOX_COOKIE="YOUR_UI_COOKIE" SHARE_BRIDGE_URL="https://mirror.example.com" node test/showbox-live.cjs inception
FEBBOX_COOKIE="YOUR_UI_COOKIE" SHARE_KEY="YOUR_SHARE_KEY" node test/showbox-live.cjs inception
```
