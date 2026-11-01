# Build from the repository root: docker build -f services/bothost/Dockerfile .
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY contracts/package.json contracts/
COPY fake/package.json fake/
COPY e2e/package.json e2e/
COPY services/access/package.json services/access/
COPY services/sync/package.json services/sync/
COPY services/bothost/package.json services/bothost/
RUN npm ci --omit=dev --workspace @precinct/cloister-bothost --include-workspace-root=false
COPY contracts contracts
# Shared modules (db, crypto, events, audit) and the access migrations bothost applies at start.
COPY services/access services/access
COPY services/bothost services/bothost
USER node
ENV NODE_ENV=production PORT=8083
# 8084: daily host endpoint for the orchestrator's daily runners (internal network only).
EXPOSE 8083 8084
CMD ["node", "services/bothost/src/main.ts"]
