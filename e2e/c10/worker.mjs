import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { reportTool } from '/report-tool.mjs'
import { networkInterfaces } from 'node:os'
const cwd = '/worker/checkout',
  env = {
    PATH: process.env.PATH,
    HOME: '/worker',
    CLOISTER_SECRETS_DIR: '/worker/secrets',
    CLOISTER_GATEWAY_SOCKET: '/bus/api.sock',
    GIT_TERMINAL_PROMPT: '0'
  }
const run = (bin, args, dir = cwd) =>
  execFileSync(bin, args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const git = (...args) => run('git', args)
createServer(async (req, res) => {
  try {
    let raw = ''
    for await (const part of req) raw += part
    const p = JSON.parse(raw)
    let result = {}
    if (req.url === '/init' || req.url === '/rotate') {
      env.CLOISTER_PROJECT_ID = p.project
      env.CLOISTER_REPO = p.repo
      const dir = env.CLOISTER_SECRETS_DIR + '/business'
      mkdirSync(dir, { recursive: true })
      for (const [scope, token] of Object.entries(p.tokens))
        writeFileSync(dir + '/' + scope.replace(/[^a-zA-Z0-9_.-]/g, '_') + '.token', token, { mode: 0o400 })
      if (req.url === '/init')
        run('git', ['clone', 'cloister://' + p.project + '/' + p.repo + '.git', cwd], '/worker')
      git('config', 'user.name', 'Issue worker')
      git('config', 'user.email', 'worker@c10.invalid')
      result = {
        env,
        files: readdirSync(dir),
        credentialData: readdirSync(dir).map((f) => readFileSync(dir + '/' + f, 'utf8')),
        config: git('config', '--local', '--list'),
        interfaces: Object.keys(networkInterfaces())
      }
    } else if (req.url === '/commit') {
      git('checkout', '-B', p.branch, ...(p.base ? [p.base] : []))
      writeFileSync(cwd + '/product.json', p.contents)
      git('add', 'product.json')
      git('commit', '-m', 'Update product manifest')
      result = { sha: git('rev-parse', 'HEAD') }
    } else if (req.url === '/switch') git('checkout', p.branch)
    else if (req.url === '/report') {
      Object.assign(process.env, env)
      const tool = reportTool({ session_id: 'c10', project: p.context })
      result = await tool.execute(
        { state: 'ready', summary: 'Ready for review', deliverable: p.delivery },
        { agent: { session: { id: 'c10' } }, signal: AbortSignal.timeout(10000) }
      )
    } else if (req.url === '/branch') result = { branch: run('cloister-cli', ['branch']) }
    else if (req.url === '/repush') git('push', '--force', 'origin', p.sha + ':refs/heads/' + p.branch)
    else if (req.url === '/push') git('push', 'origin', 'HEAD:refs/heads/' + p.branch)
    else if (req.url === '/deny') {
      try {
        git('push', '--force', 'origin', 'HEAD:refs/heads/' + p.ref)
      } catch (e) {
        result = { error: e.stderr.toString() }
      }
    } else if (req.url === '/pr') result = JSON.parse(run('cloister-cli', ['pr', 'open']))
    else throw Error('unknown worker command')
    res.end(JSON.stringify(result))
  } catch (e) {
    res.writeHead(500).end(e.stderr?.toString() ?? e.message)
  }
}).listen('/bus/worker.sock')
