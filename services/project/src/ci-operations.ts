import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Problem } from './access.ts'

type Endpoint = { url: string; token_file: string; retry?: boolean }
export type CiSource = { id: string; repo: string; ci?: Endpoint; cd: Endpoint[] }

function endpoint(value: Endpoint): Endpoint {
  const url = new URL(value.url)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || !isAbsolute(value.token_file) ||
      (value.retry !== undefined && typeof value.retry !== 'boolean'))
    throw Error('Invalid CI agent URL, token file or retry flag')
  return { url: url.href.replace(/\/$/, ''), token_file: value.token_file, retry: value.retry === true }
}

export function ciSources(file = process.env.CLOISTER_CI_SOURCES_FILE) {
  const sources = new Map<string, CiSource>()
  if (!file) return sources
  if (!isAbsolute(file)) throw Error('CLOISTER_CI_SOURCES_FILE must be an absolute path')
  const rows = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(rows)) throw Error('Expected an array of CI source bindings')
  for (const row of rows) {
    const { id, repo, ci, cd = [] } = row
    if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id) || sources.has(id) ||
        typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        !Array.isArray(cd) || cd.length > 20 || (!ci && !cd.length))
      throw Error('Invalid or duplicate CI source binding')
    sources.set(id, { id, repo, ci: ci && endpoint(ci), cd: cd.map(endpoint) })
  }
  return sources
}

// Do not follow redirects or pass a board session, Gitea PAT or upstream diagnostics to the agent.
export async function agentRequest(source: CiSource, agent: Endpoint, path: string, body?: object) {
  try {
    const secret = readFileSync(agent.token_file, 'utf8').trim()
    if (!/^[a-zA-Z0-9._~+\/=\-]{32,512}$/.test(secret)) throw Error('Invalid CI agent credential')
    const response = await fetch(agent.url + '/v1/repos/' + source.id + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + secret, accept: 'application/json', 'content-type': 'application/json' },
      body: body && JSON.stringify(body)
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      if ([404, 409, 429].includes(response.status)) throw new Problem(response.status, '构建记录不可用或正在处理')
      throw Error('CI agent rejected request')
    }
    let size = 0
    const chunks: Uint8Array[] = []
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 1024 * 1024) throw Error('Oversized CI response')
      chunks.push(chunk)
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (data?.repo !== source.repo || String(data.id) !== source.id)
      throw new Problem(409, '构建服务与仓库绑定不符')
    return data
  } catch (error) {
    if (error instanceof Problem) throw error
    throw new Problem(502, '无法读取构建服务，请检查服务状态')
  }
}

function items(rows: unknown, keys: string[]) {
  if (!Array.isArray(rows)) throw new Problem(502, '构建服务响应格式错误')
  return rows.slice(0, 100).map(row => {
    const fields: Record<string, string | number | null> = {}
    for (const key of keys) {
      const value = row?.[key]
      fields[key] = typeof value === 'string' ? value.slice(0, 512) : Number.isSafeInteger(value) ? value : null
    }
    return fields
  })
}

export async function operations(source: CiSource, owner: boolean) {
  const unavailable = new Set<string>()
  const agents = source.ci ? [source.ci, ...source.cd] : source.cd
  const results = await Promise.allSettled(agents.map(async agent => {
    const status = await agentRequest(source, agent, '/status')
    return {
      runners: items(status.runners, ['name', 'status', 'updated_at']),
      queue: items(status.queue, ['sha', 'ref', 'status']),
      artifacts: items(status.artifacts, ['sha', 'name', 'size', 'sha256']),
      deployments: items(status.deployments, ['environment', 'version', 'status', 'updated_at']),
      can_retry: owner && agent === source.ci && agent.retry === true && status.can_retry === true,
      logs: agent === source.ci && status.logs === true
    }
  }))
  const available = results.flatMap((r, i) => {
    if (r.status === 'fulfilled') return [r.value]
    unavailable.add(agents[i] === source.ci ? 'ci' : 'cd')
    return []
  })
  return {
    can_retry: available.some(r => r.can_retry), logs: available.some(r => r.logs),
    runners: available.flatMap(r => r.runners), queue: available.flatMap(r => r.queue),
    artifacts: available.flatMap(r => r.artifacts),
    deployments: available.flatMap(r => r.deployments)
      .sort((a, b) => Date.parse(String(b.updated_at)) - Date.parse(String(a.updated_at))),
    unavailable: [...unavailable]
  }
}
