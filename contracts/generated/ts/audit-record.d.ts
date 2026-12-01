/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * One audit record (PRD F6, architecture 6.3). Records from Gatehouse (via gatehouse-cloister) carry only redacted content: category counts, never originals.
 */
export interface AuditRecord {
  /**
   * Producer-assigned; ingest is idempotent on id.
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
