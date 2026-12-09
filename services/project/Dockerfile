FROM node:24-alpine AS runtime
LABEL io.precinct.cloister.member-admission="1"
ARG CLOISTER_MEMBER_ADMISSION_ACTIVATION=on-start
ENV CLOISTER_MEMBER_ADMISSION_ACTIVATION=${CLOISTER_MEMBER_ADMISSION_ACTIVATION}
WORKDIR /app
COPY package.json package-lock.json ./
COPY contracts/package.json contracts/
COPY services/access/package.json services/access/
COPY services/project/package.json services/project/
RUN npm ci --omit=dev --workspace @precinct/cloister-project --include-workspace-root=false
COPY contracts contracts
COPY services/access services/access
COPY services/sync/migrations services/sync/migrations
COPY services/gitea-mcp/instance.mjs services/gitea-mcp/
COPY services/project services/project
USER node
ENV NODE_ENV=production
EXPOSE 8085
CMD ["node", "services/project/src/main.ts"]

# The site updater can select an explicit public profile at image build time.
FROM runtime AS configured
ARG CLOISTER_INSTANCE_CONFIG
COPY ${CLOISTER_INSTANCE_CONFIG} /etc/cloister/instance.json

# Normal builds receive operator configuration through a read-only runtime mount.
FROM runtime AS default
