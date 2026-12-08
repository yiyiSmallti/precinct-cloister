// Existing cloud execution scenarios exercise the same owner-bound decision implementation
// as the browser route. This helper is test-only and never registers an HTTP endpoint.
import { connect } from '../services/access/src/db.ts'
import { EventHub } from '../services/access/src/events.ts'
import { decideOffer } from '../services/project/src/assignments.ts'
import { Flow } from '../services/project/src/flow.ts'

export async function chooseCloud(databaseUrl: string, issueId: string, assignee: string) {
  const db = connect(databaseUrl)
  try {
    const offer = (
      await db.query(
        `SELECT o.id FROM project_assignment_offers o JOIN issues i
      ON i.id=o.issue_id AND i.generation=o.generation WHERE i.id=$1 AND i.assignee=$2`,
        [issueId, assignee]
      )
    ).rows[0]
    if (!offer) throw Error('cloud fixture has no current offer')
    await decideOffer(db, new Flow(new EventHub(db, databaseUrl)), offer.id, assignee, 'cloud', 'start')
    return (await db.query('SELECT trigger_id FROM issues WHERE id=$1', [issueId])).rows[0]
      .trigger_id as string
  } finally {
    await db.end()
  }
}

/** The browser decision 「在这台设备上开始」 for an external receiver (the same implementation as the board's POST). */
export async function chooseReceiver(databaseUrl: string, offerId: string, assignee: string, receiver: string) {
  const db = connect(databaseUrl)
  try {
    return await decideOffer(db, new Flow(new EventHub(db, databaseUrl)), offerId, assignee, receiver, 'start')
  } finally {
    await db.end()
  }
}
