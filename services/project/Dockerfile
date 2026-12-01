FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY contracts/package.json contracts/
COPY services/access/package.json services/access/
COPY services/project/package.json services/project/
RUN npm ci --omit=dev --workspace @precinct/cloister-project --include-workspace-root=false
COPY contracts contracts
COPY services/access services/access
COPY services/sync/migrations services/sync/migrations
COPY services/project services/project
USER node
ENV NODE_ENV=production
EXPOSE 8085
CMD ["node", "services/project/src/main.ts"]
