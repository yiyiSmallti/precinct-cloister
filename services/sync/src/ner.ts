// Server-side NER for the session repository (ADR 0013 第 4 节第 3 步): before a segment is stored, the text in each
// event goes to Gatehouse's Detector plugin interface (gatehouse.plugin.v1.Detector/Detect, proto copied from
// precinct-gatehouse plugin/proto/gatehousev1/detector.proto), and each finding of a kind the organization's policy
// masks is replaced with Gatehouse's placeholder, keyed with the organization's session redaction key, so the same name
// is the same placeholder in every session and on every device.
import { createHmac } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'

export interface Finding { kind: string; start: number; end: number; confidence?: number }

const PROTO = join(dirname(fileURLToPath(import.meta.url)), '..', 'proto', 'gatehousev1', 'detector.proto')

/** A client of one Detector server. Calls fail (reject) when it is down or slow; the caller then stores the text as it came. */
export class Detector {
  private client: grpc.Client & { Detect: Function }
  private timeoutMs: number
  constructor(addr: string, timeoutMs: number) {
    const def = protoLoader.loadSync(PROTO, { keepCase: true, longs: Number, enums: String, defaults: true })
    const pkg = grpc.loadPackageDefinition(def) as any
    this.client = new pkg.gatehouse.plugin.v1.Detector(addr, grpc.credentials.createInsecure())
    this.timeoutMs = timeoutMs
  }
  detect(text: string, lang = ''): Promise<Finding[]> {
    return new Promise((resolve, reject) => {
      this.client.Detect({ text, lang, hints: {} }, { deadline: Date.now() + this.timeoutMs }, (err: Error | null, res: { findings?: Finding[] }) =>
        err ? reject(err) : resolve(res?.findings ?? []))
    })
  }
  close() { this.client.close() }
}

// Gatehouse internal/redact.Placeholder: {{KIND_hash8}}, the hash the first 8 characters of base32 (lower-case alphabet,
// no padding) of HMAC-SHA256(key, kind + "\0" + value). Detector kinds (PERSON, ADDRESS, ORG, …) are not normalised
// there, so the value goes in as found.
const B32 = 'abcdefghijklmnopqrstuvwxyz234567'
function base32(buf: Buffer): string {
  let bits = 0, value = 0, out = ''
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}
const KIND_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/
/** Gatehouse placeholderKind: upper-case ASCII words joined by single underscores; no ASCII letter or digit → PII. */
export function placeholderKind(kind: string): string {
  if (KIND_RE.test(kind)) return kind
  let out = '', brk = false
  for (let ch of kind) {
    if (ch >= 'a' && ch <= 'z') ch = ch.toUpperCase()
    if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
      if (brk && out) out += '_'
      brk = false; out += ch; continue
    }
    brk = true
  }
  if (!out) return 'PII'
  return out[0] >= '0' && out[0] <= '9' ? 'K' + out : out
}
export function placeholder(key: Buffer, kind: string, value: string): string {
  const mac = createHmac('sha256', key).update(kind + '\0' + value).digest()
  return `{{${placeholderKind(kind)}_${base32(mac).slice(0, 8)}}}`
}

/**
 * Replaces the findings to mask in one text. Offsets are Unicode code points, end exclusive; overlapping findings keep
 * the one that starts first (the longer when they start together). Returns the text and the kinds masked.
 */
export function maskText(text: string, findings: Finding[], masks: (kind: string) => boolean, key: Buffer): { text: string; hits: Record<string, number> } {
  const cps = Array.from(text)
  const hits: Record<string, number> = {}
  const sorted = findings
    .filter(f => Number.isInteger(f.start) && Number.isInteger(f.end) && f.start >= 0 && f.end > f.start && f.end <= cps.length && f.kind && masks(f.kind))
    .sort((a, b) => a.start - b.start || b.end - a.end)
  if (!sorted.length) return { text, hits }
  let out = '', at = 0
  for (const f of sorted) {
    if (f.start < at) continue
    out += cps.slice(at, f.start).join('') + placeholder(key, f.kind, cps.slice(f.start, f.end).join(''))
    at = f.end
    const k = placeholderKind(f.kind)
    hits[k] = (hits[k] ?? 0) + 1
  }
  return { text: out + cps.slice(at).join(''), hits }
}

// Fields of an event that are structure, not text someone wrote: not sent to the detector.
const STRUCTURAL = new Set(['seq', 'type', 'at', 'role', 'tool', 'kind', 'status', 'outcome', 'answeredIn', 'device', 'sha256', 'blob', 'isError', 'truncated', 'omitted', 'ref', 'agent'])

/** Every text leaf of an event (path and value), outside the structural fields. */
function textLeaves(node: unknown, path: (string | number)[], out: { path: (string | number)[]; value: string }[]) {
  if (typeof node === 'string') { if (/[\p{L}]/u.test(node)) out.push({ path, value: node }); return }
  if (Array.isArray(node)) { node.forEach((v, i) => textLeaves(v, [...path, i], out)); return }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) if (!(path.length === 0 && STRUCTURAL.has(k))) textLeaves(v, [...path, k], out)
  }
}

/**
 * Runs the detector over each event's text and masks in place. Rejects when any call fails, so a segment is either
 * wholly processed or stored as it came. Returns the masked kinds' counts and which events changed.
 */
export async function maskEvents(events: Record<string, unknown>[], detector: Detector, masks: (kind: string) => boolean, key: Buffer, concurrency = 8) {
  const jobs: { ev: number; path: (string | number)[]; value: string }[] = []
  events.forEach((e, i) => { const leaves: { path: (string | number)[]; value: string }[] = []; textLeaves(e, [], leaves); for (const l of leaves) jobs.push({ ev: i, ...l }) })
  const hits: Record<string, number> = {}
  const changed = new Set<number>()
  let next = 0
  const worker = async () => {
    while (next < jobs.length) {
      const j = jobs[next++]
      const findings = await detector.detect(j.value)
      const r = maskText(j.value, findings, masks, key)
      if (r.text === j.value) continue
      for (const [k, n] of Object.entries(r.hits)) hits[k] = (hits[k] ?? 0) + n
      let node: any = events[j.ev]
      for (const p of j.path.slice(0, -1)) node = node[p]
      node[j.path.at(-1)!] = r.text
      changed.add(j.ev)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker))
  return { hits, changed }
}
