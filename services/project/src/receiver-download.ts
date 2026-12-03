import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { requireProjectsEnabled, sessionToken, webMember } from './access.ts'

export function registerReceiverDownload(app: FastifyInstance, db: Db, archive: string) {
  app.register(async area => {
    area.addHook('onRequest',async(req,reply) => {
      reply.header('cache-control','private, no-store').header('referrer-policy','no-referrer')
        .header('x-frame-options','DENY').header('x-content-type-options','nosniff')
        .header('content-security-policy',"default-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'")
      const token=sessionToken(req)
      if (!token || !await webMember(db,token)) return reply.redirect('/v1/project/web/login?return=%2Fboard%2Fagents',302)
      await requireProjectsEnabled(db)
      if (!existsSync(archive)) return reply.code(503).type('text/plain; charset=utf-8').send('收件端安装包暂未发布。')
    })
    area.get('/board/agents',async(_req,reply) => {
      const bytes=await readFile(archive)
      const sha=createHash('sha256').update(bytes).digest('hex')
      return reply.type('text/html; charset=utf-8').send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>接入 Agent · 连廊</title><link rel="stylesheet" href="/board/board.css"></head>
<body><main class="dispatch-page"><article><a href="/board/">返回项目看板</a><h1>接入 Agent</h1>
<p>在运行 Agent 的电脑上安装收件端，使用自己的连廊账号登录，再选择要接收派单的对话。每个接收端独立绑定。</p>
<p><a class="btn primary" href="/board/agents/download/${sha}">下载收件端与使用说明</a></p>
<details><summary>查看 SHA-256</summary><code class="archive-hash">${sha}</code></details>
<h2>从对话接单</h2><p>保持接收端在线。派单到达后，在对话里打开确认链接，核对任务和接收端，再选择“开始处理”或“暂不开始”。离线期间的有效派单会在重新连接后补送。</p>
<p>解压后，Codex 的安装和绑定步骤见 <code>agent-inbox/README.md</code>；Claude Code、Pi 和其他宿主的接入要求见 <code>agent-channels/README.md</code>。</p>
</article></main></body></html>`)
    })
    area.get('/board/agents/download/:sha',async(req,reply)=>{
      const {sha}=req.params as {sha:string}
      if (!/^[0-9a-f]{64}$/.test(sha)) return reply.code(404).send()
      const bytes=await readFile(archive)
      if (createHash('sha256').update(bytes).digest('hex')!==sha) return reply.code(410).type('text/plain').send('收件端已更新，请返回接入页重新下载。')
      return reply.header('content-disposition','attachment; filename="cloister-agent-clients.tar.gz"').type('application/gzip').send(bytes)
    })
  })
}
