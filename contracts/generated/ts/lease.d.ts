/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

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
  holder: {
    kind: 'device' | 'task' | 'cloud_bot'
    /**
     * device_id, task_id, or the cloud BotInstance id.
     */
    id: string
  }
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
   * Who forced a reclaim (the member's org_user_id): set on the generation a forced reclaim issued, and kept until the next acquire or transfer.
   */
  reclaimed_by?: string
}
