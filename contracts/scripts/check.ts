// Compiles every v1 schema in strict mode and validates the examples:
//   v1/examples/valid/<ref>.<name>.json   must pass
//   v1/examples/invalid/<ref>.<name>.json must fail
// <ref> is a schema short name, optionally "<schema>~<def>" for a $defs entry (api~join_request).
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { loadContracts, schemaFiles, V1_BASE, V1_DIR } from '../index.ts'

// SemVer 2.0.0, including prerelease and build metadata.
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const closedObjects = {
  additionalProperties: new Set([
    'api#/$defs/project_command_result',
    'api#/$defs/project_control_event',
    'api#/$defs/project_control_event/properties/params',
    'api#/$defs/project_control_event/properties/params/properties/thread',
    'api#/$defs/project_control_ack',
    'api#/$defs/project_task_launch',
    'api#/$defs/project_task_launch/properties/worktree',
    'api#/$defs/project_task_launch/properties/project',
    'api#/$defs/project_task_input',
    'api#/$defs/project_task_stop',
    'api#/$defs/project_task_update_ack',
    'api#/$defs/invite_request',
    'event#/properties/report',
    'event#/$defs/deliverable/oneOf/0',
    'event#/$defs/deliverable/oneOf/1',
    'event#/$defs/deliverable/oneOf/2',
    'policy#/$defs/rules/properties/daily_bot/properties/org_caps',
    'task-spec#/properties/project',
  ]),
  unevaluatedProperties: new Set(['api#/$defs/project_command']),
}

let failures = 0
function fail(message: string): void {
  failures++
  console.error(`FAIL ${message}`)
}

function checkClosedObjects(node: unknown, path: string): void {
  if (!node || typeof node !== 'object') return
  const schema = node as Record<string, unknown>
  for (const [keyword, exceptions] of Object.entries(closedObjects)) {
    if (schema[keyword] === false && !exceptions.delete(path)) {
      fail(`lint ${path}: ${keyword}: false rejects unknown fields in a new contract object`)
    }
  }
  for (const keyword of ['$defs', 'properties', 'patternProperties', 'dependentSchemas', 'allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    const children = schema[keyword]
    if (!children || typeof children !== 'object') continue
    for (const [key, child] of Object.entries(children)) {
      checkClosedObjects(child, `${path}/${keyword}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`)
    }
  }
  for (const keyword of ['additionalProperties', 'unevaluatedProperties', 'propertyNames', 'items', 'unevaluatedItems', 'contains', 'not', 'if', 'then', 'else', 'contentSchema']) {
    checkClosedObjects(schema[keyword], `${path}/${keyword}`)
  }
}

const files = Object.entries(schemaFiles())
for (const [name, file] of files) {
  const schema = JSON.parse(readFileSync(file, 'utf8'))
  const expectedID = `${V1_BASE}${name}.schema.json`
  if (schema.$id !== expectedID) fail(`lint ${name}: $id must be ${expectedID}`)
  const version = schema['x-version']
  const match = typeof version === 'string' && semver.exec(version)
  if (!match || match[0] !== version || match[4]?.split('.').some(part => /^0\d+$/.test(part))) {
    fail(`lint ${name}: x-version must be SemVer, got ${String(version)}`)
  }
  checkClosedObjects(schema, `${name}#`)
}
for (const [keyword, exceptions] of Object.entries(closedObjects)) {
  for (const path of exceptions) fail(`lint ${path}: remove the unused ${keyword} exception`)
}

// The engine owns its SQLite state; bothost receives changes and pending outbox messages through the host interface.
const repo = join(V1_DIR, '..', '..')
const bothost = join(repo, 'services', 'bothost', 'src')
const sqliteLiteral = /(?:['"`](?:node:sqlite|better-sqlite3|sqlite3|@libsql\/client)(?:['"`/])|orchestrator\.sqlite)/
for (const entry of readdirSync(bothost, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/\.[cm]?[jt]s$/.test(entry.name)) continue
  const file = join(entry.parentPath, entry.name)
  if (sqliteLiteral.test(readFileSync(file, 'utf8'))) fail(`boundary ${relative(repo, file)}: SQLite reference in bothost source`)
}

if (failures) process.exit(1)
const contracts = loadContracts()
for (const [name] of files) {
  // getSchema compiles; strict mode throws on unknown keywords or malformed schemas.
  const id = `${V1_BASE}${name}.schema.json`
  try {
    if (!contracts.ajv.getSchema(id)) fail(`compile ${name}: schema ${id} was not registered`)
  } catch (err) {
    fail(`compile ${name}: ${(err as Error).message}`)
  }
}
if (failures) process.exit(1)

const counts = { valid: 0, invalid: 0 }
for (const kind of ['valid', 'invalid'] as const) {
  const dir = join(V1_DIR, 'examples', kind)
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const refPart = file.split('.')[0]
    const [schema, def] = refPart.split('~')
    const ref = def ? `${schema}#/$defs/${def}` : schema
    const data = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    const result = contracts.validate(ref, data)
    counts[kind]++
    if (kind === 'valid' && !result.ok) { failures++; console.error(`FAIL ${kind}/${file}:\n  ${result.errors.join('\n  ')}`) }
    else if (kind === 'invalid' && result.ok) { failures++; console.error(`FAIL ${kind}/${file}: expected to be rejected`) }
    else console.log(`ok   ${kind}/${file}`)
  }
}
console.log(`\n${files.length} schemas, ${counts.valid} valid and ${counts.invalid} invalid examples, ${failures} failures`)
process.exit(failures ? 1 : 0)
