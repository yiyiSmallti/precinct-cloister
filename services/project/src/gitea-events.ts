import type pg from 'pg'
export interface GiteaEvent {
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
  type: 'opened' | 'sync' | 'ci' | 'approved' | 'rejected' | 'comment' | 'merged' | 'closed'
  ci?: 'pending' | 'success' | 'failure'
  url: string
  body?: string
}
export type GiteaCallback = (q: pg.PoolClient, event: GiteaEvent) => Promise<void>
