// Independent commit-status CI. Parse the manifest from the exact pushed Git object.
import { createServer } from 'node:http'
let credential
createServer(async (req, res) => {
  try {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const p = JSON.parse(raw)
    if (req.url === '/configure' && !credential) {
      credential = p.token
      res.end()
      return
    }
    if (
      req.url !== '/push' ||
      p.repository?.full_name !== 'reviewer/product' ||
      /^0+$/.test(p.after) ||
      !/^refs\/heads\/issue-/.test(p.ref)
    ) {
      res.end()
      return
    }
    const base = 'http://gitea:3000/api/v1/repos/reviewer/product'
    const headers = { authorization: 'token ' + credential, 'content-type': 'application/json' }
    // This check is a function of the commit. Returning to the same commit
    // must project its existing status ID onto the new delivery round.
    const list = await fetch(base + '/commits/' + p.after + '/statuses', { headers })
    if (!list.ok) throw Error('read existing commit checks: ' + list.status)
    if ((await list.json()).some((s) => s.context === 'manifest-json')) {
      res.end()
      return
    }
    const file = await fetch(base + '/raw/product.json?ref=' + p.after, { headers })
    if (!file.ok) throw Error('read manifest at commit: ' + file.status)
    let state = 'success'
    try {
      JSON.parse(await file.text())
    } catch {
      state = 'failure'
    }
    const status = await fetch(base + '/statuses/' + p.after, {
      method: 'POST',
      headers,
      body: JSON.stringify({ state, context: 'manifest-json', description: 'Parse product.json' })
    })
    if (!status.ok) throw Error('publish commit status: ' + status.status)
    res.end()
  } catch (e) {
    console.error(e.message)
    res.writeHead(500).end()
  }
}).listen(8090)
