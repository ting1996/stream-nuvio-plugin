# ShowBox share-bridge relay — Cloudflare bypass for the Nuvio plugin.
#
# The relay has ZERO npm dependencies (Node stdlib only: http + https), so the
# image is just the Node Alpine base + one script — no npm install step, builds
# in seconds.
#
# Build:  docker build -t showbox-relay .
# Run:    docker run -p 8788:8788 showbox-relay            (local default port)
#         docker run -e PORT=9000 -p 9000:9000 showbox-relay
#
# On Render: the repo's render.yaml blueprint builds this Dockerfile
# (runtime: docker). Render injects PORT; server.cjs reads it automatically.
FROM node:20-alpine

WORKDIR /app

# Only the self-contained relay script is needed at runtime
COPY relay/server.cjs ./relay/server.cjs

ENV NODE_ENV=production

# Default local port; PaaS platforms (Render et al.) override via the PORT env var.
# server.listen() without a host binds all interfaces, as Render requires.
EXPOSE 8788

USER node

# Shell form so ${PORT} expands at runtime; the relay's "/" route is the health endpoint.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-8788}/" || exit 1

CMD ["node", "relay/server.cjs"]