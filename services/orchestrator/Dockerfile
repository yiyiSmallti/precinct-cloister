# Build from the repository root: docker build -f services/orchestrator/Dockerfile .
# The container needs the host's containerd socket, root, and a sandbox rootfs directory mounted in.
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY services/orchestrator/go.mod services/orchestrator/go.sum ./
RUN go mod download
COPY services/orchestrator ./
RUN CGO_ENABLED=0 go build -trimpath -o /out/orchestrator ./cmd/orchestrator

FROM alpine:3.22
COPY --from=build /out/orchestrator /usr/local/bin/orchestrator
COPY services/orchestrator/migrations /app/migrations
COPY --chmod=0555 services/project/worker/cloister-cli.mjs /opt/cloister/cloister-cli.mjs
WORKDIR /app
ENV PORT=8082 ORCHESTRATOR_MIGRATIONS=/app/migrations CLOISTER_CODE_WRAPPER=/opt/cloister/cloister-cli.mjs
EXPOSE 8082
CMD ["orchestrator"]
