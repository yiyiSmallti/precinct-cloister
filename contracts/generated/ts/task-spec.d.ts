/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * A work task (a Ticket's Assignment) dispatched to an executor. Architecture 6.1.
 */
export interface TaskSpec {
  cloud_environment?: CloudEnvironment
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
  org_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_user_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  /**
   * Lease held for workspace_id. Project workers read an isolated project snapshot and pass an empty string.
   */
  lease_token: string
  project?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    project_id: string
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    issue_id: string
    generation: number
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    assignment_id: string
    kind: 'file' | 'code' | 'answer'
    repo?: string
  }
  executor: {
    kind: 'cloud' | 'local'
    /**
     * Cloud executor tier. standard and large are task tiers; daily hosts cloud daily-bot turn processes.
     */
    tier?: 'standard' | 'large' | 'daily'
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    executor_id?: string
  }
  profile: 'worker' | 'daily'
  dsh_version: string
  workspace_source:
    | {
        kind: 'sync'
        /**
         * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
         */
        workspace_id: string
        revision: number
      }
    | {
        kind: 'snapshot'
        /**
         * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
         */
        snapshot_id: string
      }
  /**
   * dsh session to continue; absent starts a new session.
   */
  session_id?: string
  prompt: string
  attachments?: FileRef[]
  /**
   * The Ticket's immutable Mandate.
   */
  mandate_ref: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    mandate_id: string
    policy_version: number
    scope?: string
    strength: 'explicit' | 'inferred'
    rule?: string
  }
  /**
   * Environment carries no credentials; business CLIs pick credentials through wrappers.
   */
  env_policy: 'strip_secrets'
  tokens: {
    /**
     * Reference resolved by the orchestrator; never the token itself.
     */
    gateway_key_ref: string
    business_tokens: {
      /**
       * e.g. calendar.read, docs.read:<space>, inbox.post:<user>
       */
      scope: string
      ttl_s: number
    }[]
  }
  limits: {
    wall_clock_s?: number
    idle_timeout_s?: number
    tokens?: number
    /**
     * Budget in the organization's accounting unit.
     */
    cost?: number
  }
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class: 'public' | 'internal' | 'confidential'
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  created_at?: string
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
