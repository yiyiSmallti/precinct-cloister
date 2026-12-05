// INV-C7 编排器对外输出符合 contracts/v1：跑 Go 的生命周期并发测试（真实 Manager/store），把库里的事件、快照和
// API 的 task_state 导出，再用 contracts 的 Ajv 校验。运行（需要 Go 与 Postgres）：
//   node --test services/orchestrator/test/invariants/conformance.invariant.test.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadContracts } from '@precinct/cloister-contracts'
import { REPO, pgAvailable } from '../../../../invariants/harness/cloister.ts'

const hasGo = (() => { try { execFileSync('go', ['version']); return true } catch { return false } })()

test('INV-C7 编排器事件/快照/task_state 符合契约', { skip: (!hasGo && '没有 Go') || (!(await pgAvailable()) && '没有 Postgres') }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-dump-'))
  execFileSync('go', ['test', '-run', 'TestInvariantLifecycleConcurrent', '-count=1', './internal/orch/'],
    { cwd: join(REPO, 'services/orchestrator'), env: { ...process.env, INV_DUMP_DIR: dir, GOFLAGS: '-mod=mod', GOTOOLCHAIN: 'auto' }, stdio: 'pipe', timeout: 600_000 })
  const c = loadContracts()
  const files = readdirSync(dir)
  assert.ok(files.length > 0)
  let n = 0
  for (const f of files) {
    const d = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    for (const [ref, v] of [...d.events.map((e: any) => ['event', e]), ...d.snapshots.map((s: any) => ['snapshot', s]), ['api#/$defs/task_state', d.task_state]] as [string, unknown][]) {
      const r = c.validate(ref, v); n++
      assert.ok(r.ok, `${f} ${ref}: ${r.errors.join('; ')}\n${JSON.stringify(v)}`)
    }
  }
  assert.ok(n > 10)
})
