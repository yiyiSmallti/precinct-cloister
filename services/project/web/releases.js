const POLL_MS = 15000

export function showReleases(main, { h, api, boardLink, unauthorized, signal }) {
  const controller = new AbortController()
  const lifetime = controller.signal
  const dispose = () => controller.abort()
  if (signal?.aborted) dispose()
  else signal?.addEventListener('abort', dispose, { once: true, signal: lifetime })
  const catalog = h('section', { class: 'release-catalog', 'aria-label': '发布版本' })
  const active = () => !lifetime.aborted && catalog.isConnected
  const body = h('div', { class: 'release-projects' })
  const message = (s) => h('p', { class: 'release-note', text: s })
  const status = h('div', { role: 'status' }, message('正在读取项目…'))
  const refresh = h('button', { class: 'btn', text: '刷新', onclick: sync })
  catalog.append(h('div', { class: 'release-heading' }, h('h1', { text: '发布版本' }), refresh), status, body)
  main.replaceChildren(catalog)

  let repos = new Map()
  let sourceKey
  let syncing = false
  let timer
  const get = (path) => api('GET', '/v1/project/release-sources' + path, undefined, { signal: lifetime })

  function showRows(state, versions) {
    const key = JSON.stringify(versions)
    if (key === state.versionKey) return
    state.versions = versions
    state.versionKey = key
    state.list.replaceChildren(...versions.map(version => {
      const date = new Date(version.published_at)
      return h('li', {}, h('a', { href: version.url, target: '_blank', rel: 'noopener noreferrer', text: version.tag }),
        version.name && version.name !== version.tag && h('span', { text: version.name }),
        version.prerelease && h('span', { class: 'chip', text: '预发布' }),
        version.published_at && !Number.isNaN(+date) && h('time', { datetime: version.published_at, text: date.toLocaleDateString('zh-CN') }))
    }))
  }

  function updateSources(sources) {
    const key = JSON.stringify(sources)
    if (key === sourceKey) return
    sourceKey = key
    const groups = new Map()
    const next = new Map()
    for (const source of sources) {
      let group = groups.get(source.project_id)
      if (!group) {
        group = h('article', { class: 'release-project' },
          h('h2', {}, h('a', { href: boardLink(source.project_id), text: source.project_name })))
        groups.set(source.project_id, group)
      }
      const repoKey = JSON.stringify([source.project_id, source.upstream_id, source.repo])
      let state = repos.get(repoKey)
      if (!state) {
        const list = h('ul', { class: 'version-list', 'aria-label': source.repo + ' 的版本' })
        const footer = h('div', {}, message('正在读取版本…'))
        const section = h('section', { class: 'release-repo' }, h('h3', { text: source.repo }), list, footer)
        state = { id: source.upstream_id, list, footer, section, versions: [], pages: 0 }
      }
      group.append(state.section)
      next.set(repoKey, state)
    }
    repos = next
    body.replaceChildren(...groups.values())
  }

  function readRepo(state, append = false) {
    if (!active() || state.pending) return state.pending
    state.pending = (async () => {
      const { footer } = state
      if (append) footer.replaceChildren(message('正在读取版本…'))
      let page = append ? state.nextPage : 1
      let pages = append ? state.pages : 0
      const limit = append ? pages + 1 : Math.max(1, state.pages)
      const versions = new Map(append ? state.versions.map(version => [version.tag, version]) : [])
      try {
        // Rebuild the loaded range from page one so edits, deletions and offset shifts replace old rows.
        do {
          const data = await get('/' + encodeURIComponent(state.id) + '/versions?page=' + page)
          if (!active() || !state.section.isConnected) return
          for (const version of data.versions) versions.set(version.tag, version)
          page = data.next_page
          pages++
        } while (page && pages < limit)
        showRows(state, [...versions.values()])
        state.pages = pages
        state.nextPage = page
        footer.replaceChildren()
        if (page) footer.append(h('button', { class: 'btn', text: '更多版本', onclick: () => readRepo(state, true) }))
        else if (!versions.size) footer.append(message('尚无已发布版本。'))
      } catch (e) {
        if (!active() || !state.section.isConnected) return
        if (unauthorized(e)) return dispose()
        if (e.status === 403 || e.status === 404 || e.status === 409) {
          showRows(state, [])
          append = false
        }
        footer.replaceChildren(message('无法读取该仓库的版本，请检查仓库绑定和 Gitea 授权。'),
          h('button', { class: 'btn', text: '重试', onclick: () => readRepo(state, append) }))
      }
    })().finally(() => { state.pending = undefined })
    return state.pending
  }

  function schedule() {
    clearTimeout(timer)
    if (!active()) return dispose()
    if (document.visibilityState === 'visible') timer = setTimeout(sync, POLL_MS)
  }

  async function sync() {
    if (!active()) return dispose()
    if (syncing) return
    clearTimeout(timer)
    syncing = true
    refresh.disabled = true
    try {
      const { sources } = await get('')
      if (!active()) return
      updateSources(sources)
      status.replaceChildren(...(sources.length ? [] : [message('你参与的项目还没有绑定 Gitea 仓库。')]))
      const pending = repos.values()
      async function worker() {
        for (const state of pending) {
          await state.pending
          if (!active()) return
          await readRepo(state)
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, repos.size) }, worker))
    } catch (e) {
      if (!active()) return
      if (unauthorized(e)) return dispose()
      if (e.status === 403) updateSources([])
      status.replaceChildren(message('项目列表读取失败，请刷新重试。'))
    } finally {
      syncing = false
      refresh.disabled = false
      schedule()
    }
  }

  lifetime.addEventListener('abort', () => clearTimeout(timer), { once: true })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync()
    else clearTimeout(timer)
  }, { signal: lifetime })
  sync()
  return dispose
}
