/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * POST /v1/access/join. Either code, the single-use WeCom code from the OAuth or QR callback (5 min), or invite_code (1.8.0), a single-use code the admin made for this member (POST /v1/admin/invites), or enrollment_code (1.15.0) with mesh; exactly one.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "join_request".
 */
export type JoinRequest = {
  [k: string]: unknown
}
/**
 * One event on GET /v1/access/stream (Server-Sent Events; SSE event name = type, data = this object).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "server_event".
 */
export type ServerEvent = {
  [k: string]: unknown
}
/**
 * POST /internal/v1/bot/project. Idempotent service command fenced by Issue generation and its expected Ticket.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_command".
 */
export type ProjectCommand = {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  event_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  project_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  issue_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_user_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  actor: string
  generation: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  at?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  expected_trigger_id?: string
} & (
  | {
      expected_ticket_id: null
      kind: 'issue.assigned'
      title: string
      text: string
      deliverable: 'file' | 'code' | 'answer'
      review: boolean
      /**
       * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
       */
      workspace_id?: string
      repo?: string
      /**
       * device when the assignee's bot runs on their device (ADR 0008 决定 6): no inbox offer, the start gate is on the panel.
       */
      primary?: 'device' | 'cloud'
    }
  | {
      /**
       * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
       */
      expected_ticket_id: string
      kind: 'issue.comment'
      text: string
      human?: boolean
    }
  | {
      /**
       * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
       */
      expected_ticket_id: string
      kind: 'issue.review'
      text: string
      human?: boolean
    }
  | {
      expected_ticket_id: string | null
      kind: 'thread.stop'
      reason: string
    }
  | {
      expected_ticket_id: string | null
      kind: 'thread.closed'
      outcome: 'merged' | 'closed'
    }
  | {
      expected_ticket_id: string | null
      kind: 'issue.completed'
      title?: string
    }
  | {
      expected_ticket_id: string | null
      kind: 'issue.notify'
      text: string
    }
  | {
      expected_ticket_id: string | null
      kind: 'plan.update'
      /**
       * ADR 0008 start gate: the assignee confirms (start) or returns the dispatch.
       */
      change:
        | {
            kind: 'start'
          }
        | {
            kind: 'return'
            reason?: string
          }
    }
)
/**
 * running: a turn is under way; idle (1.13.0): between turns, waiting for the next input, not ended; done, failed, cancelled, abandoned: ended. Clients before 1.13.0 send running for both of the first two.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_status".
 */
export type SessionStatus = 'running' | 'idle' | 'done' | 'failed' | 'cancelled' | 'abandoned'

/**
 * Bodies of the HTTP API in api.md that are not one of the core contracts. Each $def is referenced from api.md.
 */
export interface CloisterAPIV1RequestAndResponseBodies {
  [k: string]: unknown
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "error".
 */
export interface Error {
  /**
   * Stable machine code, e.g. unauthorized, revoked, device_pending, lease_conflict, revision_conflict, not_found, invalid_request.
   */
  error: string
  message: string
  /**
   * With error revoked: the client must delete org data now (PRD F7).
   */
  wipe?: boolean
  /**
   * With error revoked from access: why this device cannot use the organization. rejected: an administrator turned it down while it waited for approval; revoked: it was approved and later revoked, or its member left. The code stays revoked for older clients.
   */
  device_state?: 'rejected' | 'revoked'
  /**
   * With a conflict: the current server-side object.
   */
  current?: {
    [k: string]: unknown
  }
  /**
   * With error forge_binding_required (1.16.0): why the member has to bind a Gitea account. name_taken: Gitea already has an account by the member's name (or its e-mail address), which may be theirs; unbound: none is bound and Cloister makes none here; expired: the OAuth authorization ended (revoked in Gitea, or unused for too long); password_changed: the password of the account Cloister made was changed in Gitea, and Cloister never resets passwords; no_secret: a mapping from before 1.16.0 that Cloister holds no credential for.
   */
  reason?: string
  /**
   * With error forge_binding_required: POST /v1/access/forge-binding is set up (a Gitea OAuth app).
   */
  can_bind?: boolean
  /**
   * With error forge_binding_required: POST /v1/access/forge-account makes the member a new account (with a suffixed name).
   */
  can_create?: boolean
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "device_info".
 */
export interface DeviceInfo {
  name: string
  platform: 'windows' | 'macos' | 'linux'
  client_version?: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "device".
 */
export interface Device {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  device_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_user_id: string
  /**
   * The member's display name (users.display_name), so a console lists people, not only account ids.
   */
  display_name?: string
  name: string
  platform: 'windows' | 'macos' | 'linux'
  state: 'pending' | 'approved' | 'rejected' | 'revoked'
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  registered_at: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  approved_at?: string
}
/**
 * Per-user per-org AES-256 key for org workspace and bot workspace data on the device (architecture 4.4).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "workspace_key".
 */
export interface WorkspaceKey {
  key_version: number
  alg: 'AES-256-GCM'
  key_b64: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  not_after: string
}
/**
 * Response of join and refresh. org_token and workspace_keys appear only once the device is approved; until then refresh answers 403 device_pending.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "token_grant".
 */
export interface TokenGrant {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_user_id: string
  display_name?: string
  department?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  device_id: string
  device_state: 'pending' | 'approved'
  /**
   * Ed25519 JWT, 15 min. Claims: org_id, org_user_id, device_id, policy_version.
   */
  org_token?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at?: string
  /**
   * Rotated on every refresh; the old one stops working.
   */
  refresh_token: string
  policy_version?: number
  workspace_keys?: WorkspaceKey[]
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "refresh_request".
 */
export interface RefreshRequest {
  refresh_token: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_command_result".
 */
export interface ProjectCommandResult {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  event_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  trigger_id?: string
  after_seq?: number
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_control_event".
 */
export interface ProjectControlEvent {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  turn_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  event_id: string
  method: 'thread.stop' | 'thread.closed' | 'plan.update'
  params: {
    thread: {
      source: 'org'
      id: string
    }
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    eventId: string
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    expectedTriggerId: string
    expectedTicketId: string | null
    generation: number
    /**
     * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
     */
    at: string
    reason?: string
    outcome?: 'merged' | 'closed'
    /**
     * plan.update (ADR 0008 start gate): start, or return with an optional reason.
     */
    change?:
      | {
          kind: 'start'
        }
      | {
          kind: 'return'
          reason?: string
        }
  }
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_control_ack".
 */
export interface ProjectControlAck {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  turn_id: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_task_launch".
 */
export interface ProjectTaskLaunch {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  taskId: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticketId: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  assignmentId: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  triggerId: string
  prompt: string
  title: string
  policyVersion?: number
  origin?: 'project' | 'daily' | 'schedule'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  executor?: string
  worktree?: {
    name: string
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    reuse?: string
  }
  /**
   * Sent with a local executor only: the device host runs such a launch. An older device plugin may still forward it here, where the executor refusal answers it.
   */
  project?: {
    projectId: string
    issueId: string
    generation: number
    deliverable?: 'file' | 'code'
  }
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_task_input".
 */
export interface ProjectTaskInput {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  taskId: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  inputId: string
  text: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_task_stop".
 */
export interface ProjectTaskStop {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  taskId: string
  reason?: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "project_task_update_ack".
 */
export interface ProjectTaskUpdateAck {
  seq: number
}
/**
 * POST /v1/tasks. Cloud task dispatch from platform-core (task.launch cloud) or the cloister plugin. Cloister fills tokens, executor, dsh_version and lease to build the TaskSpec.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "task_request".
 */
export interface TaskRequest {
  cloud_environment?: CloudEnvironment
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  /**
   * Revision the device synced before handing over the lease.
   */
  revision: number
  /**
   * The device's current lease; Cloister transfers it to the task.
   */
  lease_token?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticket_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  issue_id?: string
  session_id?: string
  prompt: string
  attachments?: FileRef[]
  tier: 'standard' | 'large'
  mandate_ref: MandateRef
  business_scopes?: string[]
  limits?: Limits
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class: 'public' | 'internal' | 'confidential'
}
export interface CloudEnvironment {
  name: string
  cpu: number
  memory_gib: number
  runtime: 'index' | 'dsh' | 'codex'
  model_source?: 'organization' | 'device'
  device_channel?: string
  model: string
  effort: '' | 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
}
/**
 * A content-addressed file stored in sync storage.
 */
export interface FileRef {
  path: string
  /**
   * Lowercase hex SHA-256 digest.
   */
  sha256: string
  size: number
  media_type?: string
}
/**
 * The Ticket's immutable Mandate.
 */
export interface MandateRef {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  mandate_id: string
  policy_version: number
  scope?: string
  strength: 'explicit' | 'inferred'
  rule?: string
}
export interface Limits {
  wall_clock_s?: number
  idle_timeout_s?: number
  tokens?: number
  /**
   * Budget in the organization's accounting unit.
   */
  cost?: number
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "task_state".
 */
export interface TaskState {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  task_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticket_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  state: 'pending' | 'running' | 'paused' | 'finished' | 'failed' | 'cancelled'
  /**
   * Cloud executor tier. standard and large are task tiers; daily hosts cloud daily-bot turn processes.
   */
  tier?: 'standard' | 'large' | 'daily'
  session_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  snapshot_id?: string
  last_event_seq: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  updated_at: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "task_resume".
 */
export interface TaskResume {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  snapshot_id?: string
  tier?: 'standard' | 'large'
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "task_approve".
 */
export interface TaskApprove {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  approval_id: string
  decision: 'approve' | 'reject'
  note?: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "task_answer".
 */
export interface TaskAnswer {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  question_id: string
  answer: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "lease_acquire".
 */
export interface LeaseAcquire {
  holder: Holder
  ttl_s?: number
}
export interface Holder {
  kind: 'device' | 'task' | 'cloud_bot'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
}
/**
 * Body of renew and release.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "lease_token_body".
 */
export interface LeaseTokenBody {
  lease_token: string
}
/**
 * Current holder hands the lease to another holder; the response carries the new holder's token.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "lease_transfer".
 */
export interface LeaseTransfer {
  lease_token: string
  to: Holder
}
/**
 * Forced reclaim by the user (one-tap switch back to cloud) or an admin; old holder's token stops working.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "lease_reclaim".
 */
export interface LeaseReclaim {
  to: Holder
  reason: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "blobs_missing_request".
 */
export interface BlobsMissingRequest {
  /**
   * @maxItems 1000
   */
  sha256: string[]
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "blobs_missing_response".
 */
export interface BlobsMissingResponse {
  missing: string[]
}
/**
 * POST /v1/sync/workspaces/{workspace_id}/revisions. Every blob referenced must already exist.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "revision_commit".
 */
export interface RevisionCommit {
  lease_token: string
  parent: number
  entries: ManifestEntry[]
}
export interface ManifestEntry {
  /**
   * POSIX path relative to workspace root; no .. segments.
   */
  path: string
  /**
   * Lowercase hex SHA-256 digest.
   */
  sha256: string
  size: number
  /**
   * POSIX mode bits, e.g. 420 (0644) or 493 (0755).
   */
  mode?: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  mtime?: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "stream_info".
 */
export interface StreamInfo {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  stream: string
  length: number
  segments: Segment[]
}
/**
 * A segment of an append-only stream (session JSONL), at most 4 MiB. Segments of a stream are contiguous: offset equals the previous segment's offset + length.
 */
export interface Segment {
  kind: 'segment'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  /**
   * Stream path, e.g. sessions/<session_id>.jsonl.
   */
  stream: string
  index: number
  offset: number
  length: number
  /**
   * Lowercase hex SHA-256 digest.
   */
  sha256: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_changes_push".
 */
export interface BotChangesPush {
  /**
   * Bot-workspace lease. Without it (a non-holder, e.g. a device the bot was taken from while it was offline) only inserts into the history tables (trigger, decision, memory) are taken, to merge by union; everything else comes back in conflicts.
   */
  lease_token: string
  changes: {
    table: string
    /**
     * Primary key as a JSON string or object of key columns.
     */
    pk:
      | string
      | {
          [k: string]: unknown
        }
    op: 'insert' | 'update' | 'delete'
    row?: {
      [k: string]: unknown
    }
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    origin_instance: string
    /**
     * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
     */
    at: string
  }[]
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_changes_page".
 */
export interface BotChangesPage {
  changes: SqliteChange[]
  last_seq: number
  /**
   * Changes refused from a writer that does not hold the bot lease, each as sent plus `current`: the record's latest change in the stream ({seq, op, row?}), or null when the stream has no such record. The writer puts its copy back to `current` and shows the member what was not taken.
   */
  conflicts?: {
    [k: string]: unknown
  }[]
}
/**
 * Record-level change of the bot workspace orchestrator.sqlite. The history (trigger/decision/memory) merges by union; everything else, including effect and outbox (work for whoever runs the bot), follows the active instance, and a stale writer's changes come back as conflicts.
 */
export interface SqliteChange {
  kind: 'sqlite_change'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  bot_user_id: string
  /**
   * Server-assigned, strictly increasing per bot workspace.
   */
  seq: number
  table: string
  /**
   * Primary key as a JSON string or object of key columns.
   */
  pk:
    | string
    | {
        [k: string]: unknown
      }
  op: 'insert' | 'update' | 'delete'
  /**
   * Full row after the change; absent for delete.
   */
  row?: {
    [k: string]: unknown
  }
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  origin_instance: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  at: string
}
/**
 * One event of the bot's conversation log (1.6.0): an event of the member's bot's main dsh Session as the engine stores it, kept and returned as sent. seq is its position in the log, from 0.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_log_event".
 */
export interface BotLogEvent {
  seq: number
  [k: string]: unknown
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_log_push".
 */
export interface BotLogPush {
  /**
   * Bot-workspace lease. Only its holder appends; anything else is 409 lease_conflict.
   */
  lease_token: string
  /**
   * The length the writer believes the log has; it must be the log's length (otherwise 409 offset_conflict with current.length). events[i].seq must be offset + i.
   */
  offset: number
  events: BotLogEvent[]
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_log_length".
 */
export interface BotLogLength {
  length: number
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_log_page".
 */
export interface BotLogPage {
  /**
   * Events from the asked offset on, at most limit and about 1 MiB of JSON (at least one when there is one).
   */
  events: BotLogEvent[]
  /**
   * The log's length now.
   */
  length: number
}
/**
 * GET /v1/sessions/config (1.10.0, ADR 0013): the organization's session redaction key. The same for every device of the organization and over time; key_id changes when it does.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "sessions_config".
 */
export interface SessionsConfig {
  /**
   * 32 bytes, base64. HMAC key of the {{KIND_hash8}} placeholders.
   */
  redaction_key: string
  key_id: string
}
/**
 * Redaction done on the device: rule version and hits per kind (never the values).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_redaction".
 */
export interface SessionRedaction {
  version: string | number
  hits: {
    [k: string]: number
  }
}
/**
 * PUT /v1/sessions/{id} (1.10.0): a session's manifest, sent when it starts and again when it changes. Unknown fields are kept and returned.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_manifest".
 */
export interface SessionManifest {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  project_id?: string
  issue_id?: string
  generation?: number
  ticket_id?: string
  /**
   * Coding card (ADR 0011), as the client has it.
   */
  card?: string | {}
  /**
   * Alcove task ids this conversation used, in order.
   */
  tasks: string[]
  /**
   * The agents' own session ids, in order.
   */
  agent_sessions: string[]
  /**
   * task, issue-run, code-owner, code-review, terminal or shell.
   */
  kind: string
  runtime: string
  executor: string
  mode: string
  model?: string
  worktree?: string
  branch?: string
  base?: string
  title?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  started_at: string
  status: SessionStatus
  /**
   * Tokens and durations, as the client counts them.
   */
  usage?: {}
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class?: 'public' | 'internal' | 'confidential'
  redaction: SessionRedaction
}
/**
 * PUT /v1/sessions/{id}/end (1.10.0).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_end".
 */
export interface SessionEnd {
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  ended_at: string
  status: SessionStatus
  usage?: {}
}
/**
 * A session in the repository (1.10.0): the manifest as last put, and the server's fields. A purged session (retention or an administrator) is a stub: purged_at is set, summary is gone and its events read as empty.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session".
 */
export interface Session {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
  /**
   * The org_user_id that writes it.
   */
  member: string
  /**
   * The device that writes it.
   */
  device: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  project_id?: string
  issue_id?: string
  kind: string
  runtime: string
  executor: string
  mode: string
  status: SessionStatus
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  started_at: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  ended_at?: string
  /**
   * Number of events stored: the last seq.
   */
  length: number
  bytes: number
  /**
   * The last compaction summary or report, as text.
   */
  summary?: string
  /**
   * 1.11.0: the seq of the event the summary was taken from, so the org bot (which reads summaries, not events) can cite the range it drew from.
   */
  summary_seq?: number
  /**
   * done: every stored segment went through server-side NER; skipped: at least one did not (NER off by policy, no detector configured, or the detector failed).
   */
  ner_state: 'done' | 'skipped'
  /**
   * Placeholders server-side NER put in, per kind.
   */
  ner_hits?: {
    [k: string]: number
  }
  /**
   * The member has left the organization (shown as 「已离开」); the session stays.
   */
  member_left: boolean
  /**
   * The member's display name in the directory, when it has one.
   */
  member_name?: string
  /**
   * The project the session counts under for its members: its project, its Issue's, or the project whose code workspace it ran in. Absent when none.
   */
  scope_project?: string
  /**
   * The last pull request its events named (an artifact of kind pr).
   */
  pr?: {
    url: string
    branch?: string
    state?: string
  }
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  created_at?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  updated_at?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  purged_at?: string
  purge_reason?: 'retention' | 'admin'
}
/**
 * GET /v1/sessions (1.10.0): the sessions the caller may see that match, newest first.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_list".
 */
export interface SessionList {
  sessions: Session[]
}
/**
 * One stored segment of a session's events. offset is the session length before it (in events): first_seq = offset + 1.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_segment".
 */
export interface SessionSegment {
  segment_id: string
  offset: number
  first_seq: number
  last_seq: number
  /**
   * Lowercase hex SHA-256 digest.
   */
  sha256?: string
  /**
   * Lowercase hex SHA-256 digest.
   */
  request_sha256?: string
}
/**
 * 200 of POST /v1/sessions/{id}/events (1.10.0): the new length and the segment stored, or, for a segment_id already stored, the current length and duplicate: true.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_append".
 */
export interface SessionAppend {
  length: number
  duplicate?: true
  segment?: SessionSegment
}
/**
 * current of the 409 offset_conflict of POST /v1/sessions/{id}/events: the session's length and the segments stored at or after the offset asked, in order.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_offset_conflict".
 */
export interface SessionOffsetConflict {
  length: number
  segments: SessionSegment[]
}
/**
 * One event of a session as the device's host wrote it (ADR 0013 第 2 节), returned as stored. seq is its position, from 1.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_event".
 */
export interface SessionEvent {
  seq: number
  type: string
  [k: string]: unknown
}
/**
 * GET /v1/sessions/{id}/events (1.10.0).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "session_events_page".
 */
export interface SessionEventsPage {
  /**
   * Events with seq > offset, at most limit and about 1 MiB (at least one when there is one).
   */
  events: SessionEvent[]
  length: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  purged_at?: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_instance_register".
 */
export interface BotInstanceRegister {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  device_id: string
  display_name?: string
}
/**
 * POST /v1/bot/instances/{instance_id}/handed_over (1.6.0): the device that runs the bot handed it over, as a bot.handover event asked.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_handed_over".
 */
export interface BotHandedOver {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  handover_id: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_activate".
 */
export interface BotActivate {
  /**
   * Reclaim the bot-workspace lease even if the active instance is unreachable.
   */
  force?: boolean
}
/**
 * POST /v1/bot/messages: a message the user typed in Alcove's daily bot view; Cloister turns it into a Trigger of source client.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "client_message".
 */
export interface ClientMessage {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  client_msg_id: string
  text: string
  thread_id?: string
}
/**
 * POST /v1/bot/actions/{action_id}: user pressed an OutboxMessage action in Alcove. Settled by bot host without the engine.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "action_response".
 */
export interface ActionResponse {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  message_id: string
  kind: 'confirm' | 'reject' | 'later'
}
/**
 * POST /v1/bot/outbox: the active device instance hands its turn's outbox messages to bot host for fan-out to client and WeCom.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "outbox_post".
 */
export interface OutboxPost {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  turn_id?: string
  messages: OutboxMessage[]
}
/**
 * A message the engine hands to the host via channel.send. All fields are identical to $defs.OutboxMessage in Dovetail's daily-tools host interface. Hosts settle confirm/reject/later actions directly, without waking the engine unless the message asks to hear of it (settlement); channels without buttons degrade to numbered text.
 */
export interface OutboxMessage {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
  channel: ChannelRef
  text: string
  kind: 'acknowledgement' | 'reply' | 'notice'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticketId?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  at: string
  /**
   * Architecture 5.2 rate-limit class. Absent means derived from kind: acknowledgement -> acknowledgement, reply -> answer, notice -> attention.
   */
  purpose?: 'acknowledgement' | 'answer' | 'result' | 'attention'
  /**
   * Quick actions. confirm/reject/later are settled by bot host without waking the engine (PRD F8); deeplink opens Alcove.
   */
  actions?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    id: string
    kind: 'confirm' | 'reject' | 'later' | 'deeplink'
    label: string
    url?: string
  }[]
  /**
   * "report": once the person chose a confirm/reject/later action, the host tells the engine with action.settled { messageId, actionId, kind, at } (the engine is started for it if need be). Only the host can say so; the engine applies a proposed change of its settings or prompts on nothing else.
   */
  settlement?: 'report'
  /**
   * Host-routing metadata (ADR 0008: `plan` marks the start-gate card).
   */
  meta?: {}
}
/**
 * Write-only address on a thread (dsh-superagent ChannelRef). The address format belongs to the Source.
 */
export interface ChannelRef {
  source: string
  thread: string
  address: {
    [k: string]: string
  }
}
/**
 * POST /v1/deliveries (org-tools): one member's bot delivers an item to another member's daily bot; arrives there as a Trigger of source delivery.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "delivery_request".
 */
export interface DeliveryRequest {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  to_org_user_id: string
  text: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticket_id?: string
  kind?: 'info' | 'request' | 'schedule_proposal'
}
/**
 * POST /v1/gateway/audit (gatehouse-cloister AuditSink). Idempotent on record id.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "audit_ingest".
 */
export interface AuditIngest {
  /**
   * @minItems 1
   * @maxItems 500
   */
  records: [AuditRecord, ...AuditRecord[]]
}
/**
 * One audit record (PRD F6, architecture 6.3). Records from Gatehouse (via gatehouse-cloister) carry only redacted content: category counts, never originals.
 */
export interface AuditRecord {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
  origin:
    | 'gateway'
    | 'access'
    | 'sync'
    | 'orchestrator'
    | 'bothost'
    | 'delivery'
    | 'policy'
    | 'console'
    | 'watchdog'
    | 'client'
    | 'project'
  /**
   * Who acted: org_user_id, admin id, bot instance id, or service name.
   */
  actor: string
  on_behalf_of?: string
  /**
   * Dotted verb, e.g. model.call, sync.commit, lease.reclaim, policy.update, workspace.migrate, memory.read.
   */
  action: string
  resource: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id?: string
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class?: 'public' | 'internal' | 'confidential'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  executor_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  instance_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  task_id?: string
  policy_version?: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  ts: string
  result: 'ok' | 'denied' | 'error'
  reason?: string
  /**
   * Present when origin is gateway.
   */
  gateway?: {
    route_group?: string
    model?: string
    target?: 'local' | 'external' | 'byo_api'
    redaction_mode?: 'off' | 'audit' | 'mask' | 'warn' | 'block'
    /**
     * Category -> count; never the matched values.
     */
    redaction_counts?: {
      [k: string]: number
    }
    tokens_in?: number
    tokens_out?: number
  }
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "accepted".
 */
export interface Accepted {
  accepted: number
}
/**
 * PUT /v1/sync/workspaces/{workspace_id}: registers an org workspace in the caller's namespace or renames it. data_class may only move to a stricter class (public < internal < confidential).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "workspace_meta".
 */
export interface WorkspaceMeta {
  name: string
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class: 'public' | 'internal' | 'confidential'
}
/**
 * An org workspace in the caller's namespace (GET /v1/sync/workspaces, PUT /v1/sync/workspaces/{workspace_id}).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "org_workspace".
 */
export interface OrgWorkspace {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  name: string
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class: 'public' | 'internal' | 'confidential'
  /**
   * 0 before the first revision.
   */
  latest_revision: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  created_at: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  updated_at: string
}
/**
 * POST /v1/access/gateway-token: a gateway_token for running a registered org workspace on this device (local execution through the org gateway).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "gateway_token_request".
 */
export interface GatewayTokenRequest {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
}
/**
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "gateway_token_grant".
 */
export interface GatewayTokenGrant {
  /**
   * Opaque; Gatehouse resolves it through POST /v1/gateway/resolve. TTL at most 1 h.
   */
  gateway_token: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at: string
  /**
   * Base URL of the org gateway (OpenAI/Anthropic-compatible), when the deployment configures one.
   */
  gateway_url?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class: 'public' | 'internal' | 'confidential'
}
/**
 * POST /v1/access/member-claim: a member claim for this device's Alcove mesh identity (Charter ADR 0012 design 8, B7). The first request binds the Cloister device to this mesh identity; a later one naming another is refused (409 mesh_binding_conflict), as is one naming a mesh device bound to another device in use.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "member_claim_request".
 */
export interface MemberClaimRequest {
  /**
   * Alcove's mesh device id (identity.json id).
   */
  mesh_device_id: string
  /**
   * Alcove's mesh Ed25519 public key, standard base64 of the 32 raw bytes.
   */
  mesh_public_key: string
}
/**
 * POST /v1/access/device-enrollments (1.15.0): an approved device vouches for another Alcove device of the same member. The code it gets is bound to this member and this mesh identity.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "device_enrollment_request".
 */
export interface DeviceEnrollmentRequest {
  /**
   * The new Alcove device's mesh device id.
   */
  mesh_device_id: string
  /**
   * The new Alcove device's mesh Ed25519 public key, standard base64 of the 32 raw bytes.
   */
  mesh_public_key: string
  /**
   * What the issuer calls the new device (audit only).
   */
  name?: string
}
/**
 * Response of POST /v1/access/device-enrollments: a single-use enrollment_code for /v1/access/join, valid 10 minutes. Shown only here; stored as a hash.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "device_enrollment".
 */
export interface DeviceEnrollment {
  enrollment_code: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at: string
}
/**
 * Response of POST /v1/access/forge-credential (1.15.0, no body): a Gitea access token for the member, minted for this device (scopes write:repository, read:user). A new call replaces this device's earlier token; it is revoked when the device is revoked or the member leaves. For an account the member bound (1.16.0, kind oauth) it is a short-lived OAuth access token; once the member leaves, no new one is issued.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "forge_credential".
 */
export interface ForgeCredential {
  /**
   * Gitea's web origin (git over HTTPS: <base_url>/<owner>/<repo>.git).
   */
  base_url: string
  /**
   * The member's Gitea login.
   */
  login: string
  /**
   * Gitea access token; HTTP basic auth as login:token.
   */
  token: string
  /**
   * 1.16.0. provisioned: the account Cloister made for the member, and a token of this device's own; oauth: an account the member had and bound (POST /v1/access/forge-binding), and a short-lived OAuth access token.
   */
  kind?: 'provisioned' | 'oauth'
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at?: string
}
/**
 * Response of POST /v1/access/forge-binding (1.16.0, no body): the Gitea OAuth page that binds an account the member already has. The device opens url in the member's browser; after Gitea, Cloister asks there to confirm the account and the member, then tells the member's devices forge.updated.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "forge_binding".
 */
export interface ForgeBinding {
  url: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at: string
}
/**
 * A member claim: mc1.<payload>.<sig>. payload is base64url (no padding) of the JSON member_claim_payload; sig is base64url of the Ed25519 signature over the bytes 'precinct-member-claim/1.' + payload, by a key of the policy snapshot's member_claim_keys.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "member_claim_grant".
 */
export interface MemberClaimGrant {
  claim: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at: string
}
/**
 * What a member claim says (iat and exp in Unix seconds).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "member_claim_payload".
 */
export interface MemberClaimPayload {
  v: 1
  iss: 'cloister'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_user_id: string
  /**
   * The Cloister device the claim was issued to.
   */
  device_id: string
  mesh_device_id: string
  mesh_public_key: string
  iat: number
  exp: number
}
/**
 * POST /v1/access/bot-gateway-token (no body): a gateway_token for the member's daily bot engine on this device (an organisation member's bot workspace is the organisation's), so its model calls go through the org gateway like an org workspace's. The bot's conversation is internal.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "bot_gateway_token_grant".
 */
export interface BotGatewayTokenGrant {
  /**
   * Opaque; Gatehouse resolves it through POST /v1/gateway/resolve (a context without workspace_id). TTL at most 1 h.
   */
  gateway_token: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at: string
  /**
   * Base URL of the org gateway, when the deployment configures one.
   */
  gateway_url?: string
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class: 'public' | 'internal' | 'confidential'
}
/**
 * local_task (1.3.0): the cloud daily bot asks the user's devices to run a work task locally (daily-tools host interface task.launch / task.input / task.stop). op launch: show a confirmation card; the device that answers runs the worker. settled: another device (or a timeout) settled the request, close the card. input and stop go to the device that accepted.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "local_task_event".
 */
export interface LocalTaskEvent {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  task_id: string
  op: 'launch' | 'settled' | 'input' | 'stop'
  title?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticket_id?: string
  /**
   * launch: the worker's first input (JSON text from the engine, includes the mandate limits).
   */
  prompt?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at?: string
  /**
   * settled: the outcome.
   */
  state?: 'accepted' | 'declined' | 'expired'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  device_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  input_id?: string
  /**
   * input: the user's follow-up for the running worker.
   */
  text?: string
  reason?: string
}
/**
 * POST /v1/bot/local-tasks/{task_id}/answer: the user confirmed or declined a local_task launch on this device. The first answer wins (409 conflict afterwards).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "local_task_answer".
 */
export interface LocalTaskAnswer {
  accepted: boolean
  /**
   * The local workspace the worker runs in (Alcove workspace id, device-local). With cloud_task_id: the org workspace the cloud task runs on.
   */
  workspace_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  cloud_task_id?: string
  reason?: string
}
/**
 * POST /v1/bot/local-tasks/{task_id}/updates: one worker event from the device that accepted the task, relayed to the engine as task.update (idempotent by event.id).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "local_task_update".
 */
export interface LocalTaskUpdate {
  event: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    id: string
    kind: 'started' | 'report' | 'failed' | 'ended'
    sessionRef?: string
    text?: string
    final?: boolean
    state?: 'progress' | 'ready' | 'blocked' | 'failed' | 'dropped'
    question?: string | null
    /**
     * The Trigger ids of the people's messages this report answers (daily-tools task.update).
     */
    answers?: string
    reason?: string
  }
}
/**
 * POST /v1/admin/invites (1.8.0): a single-use invite code for one member, for organizations without WeCom sign-in.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "invite_request".
 */
export interface InviteRequest {
  /**
   * The member's WeCom userid (the account in 通讯录), so the WeCom channel knows them.
   */
  org_user_id: string
  display_name: string
  department?: string
  /**
   * Default 7 days.
   */
  expires_in_s?: number
}
/**
 * An invite (1.8.0). code, and join_link (1.14.0), the alcove:// link that joins with it in one click, are only in the answer to POST /v1/admin/invites: the code is not stored.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "invite".
 */
export interface Invite {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  invite_id: string
  org_user_id: string
  display_name: string
  department?: string
  state: 'open' | 'used' | 'revoked' | 'expired'
  code?: string
  join_link?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  created_at: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  used_at?: string
  used_by_device?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  revoked_at?: string
}
