// Generates generated/ts/*.d.ts from the v1 schemas. Run after any schema change: npm run contracts:types
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileFromFile } from 'json-schema-to-typescript'
import { schemaFiles, V1_DIR } from '../index.ts'

const out = join(V1_DIR, '..', 'generated', 'ts')
mkdirSync(out, { recursive: true })
const banner = '/* Generated from contracts/v1 by scripts/gen-types.ts. Do not edit. */'
const names = Object.keys(schemaFiles()).sort()
for (const name of names) {
  const ts = await compileFromFile(join(V1_DIR, `${name}.schema.json`), {
    cwd: V1_DIR, bannerComment: banner, additionalProperties: false, unreachableDefinitions: true, format: true,
    style: { singleQuote: true, semi: false }
  })
  writeFileSync(join(out, `${name}.d.ts`), ts)
}
writeFileSync(join(out, 'index.d.ts'), `${banner}\n${names.map(n => `export * as ${n.replace(/-(.)/g, (_, c) => c.toUpperCase())} from './${n}.js'`).join('\n')}\n`)
console.log(`wrote ${names.length} files to ${out}`)
