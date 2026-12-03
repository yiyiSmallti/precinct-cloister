#!/usr/bin/env node
// Copied into the private fixture and invoked by the real StdioAdapter. Captures only
// identity, receipt state, a payload digest and boolean content checks, never text/proof.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

try {
  const wire = readFileSync(0, 'utf8')
  const request = JSON.parse(wire)
  const contractFields = ['protocol', 'key', 'member', 'receiver', 'conversation', 'id', 'generation', 'phase']
  if (request.protocol !== 'cloister.inbox.v1' ||
      !['inspect', 'deliver'].includes(request.method) ||
      !['offer', 'start'].includes(request.phase) ||
      contractFields.some(key => request[key] === undefined)) throw Error()
  const proof = readFileSync(join(import.meta.dirname, 'receiver.proof'), 'utf8')
  if (wire.includes(proof)) throw Error()

  const recordFile = join(import.meta.dirname, 'stdio-receipts.json')
  const records = JSON.parse(readFileSync(recordFile, 'utf8'))
  const identity = Object.fromEntries(contractFields.map(key => [key, request[key]]))
  if (request.method === 'deliver') {
    if (records[request.key] || typeof request.text !== 'string') throw Error()
    const bodyDigest = request.phase === 'start' && typeof request.task?.body === 'string'
      ? createHash('sha256').update(request.task.body).digest('hex')
      : undefined
    records[request.key] = {
      ...identity, project_id: request.project_id, issue_id: request.issue_id, decision_url: request.decision_url,
      bodyDigest, safeNotice: request.phase === 'offer' && request.task === undefined &&
        request.text.includes(request.decision_url) && !wire.includes('isolated-body-'),
      receipt: { status: 'pending' }
    }
    writeFileSync(recordFile, JSON.stringify(records), { mode: 0o600 })
  } else if (request.task !== undefined || request.text !== undefined) {
    throw Error()
  }
  const receipt = records[request.key]?.receipt ?? { status: 'missing', idle: true }
  process.stdout.write(JSON.stringify({ ...identity, ...receipt }) + '\n')
} catch {
  process.exitCode = 1
}
