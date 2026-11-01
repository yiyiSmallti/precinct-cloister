/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * Response of POST /v1/gateway/resolve, mapped 1:1 by gatehouse-cloister onto Gatehouse AuthPolicy.Resolve (Gatehouse SPEC 3.3). The request body is $defs.resolve_request.
 */
export interface GatewayContext {
  /**
   * org_id.
   */
  tenant: string
  /**
   * org_user_id; the org bot is "org".
   */
  user: string
  department?: string
  on_behalf_of?: string
  /**
   * Bot instance or task that holds the token, for audit.
   */
  instance_id?: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id?: string
  /**
   * Data classification of a workspace or request. confidential is routed to organization-local models only.
   */
  data_class: 'public' | 'internal' | 'confidential'
  allowed_groups: string[]
  /**
   * Model allowlist bound into the token; absent means any model in allowed_groups.
   */
  models?: string[]
  byo_api: {
    enabled: boolean
    /**
     * Data classification of a workspace or request. confidential is routed to organization-local models only.
     */
    max_class?: 'public' | 'internal' | 'confidential'
  }
  budget?: {
    tokens_remaining?: number
    period?: 'day' | 'month'
    department_tokens_remaining?: number
  }
  redaction?: Redaction
  policy_version: number
  /**
   * Token expiry; Gatehouse may cache the context until then.
   */
  expires_at: string
}
/**
 * Effective redaction section of the user's policy.
 */
export interface Redaction {
  mode_by_target?: {
    local?: 'off' | 'audit' | 'mask'
    external?: 'audit' | 'mask' | 'block'
    byo_api?: 'audit' | 'mask' | 'block'
  }
  block_if_confidential_external?: boolean
  categories?: {
    [k: string]: 'keep' | 'mask' | 'warn' | 'block'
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
/**
 * This interface was referenced by `GatewayContext`'s JSON-Schema
 * via the `definition` "resolve_request".
 */
export interface ResolveRequest {
  /**
   * gateway_token presented to Gatehouse.
   */
  token: string
  request_meta?: {
    model?: string
    route_group?: string
    client_ip?: string
    request_id?: string
  }
}
