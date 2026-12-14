// This approval form belongs to the signed-in browser. No generic agent tool can submit a decision.
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { sha256 } from '@precinct/cloister-access/crypto'
import { Problem, requireProjectsEnabled, sessionToken, webMember } from './access.ts'
import type { Config } from './config.ts'
import type { Flow } from './flow.ts'
import { getOffer, decideOffer, OfferTaken } from './assignments.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const escape = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]!)
const pathFor = (id: string, receiver: string) => '/board/dispatch/' + id + '/' + receiver

function boardTaskLink(offer: { project_id: string; issue_id: string }) {
  const href = '/board/#/p/' + encodeURIComponent(offer.project_id) + '/i/' + encodeURIComponent(offer.issue_id)
  return `<p><a href="${escape(href)}">查看看板任务</a></p>`
}

function otherAgentMessage(offer: { selected_here: boolean; status: string }) {
  if (offer.selected_here) return
  switch (offer.status) {
    case 'accepted': return '任务已在其他 Agent 确认开始，正在等待领取。'
    case 'running': return '任务已被其他 Agent 领取，正在进行中。'
    case 'completed': return '任务已由其他 Agent 完成。'
    case 'failed': return '其他 Agent 已领取过这项任务，执行未成功。'
  }
}

function csrf(key: string, session: string, id: string, receiver: string, expires: string) {
  return createHmac('sha256',key).update(['cloister-dispatch-decision-v1',sha256(session),id,receiver,expires].join('\n')).digest('hex')
}

function page(reply: FastifyReply, heading: string, content: string, status = 200) {
  return reply.code(status).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/board/favicon.svg">
<title>${escape(heading)} · 连廊</title><link rel="stylesheet" href="/board/board.css"></head>
<body><main class="dispatch-page"><article><h1>${escape(heading)}</h1>${content}</article></main></body></html>`)
}

export function registerDispatchPage(app: FastifyInstance, db: Db, cfg: Config, flow: Flow) {
  const origin = cfg.webBoardUrl!
  app.register(async area => {
    area.addContentTypeParser('application/x-www-form-urlencoded', {parseAs:'string',bodyLimit:2048},
      (_req, raw, done) => done(null, new URLSearchParams(String(raw))))
    area.addHook('onRequest', async (_req, reply) => {
      reply.header('cache-control','private, no-store').header('referrer-policy','no-referrer')
        .header('x-frame-options','DENY').header('x-content-type-options','nosniff')
        .header('content-security-policy',"default-src 'none'; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
    })
    async function identity(req: FastifyRequest) {
      const {id,receiver} = req.params as {id:string; receiver:string}
      if (!UUID.test(id) || !(UUID.test(receiver) || (receiver === 'cloud' && cfg.cloudDispatchEnabled))) throw new Problem(404,'invalid assignment link')
      if (req.headers.authorization) throw new Problem(403,'open this link in the signed-in board browser')
      const session = sessionToken(req)
      const member = session && await webMember(db, session)
      if (member) await requireProjectsEnabled(db)
      return {id,receiver,session,member}
    }
    area.get('/board/dispatch/:id/:receiver', async (req, reply) => {
      const {id,receiver,session,member} = await identity(req)
      const path = pathFor(id,receiver)
      if (!member || !session) return reply.redirect('/v1/project/web/login?return='+encodeURIComponent(path),302)
      const offer = await getOffer(db,id,member.org_user_id,receiver)
      const details = `<dl><dt>项目</dt><dd>${escape(offer.project_name)}</dd><dt>任务</dt><dd>${escape(offer.title)}</dd>
<dt>说明</dt><dd class="dispatch-body">${escape(offer.body || '（未填写）')}</dd>
<dt>受理人</dt><dd>${escape(member.display_name || member.org_user_id)}</dd><dt>接收端</dt><dd>${receiver === 'cloud' ? '连廊云端' : escape(receiver)}</dd></dl>`
      const link = boardTaskLink(offer)
      if (!['pending','later'].includes(offer.status)) {
        const message = otherAgentMessage(offer) ?? '这笔派单已处理或已失效，请在看板查看最新状态。'
        return page(reply,'任务确认状态',details+`<p>${escape(message)}</p>`+link)
      }
      // Native HTML form POSTs need a same-origin Origin header for the CSRF check.
      reply.header('referrer-policy', 'same-origin')
      const expires = String(Math.min(Math.floor(member.expires_at.getTime()/1000),Math.floor(Date.now()/1000)+600))
      return page(reply,'收到这个任务，是否开始？',details+`<form method="post" action="${escape(path)}">
<input type="hidden" name="expires" value="${expires}"><input type="hidden" name="csrf" value="${csrf(cfg.serviceToken,session,id,receiver,expires)}">
<button class="btn primary" name="decision" value="start">开始处理</button>
<button class="btn" name="decision" value="later">暂不开始</button></form>`+link)
    })
    area.post('/board/dispatch/:id/:receiver', async (req,reply) => {
      if (req.headers.origin !== origin || !(req.body instanceof URLSearchParams))
        throw new Problem(403,'use the confirmation form on the board')
      const {id,receiver,session,member} = await identity(req)
      if (!member || !session) throw new Problem(401,'sign in to decide this assignment')
      const form = req.body as URLSearchParams
      const decision = form.get('decision'), expires = form.get('expires') ?? '', supplied = form.get('csrf') ?? ''
      const now = Math.floor(Date.now()/1000)
      if (!['decision','expires','csrf'].every(k=>form.getAll(k).length===1) ||
          (decision!=='start' && decision!=='later') || !/^\d{10}$/.test(expires) || Number(expires)<=now ||
          Number(expires)>now+600 || !/^[0-9a-f]{64}$/.test(supplied) ||
          !timingSafeEqual(Buffer.from(supplied),Buffer.from(csrf(cfg.serviceToken,session,id,receiver,expires))))
        throw new Problem(403,'confirmation expired; open the original task link again')
      await decideOffer(db,flow,id,member.org_user_id,receiver,decision)
      return page(reply,decision==='start'?'已确认开始':'已暂缓处理',
        decision==='start'?(receiver==='cloud'?'<p>任务已提交给你的云端 Agent。</p>':'<p>回到刚才的对话，接收端会在那里领取任务。</p>'):
          `<p>任务保持待确认。准备好后可重新打开<a href="${pathFor(id,receiver)}">这条确认链接</a>。</p>`)
    })
    area.setErrorHandler((err, _req, reply) => {
      if (err instanceof OfferTaken) {
        const message = otherAgentMessage(err.offer)
        if (message) return page(reply,'任务已在其他 Agent 开始',
          `<p>${escape(message)}</p>`+boardTaskLink(err.offer),409)
      }
      const status = (err as {statusCode?:number}).statusCode || 500
      const message = status===401?'请先登录连廊。':status===403?'请由受理人从原始链接重新打开确认页。':
        status===404 || status===409 || status===410?'这笔派单已失效、已被处理，或不属于当前成员。':'暂时无法读取任务，请稍后重试。'
      return page(reply,'无法确认这笔派单',`<p>${message}</p><p><a href="/board/">打开项目看板</a></p>`,status)
    })
  })
}
