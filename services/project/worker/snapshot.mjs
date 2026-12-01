import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const roots = ['sessions', 'attachments']

function atomic(file, text) {
  const temporary = file + '.new'
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, file)
}

function files(home, parent) {
  const dir = join(home, parent)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = parent + '/' + entry.name
    if (entry.isDirectory()) return files(home, path)
    if (!entry.isFile() || /(?:\.lock|\.tmp)$/.test(entry.name)) return []
    return [{ path, data: readFileSync(join(home, path)).toString('base64') }]
  })
}

/** The orchestrator transports only flat HOME/sessions/*.jsonl; DSH uses nested native artifacts. */
export function snapshot(home, dshHome, sessionId) {
  const archiveDir = join(home, 'sessions')
  mkdirSync(archiveDir, { recursive: true })
  const archive = join(archiveDir, `project-${sessionId}.jsonl`)
  const inbox = join(archiveDir, `project-${sessionId}-inbox.jsonl`)
  return {
    restore() {
      const [header, ...lines] = readFileSync(archive, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      if (header.version !== 1 || header.sessionId !== sessionId) {
        throw new Error('Invalid project Worker session snapshot')
      }
      for (const { path, data } of lines) {
        const parts = typeof path === 'string' ? path.split('/') : []
        if (!roots.includes(parts[0]) || parts.length < 2 || parts.some(part =>
          !part || part === '.' || part === '..' || /[\\\0]/.test(part)) || typeof data !== 'string') {
          throw new Error('Invalid artifact in project Worker session snapshot')
        }
        const target = join(dshHome, ...parts)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, Buffer.from(data, 'base64'), { mode: 0o600, flag: 'wx' })
      }
      return { state: JSON.parse(readFileSync(inbox, 'utf8')), resumeSession: lines.some(line => line.path.startsWith('sessions/')) }
    },
    saveSession() {
      const entries = roots.flatMap(root => files(dshHome, root))
      return atomic(archive, [JSON.stringify({ version: 1, sessionId }), ...entries.map(entry => JSON.stringify(entry))].join('\n') + '\n')
    },
    saveInbox(state) { atomic(inbox, JSON.stringify(state) + '\n') },
  }
}
