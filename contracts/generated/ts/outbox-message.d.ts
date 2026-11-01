/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */

/**
 * A message the engine hands to the host via channel.send. id, channel, text, kind, ticketId, at are field-for-field identical to $defs.OutboxMessage in Dovetail's daily-tools host interface. purpose and actions are Cloister host extensions (optional; hosts and engines that do not know them ignore them).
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
   * Architecture 5.2 rate-limit class. Absent means derived from kind.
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
