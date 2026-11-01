/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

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
