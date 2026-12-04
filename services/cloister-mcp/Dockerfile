FROM node:24-bookworm-slim
WORKDIR /app
COPY services/cloister-mcp/npm/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts
COPY services/gitea-mcp/oauth-store.mjs services/gitea-mcp/
COPY services/cloister-mcp/server.mjs services/cloister-mcp/dispatch.mjs services/cloister-mcp/project.mjs services/cloister-mcp/auth.mjs services/cloister-mcp/auth-board.mjs services/cloister-mcp/consent-page.mjs services/cloister-mcp/directory.mjs services/cloister-mcp/forge.mjs services/cloister-mcp/forge-connector.mjs services/cloister-mcp/
USER node
ENV NODE_ENV=production
CMD ["node","services/cloister-mcp/server.mjs"]
