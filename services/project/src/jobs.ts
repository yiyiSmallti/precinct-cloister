import pg from 'pg'
import { tx, type Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'
import { Flow, lockIssue } from './flow.ts'
import { deliver, nextFileRound } from './deliveries.ts'
import { projectChanges, reconcileFileCheckpoint } from './projection.ts'

const post = (url: string, token: string, body: object) =>
  fetch(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
    redirect: 'error'
  })

async function sendOne(db: Db, cfg: Config) {
  return tx(db, async (c) => {
    const job = (
      await c.query(`SELECT * FROM project_outbox o WHERE o.sent_at IS NULL AND o.due<=now()
      AND NOT EXISTS(SELECT 1 FROM project_outbox prev WHERE prev.issue_id=o.issue_id AND prev.seq<o.seq AND prev.sent_at IS NULL
        AND prev.payload->>'kind' IS DISTINCT FROM 'issue.created')
      ORDER BY o.seq LIMIT 1 FOR UPDATE SKIP LOCKED`)
    ).rows[0]
    if (!job) return false
    const b = job.payload
    if (['issue.assigned','issue.review','issue.comment'].includes(b.kind)) {
      // A generation is live when its assignee accepted the cloud offer, or when it was dispatched to the
      // assignee's device (dispatch_device) and has not been taken over by an external inbox receiver.
      const valid = await c.query(`SELECT FROM issues i
        JOIN project_members m ON m.project_id=i.project_id AND m.user_id=i.assignee
        WHERE i.id=$1 AND i.project_id=$2 AND i.generation=$3 AND i.assignee=$4 AND i.trigger_id IS NOT NULL
          AND i.state NOT IN ('closed','completed')
          AND (EXISTS (SELECT FROM project_assignment_offers o WHERE o.issue_id=i.id AND o.generation=i.generation
                 AND o.assignee=i.assignee AND o.mode='cloud' AND o.status IN ('accepted','running'))
            OR (NOT EXISTS (SELECT FROM project_assignment_offers o WHERE o.issue_id=i.id AND o.generation=i.generation
                  AND o.mode='external' AND o.status IN ('accepted','running','completed','failed'))
                AND EXISTS (SELECT FROM issue_events e WHERE e.issue_id=i.id AND e.generation=i.generation AND e.event='dispatch_device')))`,
        [b.issue_id,b.project_id,b.generation,b.org_user_id])
      if (!valid.rowCount) {
        await c.query("UPDATE project_outbox SET sent_at=now(),last_error='superseded' WHERE seq=$1",[job.seq])
        return true
      }
    }
    let failure: string | undefined
    try {
      if (b.kind === 'project.rebase') {
        const t = (
          await c.query(
            `SELECT t.state,t.run,i.generation,i.state AS issue_state,t.spec FROM tasks t JOIN issues i ON i.id=$2
          WHERE t.task_id=$1`,
            [b.task_id, b.issue_id]
          )
        ).rows[0]
        if (
          t &&
          t.generation === b.generation &&
          !['closed', 'completed'].includes(t.issue_state) &&
          t.run === b.expected_run
        ) {
          const r = await post(
            cfg.orchestratorUrl + '/internal/v1/tasks/' + encodeURIComponent(b.task_id) + '/project/rebase',
            cfg.serviceToken,
            {
              project_id: b.project_id,
              issue_id: b.issue_id,
              assignment_id: b.assignment_id,
              expected_run: b.expected_run
            }
          )
          if (!r.ok) failure = 'orchestrator rebase HTTP ' + r.status
          await r.body?.cancel()
        }
      } else if (b.kind === 'preview.open' || b.kind === 'preview.revoke') {
        if (b.kind === 'preview.open') {
          const live = (
            await c.query(
              `SELECT 1 FROM delivery_previews p JOIN issues i ON i.id=p.issue_id
               WHERE p.delivery_id=$1 AND p.target_id=$2 AND p.state='ready'
                 AND i.state NOT IN ('closed','completed')`,
              [b.delivery_id, b.target_id]
            )
          ).rowCount
          if (!live) {
            await c.query("UPDATE project_outbox SET sent_at=now(),last_error='superseded' WHERE seq=$1", [job.seq])
            return true
          }
        }
        if (cfg.preview?.controllerUrl) {
          const action = b.kind === 'preview.open' ? 'open' : 'revoke'
          const r = await post(
            cfg.preview.controllerUrl + '/internal/v1/previews/' + action,
            cfg.serviceToken,
            b
          )
          if (!r.ok) failure = 'preview ' + action + ' HTTP ' + r.status
          await r.body?.cancel()
        }
      } else {
        const r = await post(cfg.bothostUrl + '/internal/v1/bot/project' + (b.kind === 'issue.created' ? '/advice' : ''), cfg.serviceToken, b)
        if (!r.ok) failure = 'bothost ' + b.kind + ' HTTP ' + r.status
        await r.body?.cancel()
      }
    } catch (e) {
      failure = e instanceof Error ? e.name : 'connection failed'
    }
    if (failure) {
      await c.query(
        `UPDATE project_outbox SET attempts=attempts+1,last_error=$2,due=now()+make_interval(secs=>least(30,attempts+1))
        WHERE seq=$1`,
        [job.seq, failure]
      )
    } else await c.query('UPDATE project_outbox SET sent_at=now(),last_error=NULL WHERE seq=$1', [job.seq])
    return true
  })
}

async function checkpoint(db: Db, cfg: Config, flow: Flow) {
  const due = (
    await db.query(`SELECT k.issue_id,k.generation,k.round FROM project_checkpoints k JOIN issues i ON i.id=k.issue_id
    WHERE i.generation=k.generation AND i.state IN ('assigned','running','waiting','blocked') AND NOT k.retired AND k.due<=now()
    ORDER BY k.due LIMIT 20`)
  ).rows
  for (const key of due) {
    // Pin a task and run before I/O. A retry cannot capture a later run under an earlier ready report.
    const claim = await tx(db, async (c) => {
      const current = (
        await c.query(
          `SELECT * FROM issues WHERE id=$1 AND generation=$2 AND
        state IN ('assigned','running','waiting','blocked') FOR UPDATE SKIP LOCKED`,
          [key.issue_id, key.generation]
        )
      ).rows[0]
      if (!current) return
      await reconcileFileCheckpoint(c, current)
      const k = (
        await c.query(
          `UPDATE project_checkpoints SET due=now()+interval '3 seconds'
        WHERE issue_id=$1 AND generation=$2 AND round=$3 AND NOT retired AND due<=now() RETURNING *`,
          [key.issue_id, key.generation, key.round]
        )
      ).rows[0]
      if (!k) return
      const source = k.source_event_id?.match(/^(.+):([1-9][0-9]{0,9})$/)
      if (k.source_event_id && (!source || Number(source[2]) > 2147483647)) return
      const t = (
        await c.query(
          `SELECT t.task_id,t.run,i.project_id,i.ticket_id,ev.seq AS report_seq
        FROM tasks t JOIN issues i ON i.id=$1
        LEFT JOIN task_events ev ON ev.task_id=t.task_id AND ev.seq=$7::int AND ev.event->>'type'='report'
          AND ev.event->>'run'=t.run::text AND ev.event#>>'{report,state}'='ready'
          AND ev.event#>>'{report,deliverable,kind}'='file'
        WHERE i.generation=$2 AND t.org_user_id=i.assignee AND t.workspace_id=i.project_id AND t.spec->>'ticket_id'=i.ticket_id
          AND t.spec->'project' @> jsonb_build_object('issue_id',i.id,'project_id',i.project_id,'generation',i.generation,
            'kind','file','assignment_id',$3::text) AND t.state IN ('running','paused','finished') AND t.run>0
          AND ($4::text IS NULL OR (t.task_id=$4 AND t.run=$5))
          AND ($6::text IS NULL OR (t.task_id=$6 AND ev.seq IS NOT NULL)) LIMIT 2`,
          [
            k.issue_id,
            k.generation,
            k.assignment_id,
            k.task_id,
            k.run,
            source?.[1] ?? null,
            source?.[2] ?? null
          ]
        )
      ).rows
      if (t.length !== 1) return
      // Repair queued work persisted by older allocators. Keep an already materialized
      // proposal of this task attached to its round, including when the HTTP reply was lost.
      const floor = await nextFileRound(c, t[0].project_id, k.issue_id, k.generation)
      const updated = await c.query(
        `UPDATE project_checkpoints SET task_id=$4, run=$5, round=coalesce((
           SELECT max(p.round) FROM project_revision_proposals p
           WHERE p.project_id=$7 AND p.workspace_id=$7 AND p.issue_id=$1 AND p.generation=$2
             AND p.task_id=$4 AND p.run=$5 AND p.assignment_id=$8 AND p.state='proposed'
             AND p.round BETWEEN 1 AND greatest($3,$6) AND p.report_seq IS NOT DISTINCT FROM $9::int
             AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.issue_id=$1 AND d.round>=p.round)
         ),greatest($3,$6))
         WHERE issue_id=$1 AND generation=$2 AND round=$3 RETURNING round`,
        [
          k.issue_id,
          k.generation,
          k.round,
          t[0].task_id,
          t[0].run,
          floor,
          t[0].project_id,
          k.assignment_id,
          t[0].report_seq
        ]
      )
      return { ...k, ...t[0], round: updated.rows[0].round }
    })
    if (!claim) continue
    const k = claim
    const find = async () =>
      (
        await db.query(
          `SELECT proposal_id,parent FROM project_revision_proposals
      WHERE project_id=$1 AND workspace_id=$1 AND issue_id=$2 AND generation=$3 AND ticket_id=$4
        AND task_id=$5 AND assignment_id=$6 AND run=$7 AND round=$8 AND state='proposed'
        AND report_seq IS NOT DISTINCT FROM $9::int`,
          [
            k.project_id,
            k.issue_id,
            k.generation,
            k.ticket_id,
            k.task_id,
            k.assignment_id,
            k.run,
            k.round,
            k.report_seq ?? null
          ]
        )
      ).rows[0]
    // A replicated host report names the exact event persisted in the orchestrator. Only that
    // event's frozen bytes may acquire this review round. An older report can consume an
    // already persisted proposal, but must never cause a later live directory to be scanned.
    let proposal = k.source_event_id ? undefined : await find()
    if (k.report_seq) {
      const r = await post(
        cfg.orchestratorUrl + '/internal/v1/tasks/' + encodeURIComponent(k.task_id) + '/project/propose',
        cfg.serviceToken,
        {
          project_id: k.project_id,
          issue_id: k.issue_id,
          assignment_id: k.assignment_id,
          expected_run: k.run,
          round: k.round,
          report_seq: k.report_seq
        }
      )
      if (!r.ok) {
        await r.body?.cancel()
        await db.query(
          'UPDATE project_checkpoints SET last_error=$4 WHERE issue_id=$1 AND generation=$2 AND round=$3',
          [k.issue_id, k.generation, k.round, 'checkpoint HTTP ' + r.status]
        )
        continue
      }
      const receipt = await r.json()
      proposal = await find()
      if (!proposal || receipt.proposal_id !== proposal.proposal_id)
        throw new Error('checkpoint receipt mismatch')
    }
    if (!proposal) continue
    await tx(db, async (c) => {
      const i = await lockIssue(c, k.project_id, k.issue_id)
      if (
        i.ticket_id !== k.ticket_id ||
        i.generation !== k.generation ||
        !['assigned', 'running', 'waiting', 'blocked'].includes(i.state)
      )
        return
      // The task may have resumed during the checkpoint HTTP request. Hold the run
      // stable until the delivery transaction commits, or let the next poll retire it.
      if (
        !(
          await c.query(
            `SELECT 1 FROM tasks WHERE task_id=$1 AND run=$2 AND
        state IN ('running','paused','finished') FOR SHARE`,
            [k.task_id, k.run]
          )
        ).rowCount
      )
        return
      const taken = await c.query(
        'DELETE FROM project_checkpoints WHERE issue_id=$1 AND generation=$2 AND round=$3 AND NOT retired RETURNING report_key',
        [i.id, i.generation, k.round]
      )
      if (!taken.rowCount) return
      await deliver(c, flow, i, k.round, k.report_key, {
        kind: 'file',
        paths: k.paths,
        ...proposal,
        ...(k.source_event_id ? { source_event_id: k.source_event_id } : {}),
        task_id: k.task_id,
        assignment_id: k.assignment_id,
        run: k.run
      })
    })
  }
}
async function stalled(db: Db, flow: Flow) {
  if (
    !(await db.query("SELECT to_regclass('watchdog_ticket_actions') IS NOT NULL AS installed")).rows[0]
      .installed
  )
    return
  await tx(db, async (c) => {
    const rows = await c.query(`SELECT i.*,a.detail,a.mark FROM issues i JOIN watchdog_ticket_actions a
      ON a.org_user_id=i.assignee AND a.ticket_id=i.ticket_id
      WHERE i.state='running' AND a.state='done' AND a.updated_at>=i.updated_at LIMIT 25 FOR UPDATE OF i SKIP LOCKED`)
    for (const i of rows.rows)
      if (i.state === 'running')
        await flow.record(c, i, 'blocked', 'stalled', 'project', { detail: i.detail })
  })
}
function listenForJobs(databaseUrl: string, wakeOutbox: () => void, wakeProjection: () => void) {
  let client: pg.Client | undefined
  let retry: NodeJS.Timeout | undefined
  let stopped = false
  function listen() {
    if (stopped) return
    const next = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 })
    client = next
    const reconnect = () => {
      if (stopped || client !== next) return
      client = undefined
      void next.end().catch(() => {})
      retry = setTimeout(listen, 1000)
    }
    next.on('error', reconnect)
    next.on('end', reconnect)
    next.on('notification', (msg) => {
      if (client !== next) return
      if (msg.channel === 'cloister_project_outbox') wakeOutbox()
      if (msg.channel === 'cloister_project_changes') wakeProjection()
    })
    void next.connect()
      .then(() => { if (client === next) return next.query('LISTEN cloister_project_outbox; LISTEN cloister_project_changes') })
      .then(() => {
        if (client === next) { wakeOutbox(); wakeProjection() }
      })
      .catch(reconnect)
  }
  listen()
  return async () => {
    stopped = true
    clearTimeout(retry)
    const current = client
    client = undefined
    await current?.end().catch(() => {})
  }
}

export function startJobs(db: Db, cfg: Config, flow: Flow) {
  let closing = false
  const running = new Set<Promise<void>>()
  function loop(name: string, fn: () => Promise<void>, ms: number) {
    let busy = false
    let pending = false
    const run = () => {
      if (closing || busy) return
      busy = true
      const task = fn()
        .catch((err) => console.error('project ' + name + ':', err.message))
        .finally(() => {
          busy = false
          running.delete(task)
          if (pending) {
            pending = false
            run()
          }
        })
      running.add(task)
    }
    run()
    return {
      timer: setInterval(run, ms),
      wake() {
        if (busy) pending = true
        else run()
      }
    }
  }
  const outbox = loop(
    'outbox',
    async () => {
      for (let n = 0; n < 100 && !closing; n++) if (!(await sendOne(db, cfg))) break
    },
    200
  )
  const projectionInterval = 350
  let lastAlertCheck = -Infinity
  const projection = loop('projection', async () => {
    const now = performance.now()
    const checkAlerts = now - lastAlertCheck >= projectionInterval
    await projectChanges(db, flow, checkAlerts)
    if (checkAlerts) lastAlertCheck = now
  }, projectionInterval)
  const stopListener = listenForJobs(cfg.databaseUrl, outbox.wake, projection.wake)
  const jobs = [
    projection,
    outbox,
    loop('checkpoint', () => checkpoint(db, cfg, flow), 400),
    loop('watchdog', () => stalled(db, flow), 3000)
  ]
  return async () => {
    closing = true
    for (const job of jobs) clearInterval(job.timer)
    await stopListener()
    await Promise.allSettled(running)
  }
}
