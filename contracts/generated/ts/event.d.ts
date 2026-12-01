/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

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
    | 'report'
  summary: string
  run?: number
  /**
   * A project Worker report. Ready leaves its Worker available for review and rework.
   */
  report?: {
    state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
    summary: string
    question?: string | null
    deliverable?: Deliverable
  }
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
 * This interface was referenced by `undefined`'s JSON-Schema
 * via the `definition` "deliverable".
 */
export type Deliverable =
  | {
      kind: 'file'
      paths: string[]
      note?: string
    }
  | {
      kind: 'code'
      repo: string
      branch: string
      pr: number
    }
  | {
      kind: 'answer'
      text: string
      sources?: string[]
    }
