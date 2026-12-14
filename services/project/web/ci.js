const SOURCES = '/v1/project/release-sources'
const POLL_MS = 15000
const LOG_POLL_MS = 4000

const STATUS = new Map([
  ['success', ['通过', 'done']], ['succeeded', ['成功', 'done']], ['healthy', ['健康', 'done']], ['passed', ['通过', 'done']], ['completed', ['已完成', 'done']],
  ['failure', ['失败', 'danger']], ['failed', ['失败', 'danger']], ['error', ['错误', 'danger']],
  ['timed_out', ['已超时', 'danger']], ['interrupted', ['中断', 'danger']], ['rejected', ['已拒绝', 'danger']], ['denied', ['已拒绝', 'danger']],
  ['pending', ['待执行', 'running']], ['queued', ['排队中', 'running']], ['waiting', ['等待中', 'running']],
  ['running', ['执行中', 'running']], ['in_progress', ['执行中', 'running']], ['accepted', ['已受理', 'running']],
  ['none', ['未上报', 'idle']], ['unknown', ['状态未知', 'idle']],
  ['warning', ['有警告', 'waiting']], ['skipped', ['已跳过', 'idle']], ['neutral', ['中性', 'idle']],
  ['cancelled', ['已取消', 'idle']], ['canceled', ['已取消', 'idle']],
  ['online', ['在线', 'done']], ['offline', ['离线', 'idle']], ['idle', ['空闲', 'done']],
  ['busy', ['忙碌', 'running']], ['active', ['运行中', 'running']], ['disabled', ['已停用', 'idle']],
  ['deploying', ['部署中', 'running']], ['deployed', ['已部署', 'done']], ['rolled_back', ['已回滚', 'waiting']]
])
const statusKey = (value) => String(value ?? '').toLowerCase().replace(/[\s-]+/g, '_')
const statusOf = (value) => STATUS.get(statusKey(value)) ?? [value || '状态未知', 'idle']
const branchName = (ref) => ref?.replace(/^refs\/heads\//, '') ?? ''
const shortSha = (sha) => typeof sha === 'string' ? sha.slice(0, 8) : ''
const defaultBuild = (build, branch) => build.pr == null && Boolean(branch) &&
  (build.ref === branch || build.ref === 'refs/heads/' + branch)
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const byteFormat = new Intl.NumberFormat('zh-CN')
const retryRequests = new Map()

function httpUrl(value) {
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url
  } catch {
    // A missing or invalid URL leaves the label as text.
  }
  return null
}

function commitGroups(builds) {
  const groups = new Map()
  for (const build of builds) {
    const key = JSON.stringify([build.sha, build.ref, build.pr])
    if (!groups.has(key)) groups.set(key, { ...build, key, checks: [] })
    const group = groups.get(key)
    group.checks.push(build)
    if (build.pr != null && build.preview_url) group.preview ??= httpUrl(build.preview_url)
  }
  return [...groups.values()]
}

function buildStatus(checks) {
  const states = checks.map(({ state }) => statusOf(state))
  if (states.length === 1) return states[0]
  if (states.some(([, tone]) => tone === 'danger')) return ['有失败', 'danger']
  if (states.some(([, tone]) => tone === 'running')) return ['执行中', 'running']
  if (states.every(([, tone]) => tone === 'done')) return ['全部通过', 'done']
  if (states.some(([, tone]) => tone === 'waiting')) return ['有警告', 'waiting']
  return states.some(([, tone]) => tone === 'done') ? ['部分通过', 'idle'] : ['其他状态', 'idle']
}

const buildRunning = (checks) => checks.some(({ state }) => statusOf(state)[1] === 'running')

function commitUrl(repoUrl, sha) {
  const url = httpUrl(repoUrl)
  if (!url || !sha) return null
  url.pathname = url.pathname.replace(/\/$/, '') + '/commit/' + encodeURIComponent(sha)
  url.search = url.hash = ''
  return url.href
}

function requestId() {
  // randomUUID is limited to secure contexts. getRandomValues also works on HTTP.
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-')
}

const retryStorageKey = (path) => 'cloister.ci.retry:' + path

function savedRetryId(path) {
  try {
    return sessionStorage.getItem(retryStorageKey(path))
  } catch {
    return null
  }
}

function saveRetryId(path, id) {
  try {
    if (id) sessionStorage.setItem(retryStorageKey(path), id)
    else sessionStorage.removeItem(retryStorageKey(path))
  } catch {
    // Keep using the in-memory attempt when session storage is unavailable.
  }
}

function readError(error, subject) {
  if (error.status === 403) return '你没有权限' + subject + '。'
  if (error.status === 409) return '仓库、权限或构建状态已变化，请刷新后重试。'
  if (error.status === 404) return '无法' + subject + '，对应资源不可用或你没有访问权限。'
  return '暂时无法' + subject + '，请重试。'
}

export function showCI(main, { h, api, icon, toast, unauthorized, projectId }) {
  const button = (text, onclick, variant = '') => h('button', { type: 'button', class: 'btn' + variant, text, onclick })
  const note = (text) => h('p', { class: 'ci-note', text })
  const badge = ([text, tone]) => h('span', { class: 'ci-status', text, tone })
  const stateBadge = (status) => badge(statusOf(status))
  const code = (text) => h('code', { text })
  const time = (at) => {
    if (!at) return null
    const date = new Date(at)
    return Number.isNaN(+date) ? null : h('time', { datetime: at, title: date.toLocaleString(), text: dateFormat.format(date) })
  }
  const external = (label, value, className) => {
    const url = httpUrl(value)
    return url && h('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer', class: className, text: label })
  }
  const select = (id, values, onchange) => h('select', { id, onchange },
    values.map(([value, text]) => h('option', { value, text })))

  let sources = new Map()
  let sourceRequest
  let current
  let modal
  let timer
  let disposed = false

  const repo = select('ci-repo', [], () => selectRepo(sources.get(repo.value)))
  const repoLink = h('div', { class: 'ci-repo-link' })
  const repoBar = h('div', { class: 'ci-repo-bar', hidden: true },
    h('div', { class: 'ci-field ci-repo-picker' }, h('label', { for: 'ci-repo', text: '仓库' }), repo), repoLink)
  const refresh = button('刷新', () => current ? readPage(current.page) : loadSources())
  const feedback = h('div', { class: 'ci-feedback', role: 'status', hidden: true })
  const facts = h('dl', { class: 'ci-facts' })
  const scope = select('ci-scope', [['all', '全部来源'], ['pr', '仅 PR'], ['preview', '待合并预览'],
    ['default', '仅默认分支']], () => renderHistory())
  const status = select('ci-status', [['all', '全部状态'], ['done', '通过'], ['danger', '失败'], ['running', '执行中或待执行'],
    ['waiting', '有警告'], ['idle', '其他状态']], () => renderHistory())
  const history = h('div', { class: 'ci-history' })
  const prev = button('上一页', () => {
    const pages = current.back
    if (pages.length) readPage(pages.at(-1), pages.slice(0, -1))
  })
  const next = button('下一页', () => {
    const page = current.data?.next_page
    if (page != null) readPage(page, [...current.back, current.page])
  })
  const pageInfo = h('span', { class: 'ci-page-info' })
  const pager = h('nav', { class: 'ci-pager', 'aria-label': '构建记录分页' }, pageInfo, prev, next)
  const records = h('section', { class: 'ci-panel', 'aria-labelledby': 'ci-builds' },
    h('div', { class: 'ci-panel-head' }, h('h2', { id: 'ci-builds', text: '构建记录' }),
      h('div', { class: 'ci-filters' },
        h('div', { class: 'ci-field' }, h('label', { for: 'ci-scope', text: '范围' }), scope),
        h('div', { class: 'ci-field' }, h('label', { for: 'ci-status', text: '状态' }), status))),
    history, pager)
  const operations = h('div', { class: 'ci-operations' })
  const content = h('div', { class: 'ci-content', hidden: true }, facts, records, operations)

  const root = h('section', { class: 'ci-page', 'aria-labelledby': 'ci-title' },
    h('header', { class: 'ci-head' },
      h('h1', { id: 'ci-title', text: 'CI/CD' }),
      h('div', { class: 'ci-head-actions' },
        h('a', { class: 'btn', href: '#/releases' }, icon('tag'), '发布版本'), refresh)),
    repoBar, feedback, content)
  main.replaceChildren(root)

  loadSources()
  startPolling()
  addEventListener('pagehide', stopPolling)
  addEventListener('pageshow', startPolling)

  function startPolling() {
    if (disposed || timer != null) return
    timer = setInterval(() => {
      if (current?.data && !document.querySelector('dialog[open]:not(.ci-log)') && document.visibilityState === 'visible')
        readPage(current.page, current.back, true)
    }, POLL_MS)
  }

  function stopPolling() {
    clearInterval(timer)
    timer = null
  }

  function showFeedback(text, kind) {
    feedback.textContent = text
    feedback.hidden = !text
    feedback.dataset.kind = kind ?? ''
  }

  async function loadSources() {
    if (disposed || sourceRequest) return
    const request = sourceRequest = new AbortController()
    refresh.disabled = true
    showFeedback('正在读取可访问的仓库…')
    try {
      const data = await api('GET', SOURCES, undefined, { signal: request.signal })
      if (disposed) return
      sources = new Map(data.sources.map((source) => [String(source.upstream_id), source]))
      const groups = new Map()
      for (const source of sources.values()) {
        if (!groups.has(source.project_id)) groups.set(source.project_id, [])
        groups.get(source.project_id).push(source)
      }
      repo.replaceChildren(...[...groups.values()].map((group) =>
        h('optgroup', { label: group[0].project_name }, group.map((source) =>
          h('option', { value: String(source.upstream_id), text: source.repo })))))
      repoBar.hidden = !sources.size
      const selected = data.sources.find((source) => source.project_id === projectId) ?? data.sources[0]
      if (selected) selectRepo(selected)
      else showFeedback('你参与的项目还没有绑定 Gitea 仓库。')
    } catch (error) {
      if (disposed || unauthorized(error)) return
      showFeedback(readError(error, '读取仓库列表'), 'error')
    } finally {
      sourceRequest = null
      if (!disposed) refresh.disabled = Boolean(current?.request)
    }
  }

  function selectRepo(source) {
    if (!source) return
    current?.request?.abort()
    dismissModal()
    const id = String(source.upstream_id)
    repo.value = id
    current = { id, path: SOURCES + '/' + encodeURIComponent(id) + '/ci', page: 1, back: [], data: null, request: null }
    scope.value = status.value = 'all'
    content.hidden = true
    repoLink.replaceChildren()
    readPage(1)
  }

  async function readPage(page, back = current.back, background = false) {
    const state = current
    if (disposed || (state.request && (background || !state.polling))) return
    state.request?.abort()
    state.polling = background
    const request = state.request = new AbortController()
    const active = () => !disposed && state === current && state.request === request
    if (!background) {
      refresh.disabled = prev.disabled = next.disabled = true
      showFeedback(state.data ? '' : '正在读取构建记录…')
    }
    try {
      const data = await api('GET', state.path + '?page=' + page, undefined, { signal: request.signal })
      if (!active()) return
      if (!Array.isArray(data?.builds) || !Array.isArray(data.required_checks)) throw new Error('invalid CI response')
      if (state.page !== page || JSON.stringify(state.data) !== JSON.stringify(data)) {
        const details = state.data && state.page === page ? renderState() : { open: new Set() }
        state.page = page
        state.back = back
        state.data = data
        renderData(details)
      }
      showFeedback('')
    } catch (error) {
      if (!active() || unauthorized(error)) return
      if ([403, 404, 409].includes(error.status)) {
        state.data = null
        dismissModal()
        content.hidden = true
        repoLink.replaceChildren()
      }
      showFeedback(readError(error, '读取仓库的 CI/CD 数据') + (state.data ? ' 当前仍显示上次读取的记录。' : ''), 'error')
    } finally {
      if (active()) {
        state.request = null
        refresh.disabled = false
        updatePager()
      }
    }
  }

  function renderState() {
    const open = new Set(Array.from(history.querySelectorAll('details[open]'), (el) => el.dataset.build))
    return { open, focus: document.activeElement?.dataset.ciFocus }
  }

  function renderData(details) {
    const data = current.data
    const fact = (label, value) => h('div', {}, h('dt', { text: label }), h('dd', {}, value))
    repoLink.replaceChildren(external('打开 Gitea 仓库', data.repo_url, 'ci-link') || '')
    facts.replaceChildren(
      fact('默认分支', data.default_branch ? code(data.default_branch) : '未提供'),
      fact('合并所需审批', data.required_approvals == null ? '未提供' : data.required_approvals + ' 人'),
      fact('必需检查', data.required_checks.length
        ? h('ul', { class: 'ci-required' }, data.required_checks.map((check) => h('li', {}, code(check))))
        : '无'))
    renderHistory(details)
    renderOperations(data.operations)
    content.hidden = false
  }

  function updatePager() {
    if (!current.data) return
    const filtered = scope.value !== 'all' || status.value !== 'all'
    pageInfo.textContent = '第 ' + current.page + ' 页' + (filtered ? ' · 筛选当前页' : '')
    prev.disabled = !current.back.length
    next.disabled = current.data.next_page == null
  }

  function renderHistory(details = renderState()) {
    if (!current?.data) return
    const data = current.data
    const rows = commitGroups(data.builds)
    const visible = rows.filter((build) => {
      if (scope.value === 'preview' && !build.preview) return false
      if (scope.value === 'pr' && build.pr == null) return false
      if (scope.value === 'default' && !defaultBuild(build, data.default_branch)) return false
      return status.value === 'all' || buildStatus(build.checks)[1] === status.value
    })
    history.replaceChildren(visible.length
      ? h('ul', { class: 'ci-builds' }, visible.map((build) => renderBuild(build, data, details.open.has(build.key))))
      : scope.value === 'preview' && status.value === 'all' ? note('当前页暂无可打开的待合并预览。')
      : note(rows.length ? '当前页没有符合筛选条件的构建。' : '本页暂无构建记录。'))
    const focused = details.focus && [...history.querySelectorAll('[data-ci-focus]')]
      .find((el) => el.dataset.ciFocus === details.focus)
    if (focused) focused.focus({ preventScroll: true })
    updatePager()
  }

  function renderBuild(build, data, open) {
    const isDefault = defaultBuild(build, data.default_branch)
    const context = build.pr != null ? 'PR #' + build.pr : isDefault ? '默认分支' : ''
    const title = build.checks.find((check) => check.title)?.title || context || branchName(build.ref) || shortSha(build.sha)
    const latest = build.checks.reduce((at, check) => Date.parse(check.updated_at) > Date.parse(at) || !at ? check.updated_at : at, null)
    const focus = (name) => ({ 'data-ci-focus': name + build.key })
    const control = (label, action) => h('button', { type: 'button', class: 'btn', text: label, onclick: action, ...focus(label) })
    const summarized = build.checks.filter((check) => check.context || check.description)
    const sha = h('code', { title: build.sha, text: shortSha(build.sha) })
    const commitLink = commitUrl(data.repo_url, build.sha)
    const checks = summarized.length && h('details', { class: 'ci-checks', open, 'data-build': build.key },
      h('summary', { ...focus('checks'), text: summarized.length === 1 ? '检查结果' : summarized.length + ' 项检查' }),
      h('ul', { class: 'ci-check-list' }, summarized.map((check) =>
        h('li', {}, h('div', { class: 'ci-check-name' },
          h('strong', { text: check.context || '检查结果' }),
          data.required_checks.includes(check.context) && h('span', { class: 'ci-check-required', text: '必需' }),
          check.description && h('p', { text: check.description })),
        stateBadge(check.state), time(check.updated_at)))))
    return h('li', { class: 'ci-build' },
      h('div', { class: 'ci-build-row' },
        h('div', { class: 'ci-build-info' }, h('h3', {}, external(title, build.url, 'ci-link') || title),
          h('div', { class: 'ci-build-meta' },
            context && h('span', { class: 'ci-ref', text: context }),
            build.ref && code(branchName(build.ref)),
            commitLink ? h('a', { class: 'ci-link', href: commitLink, target: '_blank', rel: 'noopener noreferrer',
              'aria-label': '查看提交 ' + shortSha(build.sha) }, sha) : sha)),
        h('div', { class: 'ci-build-state' }, badge(buildStatus(build.checks)), time(latest)),
        (build.preview || data.operations?.logs === true || data.operations?.can_retry === true) &&
          h('div', { class: 'ci-build-actions' },
            build.preview && h('a', { class: 'btn primary ci-preview', href: build.preview.href, target: '_blank',
              rel: 'noopener noreferrer', text: '打开预览', ...focus('preview') }),
            data.operations?.logs === true && control('查看日志', () => showLog(build)),
            data.operations?.can_retry === true && control('重跑', () => confirmRetry(build)))),
      checks || null)
  }

  function renderOperations(data) {
    operations.replaceChildren()
    if (!data) return
    const panels = [
      ['runners', 'Runner', '暂无 Runner。', (row) => [row.name, stateBadge(row.status), time(row.updated_at)]],
      ['queue', '构建队列', '当前队列为空。', (row) => [row.ref, stateBadge(row.status), code(shortSha(row.sha))]],
      ['artifacts', '产物', '暂无产物。', (row) => [row.name, Number.isInteger(row.size) && row.size >= 0 && byteFormat.format(row.size) + ' B',
        h('span', { class: 'ci-digests' }, row.sha && ['提交 ', code(row.sha)], row.sha && row.sha256 && ' · ', row.sha256 && ['SHA-256 ', code(row.sha256)])]],
      ['deployments', '部署历史', '暂无部署记录。', (row) => [row.environment, stateBadge(row.status),
        h('span', { class: 'ci-deploy-meta' }, code(row.version), time(row.updated_at))]]
    ]
    const unavailable = new Set(Array.isArray(data.unavailable) ? data.unavailable : [])
    const notices = ['ci', 'cd'].filter((kind) => unavailable.has(kind)).map((kind) =>
      h('p', { class: 'ci-feedback', 'data-kind': 'error', role: 'status', text: kind.toUpperCase() + ' 上游暂不可用，部分数据读取失败。' }))
    const cards = panels.flatMap(([key, title, empty, cells]) => {
      const rows = data[key]
      if (!Array.isArray(rows) || (!rows.length && notices.length)) return []
      return [h('section', { class: 'ci-panel ci-operation', 'aria-labelledby': 'ci-op-' + key },
        h('h2', { id: 'ci-op-' + key, text: title }),
        rows.length ? h('ul', {}, rows.map((row) => {
          const [name, status, meta] = cells(row)
          return h('li', {}, h('strong', { text: name }), status, meta && h('div', { class: 'ci-operation-meta' }, meta))
        })) : note(empty))]
    })
    operations.append(...notices, ...cards)
  }

  function dismissModal(dialog = modal) {
    if (!dialog || dialog !== modal) return
    modal = null
    dialog.request?.abort()
    clearInterval(dialog.timer)
    dialog.element.close()
    dialog.element.remove()
    if (dialog.opener && !dialog.opener.isConnected && root.isConnected) {
      const restored = [...history.querySelectorAll('[data-ci-focus]')]
        .find((el) => el.dataset.ciFocus === dialog.opener.dataset.ciFocus)
      restored?.focus({ preventScroll: true })
    }
  }

  function openModal(title, build, className) {
    dismissModal()
    const close = button('关闭', () => dismissModal(dialog), ' quiet')
    const body = h('div', { class: 'ci-dialog-body' })
    const actions = h('div', { class: 'ci-dialog-actions' }, close)
    const element = h('dialog', { class: 'ci-dialog ' + className, 'aria-labelledby': 'ci-dialog-title' },
      h('div', { class: 'ci-dialog-head' }, h('h2', { id: 'ci-dialog-title', text: title }), actions),
      h('p', { class: 'ci-dialog-meta' }, current.data.repo, ' · ', code(build.sha)), body)
    const dialog = modal = { element, body, close, actions, opener: document.activeElement }
    element.addEventListener('cancel', (event) => {
      event.preventDefault()
      if (!close.disabled) dismissModal(dialog)
    })
    root.append(element)
    element.showModal()
    return dialog
  }

  function operationPath(build, operation) {
    const kind = build.pr === null ? 'main' : 'pr'
    return current.path + '/' + kind + '/' + encodeURIComponent(build.sha) + '/' + operation
  }

  function showLog(build) {
    const path = operationPath(build, 'log')
    const dialog = openModal('构建日志', build, 'ci-log')
    const { body, actions } = dialog
    const refreshLog = button('刷新日志', readLog)
    const logText = h('pre', { tabindex: '0', 'aria-label': '日志内容', hidden: true })
    const logStatus = h('p', { class: 'ci-note', role: 'status', text: '正在读取日志…' })
    const truncated = h('p', { class: 'ci-truncated', role: 'status', text: '日志已截断，以上为可读取的内容。', hidden: true })
    const setStatus = (message) => {
      if (logStatus.textContent !== message) logStatus.textContent = message
      logStatus.hidden = !message
    }
    actions.prepend(refreshLog)
    body.append(logText, logStatus, truncated)
    let running = buildRunning(build.checks)
    if (running) {
      dialog.timer = setInterval(() => {
        if (dialog.request || document.visibilityState !== 'visible') return
        const checks = current.data?.builds.filter((row) => row.sha === build.sha && row.ref === build.ref && row.pr === build.pr)
        // Wait for any log request already in flight before reading the final snapshot.
        if (checks?.length && !buildRunning(checks) &&
            checks.every(({ state }) => STATUS.has(statusKey(state)) && !['none', 'unknown'].includes(statusKey(state)))) {
          running = false
          clearInterval(dialog.timer)
        }
        readLog()
      }, LOG_POLL_MS)
    }
    readLog()

    async function readLog() {
      if (modal !== dialog || dialog.request) return
      const request = dialog.request = new AbortController()
      refreshLog.disabled = true
      let denied = false
      try {
        const log = await api('GET', path, undefined, { signal: request.signal })
        if (modal !== dialog) return
        if (typeof log?.text !== 'string') throw new Error('invalid build log')
        if (logText.textContent !== log.text) {
          const { scrollTop, scrollLeft } = logText
          logText.textContent = log.text
          logText.scrollTop = scrollTop
          logText.scrollLeft = scrollLeft
        }
        logText.hidden = !log.text
        truncated.hidden = log.truncated !== true
        setStatus(log.text ? '' : '日志为空。')
      } catch (error) {
        if (modal !== dialog || unauthorized(error)) return
        const waitingForLog = error.status === 404 && running
        denied = !waitingForLog && [403, 404, 409].includes(error.status)
        if (denied) {
          clearInterval(dialog.timer)
          logText.textContent = ''
          logText.hidden = truncated.hidden = true
        }
        const message = waitingForLog ? '构建仍在运行，暂时无法读取日志。' : readError(error, '读取构建日志')
        setStatus(logText.hidden ? message : message + ' 当前仍显示上次读取的日志。')
      } finally {
        if (modal === dialog) {
          dialog.request = null
          refreshLog.disabled = denied
        }
      }
    }
  }

  function confirmRetry(build) {
    const state = current
    const path = operationPath(build, 'retry')
    const dialog = openModal('确认重跑构建', build, 'ci-retry')
    const { body, close } = dialog
    const result = h('p', { class: 'ci-retry-result', role: 'status', hidden: true })
    const cancel = button('取消', () => dismissModal(dialog))
    const submit = button('确认重跑', retry, ' primary')
    body.append(h('p', { text: '将重跑此提交对应的构建。是否继续？' }), result,
      h('div', { class: 'ci-dialog-actions' }, cancel, submit))
    cancel.focus()

    async function retry() {
      if (current !== state || modal !== dialog || state.data?.operations?.can_retry !== true) return
      let attempt = retryRequests.get(path)
      if (attempt?.pending) {
        result.hidden = false
        result.textContent = '同一提交的重跑请求正在发送。'
        return
      }
      if (!attempt) {
        attempt = { id: savedRetryId(path) || requestId(), pending: false }
        retryRequests.set(path, attempt)
        saveRetryId(path, attempt.id)
      }
      attempt.pending = true
      submit.disabled = cancel.disabled = close.disabled = true
      result.hidden = false
      result.textContent = '正在提交重跑请求…'
      try {
        const data = await api('POST', path, { request_id: attempt.id })
        if (typeof data?.status !== 'string' || !data.status.trim()) throw new Error('missing retry status')
        const key = statusKey(data.status)
        const [label, tone] = statusOf(data.status)
        const failed = tone === 'danger' || ['canceled', 'cancelled'].includes(key)
        // A definitive result consumes the ID. Transport failures leave it available for a safe resubmission.
        if (failed || ['queued', 'running', 'in_progress', 'success', 'succeeded', 'passed', 'accepted', 'completed'].includes(key)) {
          retryRequests.delete(path)
          saveRetryId(path, null)
        }
        if (modal !== dialog) return
        if (failed) {
          result.textContent = '重跑状态：' + label + '。再次确认将发起新的重跑。'
          return
        }
        dismissModal(dialog)
        toast('重跑状态：' + label)
        readPage(state.page)
      } catch (error) {
        if (modal !== dialog || unauthorized(error)) return
        result.textContent = readError(error, '重跑构建')
        if (error.status === 403 || error.status === 404) submit.hidden = true
      } finally {
        attempt.pending = false
        submit.disabled = cancel.disabled = close.disabled = false
      }
    }
  }

  return () => {
    disposed = true
    stopPolling()
    removeEventListener('pagehide', stopPolling)
    removeEventListener('pageshow', startPolling)
    sourceRequest?.abort()
    current?.request?.abort()
    dismissModal()
  }
}
