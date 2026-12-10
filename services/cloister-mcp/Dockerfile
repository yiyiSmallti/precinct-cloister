FROM node:24-bookworm-slim AS runtime
WORKDIR /app
COPY services/cloister-mcp/npm/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts
COPY services/gitea-mcp/oauth-store.mjs services/gitea-mcp/instance.mjs services/gitea-mcp/site-fingerprint.mjs services/gitea-mcp/
COPY services/cloister-mcp/server.mjs services/cloister-mcp/dispatch.mjs services/cloister-mcp/project.mjs services/cloister-mcp/auth.mjs services/cloister-mcp/auth-board.mjs services/cloister-mcp/consent-page.mjs services/cloister-mcp/directory.mjs services/cloister-mcp/forge.mjs services/cloister-mcp/forge-connector.mjs services/cloister-mcp/gateway-tools.mjs services/cloister-mcp/ui-app.mjs services/cloister-mcp/
USER node
ENV NODE_ENV=production CLOISTER_INSTANCE_FILE=/etc/cloister/instance.json
CMD ["node","services/cloister-mcp/server.mjs"]

# The site updater can select an explicit public profile at image build time.
FROM runtime AS configured
ARG CLOISTER_INSTANCE_CONFIG
COPY ${CLOISTER_INSTANCE_CONFIG} /etc/cloister/instance.json

# Normal builds receive operator configuration through a read-only runtime mount.
FROM runtime AS default
