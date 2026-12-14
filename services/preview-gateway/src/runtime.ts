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
  prepared: boolean
  upstreamUrl?: string
  lastActiveAt: number
  inflightPrepare?: Promise<void>
  inflightStart?: Promise<string>
  inflightDestroy?: Promise<void>
  inflightStop?: Promise<void>
}

export class PreviewRuntimeManager {
  private readonly entries = new Map<string, PreviewRuntimeEntry>()
  private timer?: ReturnType<typeof setInterval>
  private readonly runnerUrl?: string
  private readonly serviceToken: string
  private readonly idleTimeoutMs: number

  private readonly validate?: (target: string) => Promise<boolean>
  private readonly invalidateCache?: (target: string) => void
  private sweep?: Promise<void>

  constructor(opts: {
    runnerUrl?: string; serviceToken: string; idleTimeoutMs: number
    validate?: (target: string) => Promise<boolean>
    invalidateCache?: (target: string) => void
  }) {
    this.validate = opts.validate
    this.invalidateCache = opts.invalidateCache
    this.runnerUrl = opts.runnerUrl
    this.serviceToken = opts.serviceToken
    this.idleTimeoutMs = opts.idleTimeoutMs
  }

  startReaper(intervalMs = Math.min(60_000, Math.max(200, Math.floor(this.idleTimeoutMs / 2)))) {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.reapIdle()
      if (!this.sweep && this.validate) {
        this.sweep = this.reapStandalone(this.validate).finally(() => { this.sweep = undefined })
      }
    }, intervalMs)
    this.timer.unref?.()
  }

  async stopReaper() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.sweep
  }

  private async reapStandalone(validate: (target: string) => Promise<boolean>) {
    // A fixed snapshot and a small worker pool keep slow upstream calls from stacking across ticks.
    const pending = [...this.entries.values()].filter(e => e.spec.target_id.startsWith('pr-ci-'))
    const worker = async () => {
      while (this.timer && pending.length) {
        const entry = pending.pop()!
        const id = entry.spec.target_id
        if (this.entries.get(id) !== entry || entry.state === 'starting' || entry.inflightPrepare) continue
        try {
          // A failed destroy leaves a confirmed revocation pending until the runner acknowledges it.
          if (entry.state !== 'revoked' && await validate(id) !== false) continue
          if (this.timer && this.entries.get(id) === entry) await this.revoke(entry.spec)
        } catch {
          // No browser credentials or upstream response bodies in gateway logs.
          console.warn('standalone preview ' + (entry.state === 'revoked' ? 'destroy' : 'validation') + ' deferred')
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker))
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
    let entry = this.entries.get(spec.target_id)
    if (entry?.state === 'revoked') throw new Error('preview target is being destroyed')
    if (entry?.prepared) {
      entry.spec = spec
      return entry
    }
    if (!entry) {
      entry = {
        spec,
        state: 'registered',
        prepared: false,
        lastActiveAt: Date.now()
      }
      this.entries.set(spec.target_id, entry)
    } else {
      entry.spec = spec
    }
    if (this.runnerUrl) {
      entry.inflightPrepare ??= this.callRunner('prepare', spec).then(() => {}).finally(() => {
        entry!.inflightPrepare = undefined
      })
      await entry.inflightPrepare
    }
    entry.prepared = true
    return entry
  }

  async ensureStarted(spec: PreviewTargetSpec): Promise<string> {
    let entry = this.entries.get(spec.target_id)
    if (!entry) {
      entry = { spec, state: 'registered', prepared: false, lastActiveAt: Date.now() }
      this.entries.set(spec.target_id, entry)
    }
    entry.lastActiveAt = Date.now()

    // Wait for any in-flight idle stop to complete before starting again.
    if (entry.inflightStop) await entry.inflightStop
    if (entry.inflightPrepare) await entry.inflightPrepare
    if (entry.state === 'revoked') {
      throw new Error('preview target was revoked')
    }
    if (entry.state === 'running' && entry.upstreamUrl) {
      return entry.upstreamUrl
    }
    if (entry.inflightStart) {
      return entry.inflightStart
    }
    entry.state = 'starting'
    const startPromise = (async () => {
      try {
        if (!entry!.prepared && this.runnerUrl) {
          await this.callRunner('prepare', entry!.spec)
          entry!.prepared = true
        }
        const res = (await this.callRunner('start', entry!.spec)) as { upstream_url?: string }
        if (!res?.upstream_url) throw new Error('runner start response missing upstream_url')
        if (entry!.state === 'revoked') {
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
    if (existing?.inflightDestroy) return existing.inflightDestroy
    this.invalidateCache?.(spec.target_id)
    if (existing) {
      existing.state = 'revoked'
      existing.upstreamUrl = undefined
    }
    const destroy = async () => {
      // Let an overlapping wake-up or idle stop finish before the single final destroy.
      if (existing) await Promise.allSettled([existing.inflightPrepare, existing.inflightStart, existing.inflightStop])
      if (this.runnerUrl) await this.callRunner('destroy', existing?.spec ?? spec)
      if (this.entries.get(spec.target_id) === existing) this.entries.delete(spec.target_id)
      this.invalidateCache?.(spec.target_id)
    }
    if (!existing) return destroy()
    existing.inflightDestroy = destroy().finally(() => { existing.inflightDestroy = undefined })
    return existing.inflightDestroy
  }

  async reapIdle(now = Date.now()) {
    const stops: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      if (entry.state === 'running' && !entry.inflightStop && now - entry.lastActiveAt >= this.idleTimeoutMs) {
        entry.state = 'sleeping'
        entry.upstreamUrl = undefined
        if (this.runnerUrl) {
          const stopPromise = this.callRunner('stop', entry.spec)
            .then(() => {})
            .catch(() => {})
            .finally(() => {
              entry.inflightStop = undefined
            })
          entry.inflightStop = stopPromise
          stops.push(stopPromise)
        }
      }
    }
    if (stops.length > 0) await Promise.all(stops)
  }
}
