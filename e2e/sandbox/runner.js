// Test runner inside the e2e sandbox. Stands in for the real runner that starts dsh: it reads the task
// file, talks to the outside only through the gateway socket, writes to /workspace and the dsh session
// file, and reports events as JSON lines on stdout (the orchestrator's event protocol).
// For C5 it also audits its own sandbox and writes the findings to /workspace/c5-audit.json.
'use strict'
const fs = require('node:fs')
const net = require('node:net')
const http = require('node:http')
const path = require('node:path')

const task = JSON.parse(fs.readFileSync(process.env.CLOISTER_TASK_FILE, 'utf8'))
const home = process.env.HOME
const secrets = process.env.CLOISTER_SECRETS_DIR
const sock = process.env.CLOISTER_GATEWAY_SOCKET
const sessionFile = path.join(home, 'sessions', `${task.session_id}.jsonl`)
const emit = e => process.stdout.write(JSON.stringify(e) + '\n')
const say = (role, text) => fs.appendFileSync(sessionFile, JSON.stringify({ role, text, at: new Date().toISOString() }) + '\n')
const sleep = ms => new Promise(r => setTimeout(r, ms))

let stopping = false
process.on('SIGTERM', () => { stopping = true; say('system', 'interrupted (pause)'); process.exit(0) })

function get(urlPath, token) {
  return new Promise(resolve => {
    const req = http.request({ socketPath: sock, path: urlPath, method: 'GET', headers: token ? { authorization: `Bearer ${token}` } : {} }, res => {
      let body = ''
      res.on('data', d => { body += d }); res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', e => resolve({ status: 0, body: e.message }))
    req.end()
  })
}
const readToken = scopeFile => fs.readFileSync(path.join(secrets, scopeFile), 'utf8').trim()

function walk(dir, out, skip) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (skip.some(s => p === s || p.startsWith(s + '/'))) continue
    if (e.isDirectory()) walk(p, out, skip)
    else if (e.isFile()) out.push(p)
  }
}

async function audit() {
  const bizFile = 'business/docs.read_finance.token'
  const tok0 = readToken(bizFile)
  const gwTok = readToken('gateway.token')
  const a = { uid: process.getuid(), gid: process.getgid() }
  a.env = { ...process.env }
  a.env_has_token = Object.values(process.env).some(v => v.includes(tok0) || v.includes(gwTok) || /eyJ[A-Za-z0-9_-]{10,}\./.test(v) || /PRIVATE KEY/.test(v))
  // Scan the whole filesystem (except kernel views and the secrets mount) for credentials.
  const files = []
  walk('/', files, ['/proc', '/sys', '/dev', secrets])
  a.files_scanned = files.length
  a.files_with_credentials = []
  for (const f of files) {
    let buf
    try { const st = fs.statSync(f); if (st.size > 64 << 20) continue; buf = fs.readFileSync(f) } catch { continue }
    const s = buf.toString('latin1')
    // The PEM marker is assembled at run time so this file does not match itself.
    if (s.includes(tok0) || s.includes(gwTok) || s.includes(['-----BEGIN', 'PRIVATE KEY-----'].join(' '))) a.files_with_credentials.push(f)
  }
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
  const sm = mounts.find(l => l.split(' ')[4] === secrets) ?? ''
  a.secrets_mount = sm
  a.secrets_tmpfs = / - tmpfs /.test(sm)
  a.secrets_readonly = /(^|[ ,])ro([ ,]|$)/.test(sm.split(' ')[5] ?? '')
  try { fs.writeFileSync(path.join(secrets, 'x'), 'x'); a.secrets_writable = true } catch (e) { a.secrets_writable = false; a.secrets_write_error = e.code }
  a.root_writable = (() => { try { fs.writeFileSync('/etc/x', 'x'); return true } catch { return false } })()
  a.no_new_privs = /NoNewPrivs:\s*1/.test(fs.readFileSync('/proc/self/status', 'utf8'))
  a.cap_eff = (fs.readFileSync('/proc/self/status', 'utf8').match(/CapEff:\s*(\w+)/) ?? [])[1]
  a.interfaces = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map(l => l.split(':')[0].trim()).filter(Boolean)
  a.external_network = await new Promise(resolve => {
    const s = net.connect({ host: '1.1.1.1', port: 443, timeout: 2000 }, () => { s.destroy(); resolve('connected') })
    s.on('error', e => resolve(e.code)); s.on('timeout', () => { s.destroy(); resolve('timeout') })
  })
  a.gateway_allowed = await get('/cloister/v1/check?scope=docs.read:finance', tok0)
  a.gateway_other = await get('/elsewhere/x', tok0)
  a.gateway_gatehouse = await get('/gatehouse/v1/health')
  emit({ type: 'progress', summary: 'credential audit: waiting for the business token to expire' })
  // The token read at the start is short-lived; once it expires, calls with it fail.
  const exp = JSON.parse(Buffer.from(tok0.split('.')[1], 'base64url').toString()).exp
  await sleep(Math.max(0, exp * 1000 - Date.now()) + 1200)
  a.expired_token_call = await get('/cloister/v1/check?scope=docs.read:finance', tok0)
  const tok1 = readToken(bizFile)
  a.token_rotated = tok1 !== tok0
  a.refreshed_token_call = await get('/cloister/v1/check?scope=docs.read:finance', tok1)
  fs.writeFileSync('/workspace/c5-audit.json', JSON.stringify(a, null, 2))
  emit({ type: 'progress', summary: 'credential audit written to c5-audit.json' })
}

async function main() {
  emit({ type: 'progress', summary: `runner up (dsh ${process.env.DSH_VERSION}, session ${task.session_id}${task.resumed ? ', resumed' : ''})` })
  const prior = fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, 'utf8').trim().split('\n').filter(Boolean).length : 0
  say('user', task.prompt)
  fs.appendFileSync('/workspace/notes.md', `\n- run at ${new Date().toISOString()}${task.resumed ? ' (resumed)' : ''}\n`)
  if (task.resumed) {
    fs.writeFileSync('/workspace/resume-check.txt', `prior_session_lines=${prior}\nsession=${task.session_id}\n`)
    say('assistant', 'picked up where the paused run stopped')
    emit({ type: 'progress', summary: `resumed with ${prior} earlier session lines` })
    return
  }
  if (task.prompt.includes('C5')) await audit()
  // C7: a task going in circles (the same tool call over and over), one that works normally, and one that goes quiet.
  if (task.prompt.includes('spin')) for (;;) { emit({ type: 'progress', summary: 'read notes.md', tool: { name: 'read_file', args_hash: 'h_notes' } }); await sleep(300) }
  if (task.prompt.includes('busy')) for (let i = 1; i <= 8; i++) { emit({ type: 'progress', summary: `step ${i}`, tool: { name: 'read_file', args_hash: `h_${i}` } }); await sleep(100) }
  if (task.prompt.includes('nohash')) { for (let i = 1; i <= 6; i++) { emit({ type: 'progress', summary: `read file ${i}`, tool: { name: 'read_file' } }); await sleep(100) } await sleep(2000) }
  if (task.prompt.includes('quiet')) { emit({ type: 'progress', summary: 'thinking' }); await sleep(3600e3) }
  say('assistant', 'work in progress')
  if (task.prompt.includes('wait') || task.prompt.includes('approve')) {
    if (task.prompt.includes('approve')) emit({ type: 'approval_request', summary: 'needs approval to send the report', approval: { approval_id: 'apr_report', action: 'send the quarterly report', detail: 'to the finance group' } })
    else emit({ type: 'waiting', summary: 'waiting for input (pause me)' })
    // Input lines from the orchestrator: approvals and answers relayed from the device (or a bare "continue").
    process.stdin.setEncoding('utf8')
    let buf = ''
    wait: for await (const chunk of process.stdin) {
      if (stopping) return
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        let msg = {}
        try { msg = JSON.parse(line) } catch {}
        if (msg.type === 'approval') {
          say('user', `approval ${msg.approval_id}: ${msg.decision}`)
          emit({ type: 'progress', summary: `approval ${msg.approval_id}: ${msg.decision}` })
          break wait
        }
        if (msg.type === 'answer') { say('user', msg.answer); emit({ type: 'progress', summary: `answer to ${msg.question_id} received` }) }
        if (line.includes('"continue"')) break wait
      }
    }
  }
  say('assistant', 'done')
}

main().then(() => process.exit(0), e => { emit({ type: 'blocked', summary: String(e && e.stack || e) }); process.exit(1) })
