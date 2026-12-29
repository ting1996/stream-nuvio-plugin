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
3. Do not log out (keeps the session token valid). In Nuvio, open **Settings → Plugins → Stream Nuvio Plugin → ShowBox / FebBox (4K international) → ⚙️ Settings**:
   - **FebBox / FebCloud Cookie #1** *(or comma/newline list)*: paste one `ui` cookie value, or multiple cookies separated by commas/newlines (both raw value and `ui=...` prefix are accepted and deduplicated automatically).
   - **FebBox / FebCloud Cookie #2–#4** *(optional)*: separate slots for additional accounts so you can spread quota and fail over automatically if one cookie expires or runs out of quota.
   - **Cookie Rotation Mode**:
     - `Round-robin` *(default)*: cycles through cookies across requests and fails over to the next cookie on error/empty qualities.
     - `Random`: picks a starting cookie randomly and fails over to the remaining cookies.
     - `Failover only`: always tries Cookie #1 first and only falls back to #2–#4 if it fails.
   - **Share Bridge Relay URL** *(optional)*: the default bridge (`https://www.showbox.media/index/share_link`) is Cloudflare-challenged on some networks; the plugin already falls back to a direct-to-origin endpoint automatically. If both are blocked on your network, point this at a relay you control that can reach `showbox.media` (it is tried before the default bridge; an origin-only value like `https://mirror.example.com` gets `/index/share_link` appended automatically). See **Cloudflare Bridge & Bypass Layers** below.

## Flow

`TMDB id` → title lookup (TMDB, original title first) → ShowBox search (`mbpapi.shegu.net`, 3DES+MD5 signed) → share bridge (`showbox.media/index/share_link`) → FebBox share key → `febbox.com/file_share_list` → `video_quality_list` → per-quality stream URLs.

## Cloudflare Bridge & Bypass Layers

`showbox.media/index/share_link` (the share bridge) sits behind a **Cloudflare managed
challenge** (`cf-mitigated: challenge`). Every path, method and user agent on the
`showbox.media` zone is challenged from many networks — datacenter/VPN IPs *and some
residential ISPs* (verified from a Vietnamese consumer line). Plain HTTP clients (and the
plugin's runtime) cannot solve the JS challenge, so the bridge returns `403` there.

The plugin resolves the bridge through **ordered fallback layers** (first success wins):

1. **Relay** *(optional)* — if you set **Share Bridge Relay URL** in the plugin settings,
   it is tried first. Point it at a host you control that can reach `showbox.media`
   (small VPS, Cloudflare Worker, home server, …). It must accept
   `GET /index/share_link?id=<id>&type=<type>` and return the same JSON
   (`{"code":1,"data":{"link":"https://www.febbox.com/share/<key>"}}`).
2. **Default** — `https://www.showbox.media/index/share_link` (works on permissive networks).
3. **Origin** — direct request to the origin server IP (`40.160.33.57`, a SafeLine WAF in
   front of the app) with `Host: www.showbox.media`. The origin routes virtual hosts by the
   Host header, so this bypasses Cloudflare entirely. *Caveat:* without a matching SNI the
   origin presents a self-signed fallback certificate, so strict-TLS clients (current Nuvio
   OkHttp / Node fetch) reject the handshake — the layer then fails fast and harmlessly.

If all layers fail, enable **Debug Mode** in the plugin settings: the diagnostic stream item
lists the per-layer failure (e.g. `default: HTTP 403 (…) | origin: …`). In that case,
configure a relay (layer 1) or try a different network/VPN.

### Ready-made relay (recommended when Cloudflare blocks your network)

`relay/server.cjs` is a tiny Node script that forwards the bridge request straight to the
origin server (Host header + TLS verification off), so **Cloudflare is never involved** —
it works from any VPS / home server even when its own IP would be challenged:

```bash
node relay/server.cjs 8788          # listens on :8788 (open the port in your firewall)
```

Then in Nuvio → Settings → Plugins → ShowBox / FebBox → Settings set
**Share Bridge Relay URL** = `http://<relay-host>:8788/index/share_link`.
The plugin tries the relay before the default bridge and falls back automatically if the
relay is unreachable. Put the relay behind nginx/TLS (or a tunnel) if you expose it publicly.

**Deploy on Render (Docker, free tier available):** the repo includes a `Dockerfile`
and a `render.yaml` blueprint (`runtime: docker`) — Render Dashboard → *New →
Blueprint* → connect this repo. The image is just `node:20-alpine` + the single
relay script (zero npm dependencies), runs as the non-root `node` user, and reads
the `PORT` env var Render injects. Verified locally:

```bash
docker build -t showbox-relay .
docker run -e PORT=9000 -p 9000:9000 showbox-relay   # Render-style PORT injection
```

Note the free plan spins down after ~15 min idle, so the first request after idle
pays a ~30–60 s cold start; use a paid instance or an external keep-alive ping if
that matters. Any host that can run Docker works the same way (VPS, Railway,
Fly.io, a Raspberry Pi, …) — or run it without Docker via `npm start`.

### Central Cookie Manager & Health Checker (Render)

Instead of updating cookies separately on every TV/phone once a year, store them once in your Render relay:

1. In Render Dashboard → your service → **Environment**, set:
   - `RELAY_TOKEN` — a long random secret (required; `/cookies` and `/health/cookies` return `503` if unset).
   - `FEBBOX_COOKIES` — one or more `ui` cookies separated by commas or newlines (also accepts `FEBBOX_COOKIE`, `FEBBOX_COOKIE_2`..`_4`).
   - `ALERT_WARN_DAYS` *(optional, default `30`)* — days before JWT expiration to flag `expiringSoon`.
   - `ALERT_WEBHOOK_URL` *(optional)* — Discord/Slack/generic webhook URL for `?notify=1` alerts.
2. In Nuvio → **ShowBox / FebBox → ⚙️ Settings**, set:
   - **Share Bridge Relay URL**: `https://<your-render-service>.onrender.com/index/share_link`
   - **Relay Auth Token**: the same `RELAY_TOKEN` value (cached 5 min on-device; merges with and falls back to any local cookie slots).
3. Monitor cookie validity (never returns raw cookie strings or tokens):
   ```bash
   curl -H "Authorization: Bearer YOUR_RELAY_TOKEN" \
     "https://<your-render-service>.onrender.com/health/cookies?strict=1&notify=1"
   ```
   - `?refresh=1` bypasses the 5-minute health cache.
   - `?strict=1` returns HTTP `503` when any cookie is invalid, revoked, or expiring soon (great for UptimeRobot / Cron-job.org).
   - `?notify=1` posts a sanitized alert summary to `ALERT_WEBHOOK_URL` when unhealthy.

**Why not Cloudflare Workers?** Workers are event-driven (no listening sockets), so the
script can't run as-is — and a Worker rewrite can't do the origin-direct trick either:
Workers **forbid overriding the `Host` header** (Cloudflare enforces Host = URL host for
security), and `resolveOverride` only works inside your own zone. Without a correct Host
the origin returns 403, and fetching `www.showbox.media` from a Worker just re-encounters
the challenge. (Cloudflare *Containers* could run it, but that's a paid niche path.)

Other notes:

- If a `shareKey` is returned but no streams appear, check your `febboxCookie` or content availability.
- The ShowBox catalog API itself (`mbpapi.shegu.net`) is **not** Cloudflare-challenged — only
  the `showbox.media` web bridge is. Search/detail/FebCloud steps are unaffected.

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
