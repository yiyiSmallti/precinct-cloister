/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * A message the engine hands to the host via channel.send. All fields are identical to $defs.OutboxMessage in Dovetail's daily-tools host interface. Hosts settle confirm/reject/later actions directly, without waking the engine unless the message asks to hear of it (settlement); channels without buttons degrade to numbered text.
 */
export interface OutboxMessage {
  /**
   * Idempotency key: a message id sent twice is delivered once.
   */
  id: string
  channel: ChannelRef
  text: string
  kind: 'acknowledgement' | 'reply' | 'notice'
  /**
   * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
   */
  ticketId?: string
  /**
   * RFC 3339 UTC timestamp, normalized to Date#toISOString form so values compare lexicographically.
   */
  at: string
  /**
   * Architecture 5.2 rate-limit class. Absent means derived from kind: acknowledgement -> acknowledgement, reply -> answer, notice -> attention.
   */
  purpose?: 'acknowledgement' | 'answer' | 'result' | 'attention'
  /**
   * Quick actions. confirm/reject/later are settled by bot host without waking the engine (PRD F8); deeplink opens Alcove.
   */
  actions?: {
    /**
     * Opaque identifier. Producers choose the format (ULID recommended); consumers must not parse it.
     */
    id: string
    kind: 'confirm' | 'reject' | 'later' | 'deeplink'
    label: string
    url?: string
  }[]
  /**
   * "report": once the person chose a confirm/reject/later action, the host tells the engine with action.settled { messageId, actionId, kind, at } (the engine is started for it if need be). Only the host can say so; the engine applies a proposed change of its settings or prompts on nothing else.
   */
  settlement?: 'report'
  /**
   * Host-routing metadata (ADR 0008: `plan` marks the start-gate card).
   */
  meta?: {}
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
