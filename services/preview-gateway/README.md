# services/preview-gateway

Generic pre-merge PR and active cloud-session preview router for Cloister.

## Capabilities

- **Gate-enforced PR previews**: only PR deliveries marked `ready` by `services/project` (successful CI on the current head SHA, before or after approval) are routable. New commits, rejections, merges, and closures revoke the target and trigger runner cleanup.
- **Owner-only cloud-session previews**: proxies active cloud sessions (`session-<task_id>`) through `services/orchestrator`'s Unix-socket preview bridge (`/internal/v1/tasks/{id}/preview/*`), strictly restricted to the owning member.
- **Two routing modes**: `cookie-switch` (single origin using `/__preview/enter` and an `HttpOnly` `preview_target` cookie, suitable when wildcard DNS/TLS is unavailable) and `subdomain` (`<target>.<base-host>`).
- **Scale-to-zero runner contract**: calls an operator-provided HTTP runner (`PREVIEW_RUNNER_URL`) with `/prepare`, `/start` (returning `{ upstream_url }`), `/stop` (on idle timeout), and `/destroy` (on revoke).
- **Optional auth hook**: when `PREVIEW_AUTH_HOOK_URL` is configured, exposes `/__preview/roles` and `/__preview/switch-role` so deployment-specific test identity providers can issue session cookies without modifying application code.
