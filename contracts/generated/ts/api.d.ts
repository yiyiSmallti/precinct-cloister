/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * POST /v1/access/join. Either code, the single-use WeCom code from the OAuth or QR callback (5 min), or invite_code (1.8.0), a single-use code the admin made for this member (POST /v1/admin/invites); not both.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "join_request".
 */
export type JoinRequest = {
  [k: string]: unknown
}
/**
 * Discrete (non-streaming) task progress event emitted by the orchestrator to bot host's task-events Source. approval_request and question go to the user's Router first. Architecture 6.1.
 */
export type Event = {
  [k: string]: unknown
} & {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  task_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticket_id?: string
  /**
   * Per-task, strictly increasing from 1; consumers dedupe on (task_id, seq).
   */
  seq: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  ts: string
  type:
    | 'started'
    | 'progress'
    | 'waiting'
    | 'approval_request'
    | 'question'
    | 'blocked'
    | 'paused'
    | 'resumed'
    | 'finished'
    | 'failed'
    | 'dropped'
  summary: string
  /**
   * Pointer for clients to fetch the full dsh events on demand.
   */
  dsh_event_ref?: string
  approval?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    approval_id: string
    action: string
    detail?: string
  }
  question?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    question_id: string
    prompt: string
    options?: string[]
  }
  /**
   * progress: the tool call this progress is about, when the runner reports it. args_hash is a digest of the arguments, never the arguments themselves; the watchdog compares consecutive calls with it.
   */
  tool?: {
    name: string
    args_hash?: string
  }
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  snapshot_id?: string
  error?: {
    code: string
    message: string
  }
}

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
   * With a conflict: the current server-side object.
   */
  current?: {
    [k: string]: unknown
  }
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
 * One event on GET /v1/access/stream (Server-Sent Events; SSE event name = type, data = this object).
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "server_event".
 */
export interface ServerEvent {
  /**
   * Resume with Last-Event-ID.
   */
  id: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  at: string
  type:
    | 'policy.updated'
    | 'wipe'
    | 'lease.changed'
    | 'bot.instance'
    | 'bot.turn'
    | 'outbox.message'
    | 'task.event'
    | 'device.state'
    | 'local_task'
    | 'outbox.settled'
    | 'bot.handover'
  policy_version?: number
  lease?: Lease
  instance?: BotInstance
  /**
   * bot.turn: bot host forwards Triggers to the active device instance, which runs a local daily turn and replies via channel.send results (POST /v1/bot/outbox).
   */
  turn?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    turn_id: string
    triggers: Trigger[]
  }
  message?: OutboxMessage
  event?: Event
  device_state?: 'pending' | 'approved' | 'rejected' | 'revoked'
  local_task?: LocalTaskEvent
  /**
   * bot.handover (1.6.0): the bot is being moved away from this device by a switch made elsewhere (another device, WeCom). The device's bot engine pushes what it changed and exits, then the device answers POST /v1/bot/instances/{instance_id}/handed_over; the switch waits for that up to CLOISTER_BOT_HANDOVER_S.
   */
  handover?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    handover_id: string
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    instance_id: string
  }
  /**
   * outbox.settled: one of the user's messages had a confirm / reject / later action settled (here or on WeCom); every device drops its buttons.
   */
  settled?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    message_id: string
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    action_id: string
    kind: 'confirm' | 'reject' | 'later'
  }
}
/**
 * Single-writer lease on an organization workspace or a bot workspace (same mechanism). Writes to sync carry lease_token; sync rejects a token whose generation is not current (fencing). Architecture 4.5, SPEC 3.2.
 */
export interface Lease {
  /**
   * workspace:<workspace_id> or bot:<org_user_id>.
   */
  resource: string
  /**
   * Opaque; returned only to the holder (acquire, renew, transfer target).
   */
  lease_token?: string
  /**
   * Increments on every acquire, transfer, or forced reclaim.
   */
  generation: number
  holder: Holder
  state: 'held' | 'released' | 'expired' | 'reclaimed'
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  acquired_at: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  expires_at: string
  /**
   * Default 1800; the holder renews by heartbeat.
   */
  ttl_s: number
  /**
   * Set when state is reclaimed: who forced it (admin or user).
   */
  reclaimed_by?: string
}
export interface Holder {
  kind: 'device' | 'task' | 'cloud_bot'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
}
/**
 * A host instance of a user's daily bot. Exactly one instance per user is active at a time; default cloud. Architecture 4.6.
 */
export interface BotInstance {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  instance_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_user_id: string
  kind: 'cloud' | 'device'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  device_id?: string
  display_name?: string
  state: 'active' | 'standby' | 'unreachable'
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  last_seen: string
  /**
   * Generation of the bot-workspace lease this instance holds while active.
   */
  lease_generation?: number
}
/**
 * One immutable inbound event produced by a Source. Field-for-field identical to $defs.Trigger in Dovetail's daily-tools host interface (bundles/daily-tools/protocol/host-interface.schema.json, from dsh-superagent core/model.ts), because bot host delivers it unchanged via source.deliver. text and meta are untrusted external data. When bot host settles an OutboxMessage action for a message with ticketId, it follows up with a Trigger on the same source and thread: human true, text = the button label, meta.action = { messageId, actionId, kind }.
 */
export interface Trigger {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
  /**
   * Source instance name. Cloister sources: client, wecom, delivery, task-events, schedule, watchdog (per user) and wecom-group (org bot).
   */
  source: string
  /**
   * Every thread the trigger belongs to; threads[0] is the primary thread that hosts its evaluation.
   *
   * @minItems 1
   */
  threads: [ThreadRef, ...ThreadRef[]]
  actor: ActorRef
  /**
   * Source-declared: written by a person, not a bot, CI, or this agent.
   */
  human: boolean
  /**
   * Source-declared: the sender mentioned the agent or sent a direct message.
   */
  addressed?: 'mention' | 'direct'
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  at: string
  text: string
  channel?: ChannelRef
  /**
   * Files the trigger carries. path is a local path inside the engine's bot workspace (host-interface Attachment).
   */
  attachments?: {
    name: string
    mime: string
    path: string
  }[]
  url?: string
  /**
   * Source-native details; the engine never interprets them.
   */
  meta: {
    [k: string]: unknown
  }
}
/**
 * Thread identity (dsh-superagent ThreadRef). The rule that derives id belongs to the Source.
 */
export interface ThreadRef {
  source: string
  id: string
}
/**
 * Actor identity in a Source's own vocabulary (dsh-superagent ActorRef).
 */
export interface ActorRef {
  source: string
  id: string
  /**
   * Display name, when the Source knows it.
   */
  name?: string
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
 * POST /v1/tasks. Cloud task dispatch from platform-core (task.launch cloud) or the cloister plugin. Cloister fills tokens, executor, dsh_version and lease to build the TaskSpec.
 *
 * This interface was referenced by `CloisterAPIV1RequestAndResponseBodies`'s JSON-Schema
 * via the `definition` "task_request".
 */
export interface TaskRequest {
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
 * An invite (1.8.0). code is only in the answer to POST /v1/admin/invites: it is not stored.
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
