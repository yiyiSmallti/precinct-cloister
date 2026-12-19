import test from 'node:test'
import assert from 'node:assert/strict'
import { loadContracts } from '../../../contracts/index.ts'
import { toEngine, fromEngine } from '../../../services/bothost/src/daily.ts'
import projectReview from './issue-review.cjs'
const contracts = loadContracts()
function check(name, data) {
  const v = contracts.validate(name, data)
  assert.ok(v.ok, v.errors.join('; '))
}
const trigger = toEngine({ id: 'trg_project_1', source: 'project', human: true, actor: {source:'project', id:'user'},
  threads: [{ source:'project', id:'issue:42' }], text:'计算 17 + 25', at:new Date().toISOString(), deliverable:'answer',
  meta: { issue_id:'42', project_id:'p', generation:1, kind:'issue.assigned', title:'算术测试' } })
const plan = '先核对 17 和 25，再用减法反算。'
function harness() {
  const changes = [], messages = [], launches = []
  const make = () => projectReview({
    model:'test',
    gwRequest:async (_verb,_url,body) => {
      assert.equal(body.tools, undefined)
      return {choices:[{message:{content:plan}}]}
    },
    request:async (method, p) => {
      if (method === 'replica.push') {
        check('api#/$defs/bot_changes_push', {lease_token:'test',changes:p.changes.map(ch=>({...ch,origin_instance:'cloud'}))})
        for (const ch of p.changes) changes.push({...ch,seq:changes.length+1})
        return {ok:true}
      }
      if (method === 'channel.send') {
        check('outbox-message',{...p.message,channel:fromEngine(p.message.channel)})
        messages.push(p.message)
        return {status:'sent'}
      }
      assert.equal(method,'task.launch')
      check('api#/$defs/project_task_launch',p)
      launches.push(p)
      return {accepted:true}
    }
  })
  return {make,changes,messages,launches}
}
for (const kind of ['start','return','stop']) test('cloud '+kind+' after restart',async()=>{
  const {make,changes,messages,launches}=harness()
  const first=make()
  assert.equal(first('source.deliver',{trigger:{...trigger,human:false}}),undefined)
  await first('source.deliver',{trigger})
  assert.equal(messages.length,2)
  assert.ok(messages[1].text.includes(plan))
  assert.equal(launches.length,0)
  const id=messages[1].meta.plan
  assert.equal(messages[1].ticketId,id)
  const second=make()
  await second('replica.apply',{changes:[...changes],done:true})
  if(kind==='stop') await second('thread.stop',{expectedTriggerId:trigger.id,expectedTicketId:id})
  else assert.equal((await second('plan.update',{id,change:{kind}})).applied,true)
  assert.equal((await second('plan.update',{id,change:{kind:'start'}})).applied,false)
  assert.equal(launches.length,kind==='start'?1:0)
  if(kind==='start') {
    assert.ok(launches[0].prompt.includes(plan))
    const result=await second('task.update',{requireReplica:true,ticketId:id,taskId:launches[0].taskId,event:{kind:'report',state:'ready',id:'e1',deliverable:{kind:'answer',text:'42'}}})
    assert.equal(result.replicated,true)
    assert.equal(JSON.parse(changes.at(-1).row.value).assignments[0].report.deliverable.text,'42')
  }
  if(kind==='return') assert.equal(JSON.parse(changes.at(-1).row.value).evalId,'return-'+id)
})

test('advice is machine-only and a gateway outage yields a comment, never a task', async () => {
  const calls = []
  const dispatch = projectReview({
    model: 'fixture',
    gwRequest: async () => { throw Error('offline') },
    request: async (method, data) => calls.push({ method, data })
  })
  const created = { ...trigger, meta: { ...trigger.meta, kind: 'issue.created', event_id: 'e1' } }
  assert.equal(dispatch('source.deliver', { trigger: created }), undefined)
  const machine = { ...created, human: false }
  assert.equal(dispatch('source.deliver', { trigger: { ...machine, actor: { source: 'chat' } } }), undefined)
  await dispatch('source.deliver', { trigger: machine })
  assert.deepEqual(calls.map(c => c.method), ['issue.suggest'])
  assert.match(calls[0].data.text, /验收/)
})

// The device routes an Issue's notices to the member's bot that takes its repository, by the Issue and repository.
for (const repo of ['xjr/gxqt-web', undefined]) test('a plan not ready yet is told with the Issue and its repository ' + (repo ?? '(none)'), async () => {
  const messages = []
  const dispatch = projectReview({
    model: 'fixture',
    gwRequest: async () => { throw Error('gateway down') },
    request: async (method, p) => {
      assert.equal(method, 'channel.send')
      check('outbox-message', { ...p.message, channel: fromEngine(p.message.channel) })
      messages.push(p.message)
      return { status: 'sent' }
    }
  })
  const code = { ...trigger, deliverable: 'code', meta: { ...trigger.meta, ...(repo ? { repo } : {}) } }
  await assert.rejects(dispatch('source.deliver', { trigger: code }), /gateway down/)
  const retry = messages.find(m => m.id === 'retry_' + code.id)
  assert.ok(retry?.text.includes('方案暂未就绪'))
  assert.deepEqual(retry.meta, { issue_id: '42', ...(repo ? { repo } : {}) })
})
