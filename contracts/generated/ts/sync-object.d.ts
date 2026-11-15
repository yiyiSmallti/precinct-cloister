/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * Objects held in a user's sync namespace, discriminated by kind: content-addressed blob, workspace revision (file manifest), session JSONL segment, bot-workspace SQLite change. Architecture 4.5, SPEC 3.2.
 */
export type SyncObject = Blob | Revision | Segment | SqliteChange

/**
 * File content, addressed by sha256 and deduplicated within the namespace. Bytes travel separately (PUT/GET /v1/sync/blobs/{sha256}). Org workspace content is synced in plaintext because cloud sandboxes run on it (architecture 4.5); the device encrypts its own local copy with the workspace key (4.4). sha256 is of the stored bytes.
 */
export interface Blob {
  kind: 'blob'
  /**
   * Lowercase hex SHA-256 digest.
   */
  sha256: string
  size: number
  /**
   * Workspace key version used to encrypt; absent means plaintext.
   */
  key_version?: number
}
/**
 * Full file manifest of a workspace at one revision. A revision is committed with the current lease_token; parent must equal the latest revision.
 */
export interface Revision {
  kind: 'revision'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  workspace_id: string
  revision: number
  /**
   * 0 for the first revision.
   */
  parent: number
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  created_at: string
  author: Holder
  lease_generation?: number
  entries: ManifestEntry[]
}
export interface Holder {
  kind: 'device' | 'task' | 'cloud_bot'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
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
