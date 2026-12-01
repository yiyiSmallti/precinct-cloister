// An Anthropic Messages endpoint for the packaged Dovetail runtime. The Router accepts the two fixture Issues.
// The answer Worker performs its actual orchestrator_report tool call inside dsh.
import { createServer } from 'node:http'

type Tool = { name: string; input: object }
type Block = { type: string; text?: string; name?: string; content?: unknown }
type RequestBody = { model?: string; tools?: { name: string }[]; messages?: { content?: Block[] | string }[] }

function candidate(blocks: Block[], titles: string[]) {
  for (const block of blocks.toReversed()) {
    if (block.type !== 'text' || !block.text?.includes('"kind":"candidate"')) continue
    try {
      const card = JSON.parse(block.text)
      const title = titles.find(title => String(card.text).includes(title))
      if (typeof card.trigger_id === 'string' && title) return { triggerId: card.trigger_id, title }
    } catch { /* Other messages are not fixture candidates. */ }
  }
}

export async function projectModel(titles: { answer: string; file: string }, report: { summary: string; deliverable: object }) {
  const calls: Tool[] = []
  const requests: { tools: string[]; candidate?: string; results: unknown[] }[] = []
  const server = createServer(async (req, res) => {
    if (!req.url?.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end('{"data":[]}')
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body: RequestBody
    try { body = JSON.parse(Buffer.concat(chunks).toString()) }
    catch { res.writeHead(400); return res.end() }
    const tools = (body.tools ?? []).map(tool => tool.name)
    const blocks = (body.messages ?? []).flatMap(message => Array.isArray(message.content) ? message.content : [])
    const hit = candidate(blocks, [titles.answer, titles.file])
    requests.push({ tools, candidate: hit?.triggerId, results: blocks.filter(block => block.type === 'tool_result').map(block => block.content) })

    let tool: Tool | undefined
    if (tools.includes('orchestrator_report') && !calls.some(call => call.name === 'orchestrator_report')) {
      tool = { name: 'orchestrator_report', input: { state: 'ready', ...report } }
    } else if (hit && tools.includes('orchestrator_route') && !calls.some(call => call.name === 'orchestrator_route' &&
        'decisions' in call.input && (call.input.decisions as { trigger_id: string }[]).some(item => item.trigger_id === hit.triggerId))) {
      tool = { name: 'orchestrator_route', input: { decisions: [{
        kind: 'accept', trigger_id: hit.triggerId, title: hit.title,
        worktree_name: hit.title === titles.answer ? 'reviewed-answer' : 'project-file',
        acknowledgement: '我会处理这项任务并提交交付。'
      }] } }
    }
    if (tool) calls.push(tool)
    const id = 'fixture_' + requests.length
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    event('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    if (tool) {
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_' + id, name: tool.name, input: {} } })
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } })
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '收到。' } })
    }
    event('content_block_stop', { index: 0 })
    event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } })
    event('message_stop', {})
    res.end()
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    calls, requests,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()) })
  }
}
