/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * One immutable inbound event produced by a Source. Field-for-field identical to $defs.Trigger in Dovetail's daily-tools host interface (bundles/daily-tools/protocol/host-interface.schema.json, from dsh-superagent core/model.ts), because bot host delivers it unchanged via source.deliver. text and meta are untrusted external data. When bot host settles an OutboxMessage action for a message with ticketId, it follows up with a Trigger on the same source and thread: human true, text = the button label, meta.action = { messageId, actionId, kind }.
 */
export interface Trigger {
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  id: string
  /**
   * Source instance name. Cloister sources: client, wecom, delivery, task-events, schedule, watchdog, project (per user) and wecom-group (org bot).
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
   * A ticket accepted from this trigger follows its primary thread until the host closes the review.
   */
  review?: true
  /**
   * The kind of deliverable its Ticket must include in a ready report.
   */
  deliverable?: 'file' | 'code' | 'answer'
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
