// INV-M1..M4 SQL 迁移：全部服务的迁移共用一张 schema_migrations（按文件名记账），所以
//   M1 文件名跨服务唯一；M2 每个服务单独在空库上按自己 main 的顺序迁移都能成功（不依赖别的服务先起）；
//   M3 服务以任意顺序启动，最终 schema 相同；M4 重跑是空操作（不新增记录、schema 不变）。
// 运行：node --test services/access/test/invariants/migrations.invariant.test.ts
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import fc from 'fast-check'
import { MIGRATION_DIRS, freshDatabase, migrateAll, pgAvailable, type TestDb } from '../../../../invariants/harness/cloister.ts'

type Dir = keyof typeof MIGRATION_DIRS
// services/*/src/main.ts 与 orchestrator/cmd/orchestrator 的迁移调用
const SERVICES: Record<string, Dir[]> = {
  access: ['access'], sync: ['access', 'sync'], orchestrator: ['orchestrator'], bothost: ['access', 'bothost'],
  watchdog: ['access', 'watchdog'], project: ['access', 'sync', 'project']
}

async function fingerprint(t: TestDb) {
  const q = async (sql: string) => (await t.db.query(sql)).rows.map(r => Object.values(r).join(' ')).sort()
  return {
    columns: await q(`SELECT table_name, column_name, data_type, is_nullable, coalesce(column_default, '') FROM information_schema.columns WHERE table_schema = 'public'`),
    constraints: await q(`SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace`),
    indexes: await q(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`),
    functions: await q(`SELECT proname, md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace`),
    migrations: await q('SELECT name FROM schema_migrations')
  }
}

describe('迁移', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  const dbs: TestDb[] = []
  after(async () => { for (const d of dbs) await d.drop() })
  const fresh = async (tag: string) => { const d = await freshDatabase(tag); dbs.push(d); return d }

  test('INV-M1 迁移文件名跨服务唯一', () => {
    const seen = new Map<string, string>()
    for (const [svc, dir] of Object.entries(MIGRATION_DIRS)) for (const f of readdirSync(dir).filter(f => f.endsWith('.sql'))) {
      assert.ok(!seen.has(f), `${f} 同时在 ${seen.get(f)} 与 ${svc}`)
      seen.set(f, svc)
    }
  })

  test('INV-M2 每个服务单独在空库上迁移成功', async () => {
    for (const [svc, dirs] of Object.entries(SERVICES)) {
      const t = await fresh(`m2_${svc}`)
      await migrateAll(t.db, dirs)
    }
  })

  test('INV-M3/M4 服务启动顺序不影响最终 schema；重跑为空操作', async () => {
    const ref = await fresh('m3_ref')
    for (const dirs of Object.values(SERVICES)) await migrateAll(ref.db, dirs)
    const want = await fingerprint(ref)
    for (const dirs of Object.values(SERVICES)) await migrateAll(ref.db, dirs)
    assert.deepEqual(await fingerprint(ref), want, '重跑改变了 schema 或记账')
    await fc.assert(fc.asyncProperty(fc.shuffledSubarray(Object.keys(SERVICES), { minLength: 6, maxLength: 6 }), async order => {
      const t = await fresh('m3')
      for (const s of order) await migrateAll(t.db, SERVICES[s])
      assert.deepEqual(await fingerprint(t), want, `启动顺序 ${order.join(' → ')} 得到不同的 schema`)
      await t.drop()
    }), { numRuns: 8 })
  })
})
