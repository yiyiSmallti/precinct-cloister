export interface PreviewTargetSpec {
  target_id: string
  project_id?: string
  issue_id?: string
  delivery_id?: string
  repo: string
  branch?: string
  pr: number
  sha: string
}

export interface PreviewRuntimeEntry {
  spec: PreviewTargetSpec
  state: 'registered' | 'starting' | 'running' | 'sleeping' | 'revoked'
  upstreamUrl?: string
  lastActiveAt: number
  inflightStart?: Promise<string>
}

export class PreviewRuntimeManager {
  private readonly entries = new Map<string, PreviewRuntimeEntry>()
  private timer?: ReturnType<typeof setInterval>
  private readonly runnerUrl?: string
  private readonly serviceToken: string
  private readonly idleTimeoutMs: number

  constructor(opts: { runnerUrl?: string; serviceToken: string; idleTimeoutMs: number }) {
    this.runnerUrl = opts.runnerUrl
    this.serviceToken = opts.serviceToken
    this.idleTimeoutMs = opts.idleTimeoutMs
  }

  startReaper(intervalMs = Math.min(60_000, Math.max(200, Math.floor(this.idleTimeoutMs / 2)))) {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.reapIdle()
    }, intervalMs)
    this.timer.unref?.()
  }

  stopReaper() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  get(targetId: string) {
    return this.entries.get(targetId)
  }

  private async callRunner(action: 'prepare' | 'start' | 'stop' | 'destroy', payload: object) {
    if (!this.runnerUrl) throw new Error('PREVIEW_RUNNER_URL is not configured')
    const r = await fetch(`${this.runnerUrl}/${action}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + this.serviceToken,
        'content-type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000)
    })
    if (!r.ok) {
      const text = await r.text().catch(() => '')
      throw new Error(`runner ${action} failed: HTTP ${r.status} ${text}`.trim())
    }
    const ct = r.headers.get('content-type') ?? ''
    return ct.includes('application/json') ? await r.json() : {}
  }

  async open(spec: PreviewTargetSpec) {
    const existing = this.entries.get(spec.target_id)
    if (existing && existing.state !== 'revoked') {
      existing.spec = spec
      return existing
    }
    const entry: PreviewRuntimeEntry = {
      spec,
      state: 'registered',
      lastActiveAt: Date.now()
    }
    this.entries.set(spec.target_id, entry)
    if (this.runnerUrl) {
      // Prepare artifact/CoW snapshot asynchronously or inline; errors leave it registered so start can retry.
      await this.callRunner('prepare', spec)
    }
    return entry
  }

  async ensureStarted(spec: PreviewTargetSpec): Promise<string> {
    let entry = this.entries.get(spec.target_id)
    if (!entry || entry.state === 'revoked') {
      entry = { spec, state: 'registered', lastActiveAt: Date.now() }
      this.entries.set(spec.target_id, entry)
    }
    entry.lastActiveAt = Date.now()
    if (entry.state === 'running' && entry.upstreamUrl) {
      return entry.upstreamUrl
    }
    if (entry.inflightStart) {
      return entry.inflightStart
    }
    entry.state = 'starting'
    const startPromise = (async () => {
      try {
        const res = (await this.callRunner('start', entry!.spec)) as { upstream_url?: string }
        if (!res?.upstream_url) throw new Error('runner start response missing upstream_url')
        if (entry!.state === 'revoked') {
          await this.callRunner('destroy', entry!.spec).catch(() => {})
          throw new Error('preview target was revoked during startup')
        }
        entry!.upstreamUrl = res.upstream_url.replace(/\/$/, '')
        entry!.state = 'running'
        entry!.lastActiveAt = Date.now()
        return entry!.upstreamUrl
      } catch (err) {
        if (entry!.state !== 'revoked') entry!.state = 'sleeping'
        throw err
      } finally {
        entry!.inflightStart = undefined
      }
    })()
    entry.inflightStart = startPromise
    return startPromise
  }

  async revoke(spec: { target_id: string; repo?: string; pr?: number; sha?: string }) {
    const existing = this.entries.get(spec.target_id)
    if (existing) {
      existing.state = 'revoked'
      existing.upstreamUrl = undefined
    }
    if (this.runnerUrl) {
      await this.callRunner('destroy', existing?.spec ?? spec).catch(() => {})
    }
    this.entries.delete(spec.target_id)
  }

  async reapIdle(now = Date.now()) {
    for (const entry of this.entries.values()) {
      if (entry.state === 'running' && now - entry.lastActiveAt >= this.idleTimeoutMs) {
        entry.state = 'sleeping'
        entry.upstreamUrl = undefined
        if (this.runnerUrl) {
          await this.callRunner('stop', entry.spec).catch(() => {})
        }
      }
    }
  }
}
