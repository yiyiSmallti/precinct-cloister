// Compiles every v1 schema in strict mode and validates the examples:
//   v1/examples/valid/<ref>.<name>.json   must pass
//   v1/examples/invalid/<ref>.<name>.json must fail
// <ref> is a schema short name, optionally "<schema>~<def>" for a $defs entry (api~join_request).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadContracts, schemaFiles, V1_DIR } from '../index.ts'

const contracts = loadContracts()
let failures = 0
for (const name of Object.keys(schemaFiles())) {
  // getSchema compiles; strict mode throws on unknown keywords or malformed schemas.
  try { contracts.ajv.getSchema(`https://github.com/yiyiSmallti/precinct-cloister/contracts/v1/${name}.schema.json`) }
  catch (err) { failures++; console.error(`FAIL compile ${name}: ${(err as Error).message}`) }
}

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
console.log(`\n${Object.keys(schemaFiles()).length} schemas, ${counts.valid} valid and ${counts.invalid} invalid examples, ${failures} failures`)
process.exit(failures ? 1 : 0)
