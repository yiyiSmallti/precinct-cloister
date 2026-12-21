import type pg from 'pg'
interface GiteaEventFields {
  id: string
  project_id: string
  issue_id: string
  generation: number
  ticket_id: string
  repo: string
  branch: string
  pr: number
  sha: string
  actor: string
  ci?: 'pending' | 'success' | 'failure'
  url: string
  body?: string
}
export type GiteaEvent = GiteaEventFields &
  (
    | { type: 'opened' | 'sync' | 'ci' | 'approved' | 'rejected' | 'comment' | 'bot_review' | 'bot_review_clear' | 'merged' | 'closed' }
    | { type: 'review_ready'; reviewState: 'open' | 'approved' }
  )
export type GiteaCallback = (q: pg.PoolClient, event: GiteaEvent) => Promise<void>
