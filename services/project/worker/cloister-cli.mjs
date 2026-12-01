#!/usr/bin/env node
import { createServer, request } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

const {
  CLOISTER_PROJECT_ID: project,
  CLOISTER_REPO: repo,
  CLOISTER_GATEWAY_SOCKET: socketPath,
  CLOISTER_SECRETS_DIR: secrets
} = process.env
const segment = /^[a-zA-Z0-9][\w.-]{0,99}$/
if (
  !segment.test(project ?? '') ||
  repo?.split('/').length !== 2 ||
  !repo.split('/').every((part) => segment.test(part)) ||
  !socketPath ||
  !secrets
)
  throw Error('missing code assignment context')
const args = process.argv.slice(2)
const token = (op) =>
  readFileSync(
    join(
      secrets,
      'business',
      ('repo.' + op + ':' + project + '/' + repo).replace(/[^a-zA-Z0-9_.-]/g, '_') + '.token'
    ),
    'utf8'
  ).trim()
const branchQuery = args.length === 1 && args[0] === 'branch'
if (branchQuery || (args[0] === 'pr' && args[1] === 'open' && args.length === 2)) {
  const req = request(
    {
      socketPath,
      path: '/cloister/v1/projects/' + project + '/repos/' + repo + (branchQuery ? '/branch' : '/pulls'),
      method: branchQuery ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token(branchQuery ? 'push' : 'pr') }
    },
    (res) => {
      let out = ''
      res.on('data', (b) => (out += b))
      res.on('end', () => {
        if (res.statusCode !== 200) {
          console.error('Cloister request failed (' + res.statusCode + ')')
          process.exitCode = 1
          return
        }
        const result = JSON.parse(out)
        console.log(branchQuery ? result.branch : JSON.stringify(result))
      })
    }
  )
  req.on('error', () => {
    console.error('Cloister gateway unavailable')
    process.exitCode = 1
  })
  req.end()
} else {
  if (args.length !== 2 || args[1] !== 'cloister://' + project + '/' + repo + '.git')
    throw Error('expected assigned cloister remote or cloister-cli pr open')
  const server = createServer((req, res) => {
    if (!/^\/(info\/refs\?service=git-(upload|receive)-pack|git-(upload|receive)-pack)$/.test(req.url)) {
      res.writeHead(404).end()
      return
    }
    const forward = request(
      {
        socketPath,
        path: '/cloister/cloister/git/' + project + '/' + repo + '.git' + req.url,
        method: req.method,
        headers: {
          authorization: 'Bearer ' + token('push'),
          ...(req.headers['content-encoding'] ? { 'content-encoding': req.headers['content-encoding'] } : {}),
          ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {})
        }
      },
      (up) => {
        res.writeHead(up.statusCode, { 'content-type': up.headers['content-type'] ?? 'text/plain' })
        up.pipe(res)
      }
    )
    forward.on('error', () => res.writeHead(502).end())
    req.pipe(forward)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const child = spawn(
      'git',
      ['-c', 'http.proxy=', 'remote-http', args[0], 'http://127.0.0.1:' + server.address().port + '/'],
      { stdio: 'inherit' }
    )
    const [code] = await once(child, 'exit')
    process.exitCode = code ?? 1
  } finally {
    server.close()
  }
}
