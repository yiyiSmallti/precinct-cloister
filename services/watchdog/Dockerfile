# Build from the repository root: docker build -f services/watchdog/Dockerfile .
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY contracts/package.json contracts/
COPY fake/package.json fake/
COPY e2e/package.json e2e/
COPY services/access/package.json services/access/
COPY services/sync/package.json services/sync/
COPY services/watchdog/package.json services/watchdog/
RUN npm ci --omit=dev --workspace @precinct/cloister-watchdog --include-workspace-root=false
COPY contracts contracts
# Shared modules (db, crypto, events, audit) and the access migrations watchdog applies at start.
COPY services/access services/access
COPY services/watchdog services/watchdog
USER node
ENV NODE_ENV=production
CMD ["node", "services/watchdog/src/main.ts"]
