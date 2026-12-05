// 已修复的反例 CEX-W1（原 watchdog.invariant-cex.test.ts，修复后转正）：watchdog 把上一段运行的旧事件算到刚恢复的新运行头上，暂停了刚恢复的任务。
//
// 可达性（真实编排器代码，services/orchestrator/internal/orch/orch.go start()）：
//   markRunning() 先 PutTask（state=running，run 已 +1），之后才 m.emit("resumed"/"started")；项目任务的 markRunning 在
//   executor.Run 的 BeforeStart 里、容器起来之前就执行，窗口是整个容器启动时间。窗口内 tasks 行是新运行，
//   task_events 最新的却还是上一段运行的事件（例如很久以前的 paused）。
// 这里把数据库摆成这个窗口里的样子，跑真实的 Watchdog.tasks()（对编排器/bothost 用假 HTTP 服务记录调用）。
// 修复：Watchdog.tasks() 在最新事件是上一段运行的结束事件（paused/finished/failed/dropped）时不判——新运行的开始事件还没写；
// 带 run 的事件只看当前 run 的。依赖编排器一侧 CEX-O1 的修复（停下的运行之后不再有它的事件）。
// 运行（应通过）：node --test services/watchdog/test/invariants/watchdog.invariant-fixed.test.ts
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, describe, test } from 'node:test'
import { Watchdog } from '../../src/watchdog.ts'
import { SERVICE_TOKEN, freshDatabase, migrateAll, pgAvailable, type TestDb } from '../../../../invariants/harness/cloister.ts'

describe('CEX-W1 恢复窗口里的旧事件', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb
  const pauses: any[] = []
  let srv: ReturnType<typeof createServer>, base = ''
  before(async () => {
    t = await freshDatabase('wdcex')
    await migrateAll(t.db)
    srv = createServer((req, res) => {
      let b = ''; req.on('data', c => { b += c }); req.on('end', () => {
        if (req.url?.includes('/pause')) pauses.push({ url: req.url, body: JSON.parse(b || '{}') })
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ snapshot_id: 'snap_x' }))
      })
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(srv.address() as any).port}`
  })
  after(async () => { srv?.close(); await t?.drop() })

  test('刚恢复（run 2 已 running、resumed 事件还没写）时，不应以 run 1 的旧事件判 run 2 停滞并暂停它', async () => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    await t.db.query(`INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run, updated_at)
      VALUES ('task_1', 'u1', 'w1', '{}', 'running', 's_task_1', 2, now())`)
    const evs = [
      { type: 'started', ts: ago(120), summary: 'sandbox started' },
      { type: 'progress', ts: ago(100), summary: 'working' },
      { type: 'paused', ts: ago(60), summary: 'paused; workspace revision 3 and session saved', snapshot_id: 'snap_1' }
    ]
    for (const [i, e] of evs.entries()) await t.db.query('INSERT INTO task_events(task_id, seq, event) VALUES ($1, $2, $3)', ['task_1', i + 1, { ...e, task_id: 'task_1', seq: i + 1 }])
    const cfg: any = { databaseUrl: t.url, serviceToken: SERVICE_TOKEN, orchestratorUrl: base, bothostUrl: base, tickMs: 1e9, repeatN: 5, stallS: 900,
      ticketSilentS: 1800, ticketTurnsN: 8, presenceWindowS: 60, healthMs: 1e9, healthFails: 3, targets: {} }
    await new Watchdog(cfg, t.db, () => {}).tasks()
    const claimed = (await t.db.query('SELECT run, rule, detail, state FROM watchdog_actions')).rows
    // 期望：run 2 刚开始，不应有任何认定；实际：以“60 分钟没有进展”认定 run 2 停滞并调用 pause（expected_run 2）
    assert.deepEqual({ claimed, pauses }, { claimed: [], pauses: [] })
  })
})
