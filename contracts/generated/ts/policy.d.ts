/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * This interface was referenced by `PolicySnapshot`'s JSON-Schema
 * via the `definition` "redaction_action".
 */
export type RedactionAction = 'keep' | 'mask' | 'warn' | 'block'

/**
 * Effective policy for one user, merged edition -> department -> user (a lower level may only tighten) and versioned. Delivered to Alcove's cloister plugin and to Gatehouse. Rule structure: architecture 6.4. An admin-edited level is $defs.layer.
 */
export interface PolicySnapshot {
  /**
   * Monotonic per org; any layer change produces a new version.
   */
  policy_version: number
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  org_user_id?: string
  department?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  issued_at: string
  /**
   * Which layer versions this snapshot was merged from.
   */
  layers?: {
    level: 'edition' | 'department' | 'user'
    target: string
    version: number
  }[]
  rules: Rules
}
/**
 * This interface was referenced by `PolicySnapshot`'s JSON-Schema
 * via the `definition` "rules".
 */
export interface Rules {
  models?: {
    allowed_groups?: string[]
    /**
     * data_class -> allowed route group patterns, e.g. confidential: [local-*].
     */
    data_class_routing?: {
      [k: string]: string[]
    }
  }
  redaction?: Redaction
  byo_api?: {
    enabled?: boolean
    max_data_class?: 'public' | 'internal'
    allowed_providers?: string[]
  }
  workspaces?: {
    local_org_workspace?: {
      enabled?: boolean
      offline_grace_days?: number
    }
    migrate_org_to_personal?: {
      enabled?: boolean
      /**
       * Data classification of a workspace or request. confidential is routed to organization-local models only.
       */
      max_data_class?: 'public' | 'internal' | 'confidential'
    }
    cross_scope_copy?: 'deny' | 'confirm' | 'allow'
  }
  executors?: {
    cloud?: {
      tiers?: ('standard' | 'large' | 'daily')[]
      budget?: number
    }
    local?: {
      enabled?: boolean
      platforms?: string[]
      max_concurrent_runtimes?: number
      idle_timeout_min?: number
    }
    /**
     * ADR 0018: the loosest permission tier a member's executors may run org work at; the Alcove plugin hands it to Alcove as PRECINCT_PERMISSION_MAX. Absent is workspace.
     */
    permission?: {
      max?: 'read-only' | 'ask' | 'workspace' | 'full'
    }
  }
  devices?: {
    require_admin_approval?: boolean
    max_devices_per_user?: number
  }
  channels?: {
    enabled?: ('client' | 'wecom')[]
    proactive_push?: boolean
  }
  memory?: {
    admin_access?: 'none' | 'audit_only' | 'read'
    retention_days?: number
    on_leave?: 'destroy' | 'export_then_destroy'
  }
  /**
   * Session repository (ADR 0013, API 1.10.0): sessions of organization workspaces uploaded to Cloister.
   */
  sessions?: {
    /**
     * required: every session of an organization workspace is uploaded; off: none. A member cannot turn it off for one session.
     */
    upload?: 'required' | 'off'
    include_reasoning?: boolean
    /**
     * Full long tool results and diffs as attachments.
     */
    attachments?: boolean
    /**
     * Per kind (PHONE, ID_CARD, BANK_CARD, EMAIL, PERSON, …): mask or keep; a kind not listed is masked. SECRET is always masked and cannot be listed.
     */
    redaction?: {
      [k: string]: 'mask' | 'keep'
    }
    /**
     * auto: server-side NER where Cloister has a detector configured; off: none.
     */
    ner?: 'auto' | 'off'
    /**
     * Sessions ended longer ago lose their events, attachments and search text and keep a stub; 0: kept indefinitely.
     */
    retention_days?: number
    /**
     * project: members of a session's project see the sessions on its Issues, owners also those in its code workspace; self: only the member and holders of sessions.read.
     */
    visibility?: 'project' | 'self'
  }
  projects?: {
    enabled?: boolean
    code?: {
      auto_merge?: boolean
    }
  }
  daily_bot?: {
    allow_local_primary?: boolean
    default_primary?: 'cloud' | 'device'
    /**
     * 总 bot 能力开关（ADR 0008 决定 1）：按能力授权宿主方法，默认全开
     */
    org_caps?: {
      project_read?: boolean
      knowledge_write?: boolean
      notify?: boolean
      issues_propose?: boolean
    }
    max_device_instances?: number
    wecom_conversation?: boolean
    /**
     * Local time window [start, end), e.g. 08:00-21:00; it may wrap past midnight. Equal start and end mean the whole day; a window with an hour past 24 or a minute past 59 sets no limit.
     */
    proactive_push_hours?: string
    cloud_turn_idle_timeout_min?: number
    /**
     * Engine accept mode (architecture 5.2); org bot is fixed to observe.
     */
    accept_mode?: 'off' | 'observe' | 'auto'
  }
  alcove_plugins?: {
    /**
     * dovetail, or an org mirror URL.
     */
    registry?: string
    /**
     * Allowlist; empty means unrestricted.
     */
    allowed?: PackageRef[]
    required?: PackageRef[]
    require_signature?: boolean
    /**
     * Ed25519 public keys (base64) trusted for org-signed packages (Dovetail SPEC 2).
     */
    org_public_keys?: string[]
  }
  dsh_bundles?: {
    org_workspace_allowed?: PackageRef[]
    personal_workspace?: 'unrestricted' | 'allowed_only'
    registry?: string
  }
}
/**
 * This interface was referenced by `PolicySnapshot`'s JSON-Schema
 * via the `definition` "redaction".
 */
export interface Redaction {
  mode_by_target?: {
    local?: 'off' | 'audit' | 'mask'
    external?: 'audit' | 'mask' | 'block'
    byo_api?: 'audit' | 'mask' | 'block'
  }
  block_if_confidential_external?: boolean
  categories?: {
    [k: string]: RedactionAction
  }
  /**
   * Reference to the org/department dictionary.
   */
  org_dictionary?: string
  never_mask?: string[]
  ner?: {
    enabled?: boolean
    model?: string
    threshold?: number
    timeout_ms?: number
  }
  fail_closed?: boolean
  record_retention_days?: number
  images_external?: 'block' | 'allow_internal'
  vault_ttl?: 'session'
}
export interface PackageRef {
  name: string
  /**
   * npm semver range, as accepted by dsh plugin install.
   */
  version_range: string
}
/**
 * One admin-edited policy level. Only fields present override the level above, and only toward stricter values.
 *
 * This interface was referenced by `PolicySnapshot`'s JSON-Schema
 * via the `definition` "layer".
 */
export interface Layer {
  level: 'edition' | 'department' | 'user'
  /**
   * Edition name, department id, or org_user_id.
   */
  target: string
  version: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  updated_at?: string
  updated_by?: string
  rules: Rules
}
