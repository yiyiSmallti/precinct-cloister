/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * State written back to sync storage when a task pauses or ends; resume restores it into a new container with the same session_id. Architecture 6.1, SPEC 3.2.
 */
export interface Snapshot {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  snapshot_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  task_id: string
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  /**
   * Workspace revision written back at pause.
   */
  revision: number
  session_id: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  created_at: string
  /**
   * <dsh_home>/sessions/*.jsonl, path relative to dsh home.
   */
  session_files: FileRef[]
  profile_lock: {
    profile: 'worker' | 'daily'
    dsh_version: string
    bundles: PackagePin[]
  }
  metadata: {
    tokens_used?: number
    cost?: number
    last_event_seq?: number
  }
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
export interface PackagePin {
  name: string
  version: string
}
