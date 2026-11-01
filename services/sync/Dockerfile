# Build from the repository root: docker build -f services/sync/Dockerfile .
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY contracts/package.json contracts/
COPY fake/package.json fake/
COPY e2e/package.json e2e/
COPY services/access/package.json services/access/
COPY services/sync/package.json services/sync/
COPY services/bothost/package.json services/bothost/
RUN npm ci --omit=dev --workspace @precinct/cloister-sync --include-workspace-root=false
COPY contracts contracts
# Shared modules (db, crypto, events, audit) and the access migrations sync applies at start.
COPY services/access services/access
COPY services/sync services/sync
RUN mkdir -p /data/blobs && chown node:node /data/blobs
USER node
ENV NODE_ENV=production PORT=8081 CLOISTER_BLOB_DIR=/data/blobs
EXPOSE 8081
CMD ["node", "services/sync/src/main.ts"]
