// Loads the v1 schemas into one Ajv instance. Used by scripts/check.ts and by the fake endpoint.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormatsModule from 'ajv-formats'

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020

export const V1_DIR = join(dirname(fileURLToPath(import.meta.url)), 'v1')
/** Version of the HTTP API in v1/api.md, reported by each service's GET /v1/health. */
export const API_VERSION = '1.10.0'
export const V1_BASE = 'https://github.com/yiyiSmallti/precinct-cloister/contracts/v1/'

/** Schema files of contracts v1, by short name (file name without .schema.json). */
export function schemaFiles(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const file of readdirSync(V1_DIR)) {
    if (file.endsWith('.schema.json')) out[file.slice(0, -'.schema.json'.length)] = join(V1_DIR, file)
  }
  return out
}

export interface ValidationResult { ok: boolean; errors: string[] }

export interface Contracts {
  /** ref: "trigger", "api#/$defs/join_request", "sync-object#/$defs/revision". */
  validate(ref: string, data: unknown): ValidationResult
  ajv: Ajv2020
}

export function loadContracts(): Contracts {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true })
  addFormats(ajv)
  ajv.addKeyword({ keyword: 'x-version', schemaType: 'string' })
  for (const path of Object.values(schemaFiles())) ajv.addSchema(JSON.parse(readFileSync(path, 'utf8')))
  const cache = new Map<string, ReturnType<Ajv2020['compile']>>()
  return {
    ajv,
    validate(ref, data) {
      const [name, pointer] = ref.split('#')
      const id = `${V1_BASE}${name}.schema.json${pointer ? `#${pointer}` : ''}`
      let fn = cache.get(id)
      if (!fn) {
        const got = ajv.getSchema(id)
        if (!got) throw new Error(`unknown contract ${ref}`)
        fn = got
        cache.set(id, fn)
      }
      const ok = fn(data) as boolean
      return { ok, errors: ok ? [] : (fn.errors ?? []).map(e => `${e.instancePath || '/'} ${e.message}${e.params ? ' ' + JSON.stringify(e.params) : ''}`) }
    }
  }
}
