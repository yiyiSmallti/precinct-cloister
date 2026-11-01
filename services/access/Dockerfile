# Build from the repository root: docker build -f services/access/Dockerfile .
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY contracts/package.json contracts/
COPY fake/package.json fake/
COPY e2e/package.json e2e/
COPY services/access/package.json services/access/
RUN npm ci --omit=dev --workspace @precinct/cloister-access --include-workspace-root=false
COPY contracts contracts
COPY services/access services/access
USER node
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["node", "services/access/src/main.ts"]
