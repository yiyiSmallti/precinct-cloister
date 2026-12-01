// The project board on the web: the same /v1/projects API Alcove's board uses, signed in with a session cookie
// (src/web.ts). Every change sends X-Cloister-Web; text from the server only ever goes in as text.
const $ = (id) => document.getElementById(id)

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'class') el.className = value
    else if (key === 'text') el.textContent = value
    else if (key === 'tone') el.dataset.tone = value
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value)
    else if (key === 'style') for (const [k, v] of Object.entries(value)) k.startsWith('--') ? el.style.setProperty(k, v) : (el.style[k] = v)
    else el.setAttribute(key, value === true ? '' : value)
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid)
  return el
}

// ---------- vocabulary (the same words as the board in Alcove) ----------
const STATES = {
  proposed: ['待确认提议', 'running'], pending: ['待分派'], assigned: ['已分派'], running: ['进行中', 'running'],
  waiting: ['等人回复', 'waiting'], blocked: ['受阻', 'danger'], review: ['评审中', 'waiting'],
  completed: ['已完成', 'done'], closed: ['已关闭']
}
const LANES = [
  { title: '待开始', tone: 'idle', states: ['proposed', 'pending'], plain: 'pending', empty: '没有等待开始的 Issue' },
  { title: '进行中', tone: 'running', states: ['assigned', 'running'], plain: 'running', empty: '没有在做的 Issue' },
  { title: '卡住了', tone: 'danger', states: ['waiting', 'blocked'], empty: '没有卡住的 Issue' },
  { title: '待评审', tone: 'waiting', states: ['review'], plain: 'review', empty: '没有等评审的交付' },
  { title: '已结束', tone: 'done', states: ['completed', 'closed'], plain: 'completed', empty: '还没有结束的 Issue' }
]
const KINDS = { answer: '答复', file: '文件', code: '代码' }
const DELIVERY = {
  open: ['待评审', 'waiting'], changes_requested: ['已要求修改', 'waiting'], approved: ['已批准', 'done'],
  merged: ['已采纳', 'done'], closed: ['已关闭']
}
const EVENTS = {
  created: '新建', proposed: '提议', confirmed: '确认', comment: '评论', reassigned: '改派', unassigned: '退回待分派',
  approved: '批准', changes_requested: '要求修改', rejected: '拒绝', withdrawn: '关闭', merged: '采纳', closed: '关闭',
  ci: 'CI 更新', ci_failed: 'CI 失败', delivery: '交付', assigned: '分派', running: '开始执行', waiting: '等人', blocked: '受阻'
}
const EVENT_TONES = {
  approved: 'done', merged: 'done', changes_requested: 'waiting', waiting: 'waiting', rejected: 'danger', ci_failed: 'danger',
  blocked: 'danger', withdrawn: 'danger', closed: 'danger', delivery: 'waiting', running: 'running', assigned: 'running', confirmed: 'running'
}
const LOGIN_ERRORS = {
  not_member: '这个企业微信账号还不能登录：先在 Alcove 加入组织，等设备获批后再来。',
  expired: '登录链接已经过期，请重新登录。',
  wecom: '企业微信登录没有完成，请重试。'
}
const chip = ([label, tone] = []) => label && h('span', { class: 'chip', tone, text: label })
const stateChip = (s) => chip(STATES[s] ?? [s])
const person = (name, cls = '') => h('span', { class: 'person ' + cls, 'aria-hidden': 'true', text: [...(name || '?')][0].toUpperCase() })
const when = (at) => {
  const d = new Date(at)
  return isNaN(d) ? at : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const finished = (issue) => issue.state === 'closed' || issue.state === 'completed'

// ---------- state ----------
const S = { me: null, projects: [], project: null, board: null, issue: null, diff: null, busy: false, acted: false }
const route = () => {
  const m = /^#\/p\/([^/]+)(?:\/i\/([^/]+))?/.exec(location.hash)
  return { project: m && decodeURIComponent(m[1]), issue: m && m[2] && decodeURIComponent(m[2]) }
}
const go = (project, issue) => {
  location.hash = project ? '#/p/' + encodeURIComponent(project) + (issue ? '/i/' + encodeURIComponent(issue) : '') : ''
}
const name = (id) => S.board?.members.find((m) => m.user_id === id)?.display_name || id || ''

class Unauthorized extends Error {}
async function api(method, path, body) {
  const headers = { 'x-cloister-web': '1' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' })
  const data = r.status === 204 ? null : await r.json().catch(() => null)
  if (r.status === 401) throw new Unauthorized(data?.login)
  if (!r.ok) throw new Error(data?.message || '请求失败（' + r.status + '）')
  return data
}

let toastTimer
function toast(text, tone) {
  const t = $('toast')
  t.textContent = text
  if (tone) t.dataset.tone = tone
  else delete t.dataset.tone
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (t.hidden = true), tone ? 6000 : 2600)
}

/** Runs a change, then reloads the board; done is what the toast says. */
async function act(fn, done) {
  if (S.busy) return false
  S.busy = true
  document.body.setAttribute('aria-busy', 'true')
  try {
    await fn()
    S.acted = true
    await load()
    if (done) toast(done)
    return true
  } catch (e) {
    if (e instanceof Unauthorized) signIn(e.message)
    else toast(e.message, 'danger')
    return false
  } finally {
    S.busy = S.acted = false
    document.body.removeAttribute('aria-busy')
  }
}
const value = (form, key) => (form.elements[key]?.value ?? '').trim()

// ---------- loading ----------
async function load() {
  const wanted = route()
  S.projects = (await api('GET', '/v1/projects')).projects
  S.project = S.projects.find((p) => p.id === wanted.project) ?? S.projects[0] ?? null
  S.board = S.project ? await api('GET', '/v1/projects/' + encodeURIComponent(S.project.id) + '/board') : null
  S.issue = S.board?.issues.find((i) => i.id === wanted.issue) ?? null
  if (S.diff && (!S.issue || !S.board.deliveries.some((d) => d.id === S.diff.delivery && d.issue_id === S.issue.id))) S.diff = null
  render()
}

async function start() {
  const error = new URLSearchParams(location.search).get('login_error')
  try {
    S.me = await api('GET', '/v1/project/web/me')
  } catch (e) {
    if (e instanceof Unauthorized) return signIn(e.message, error)
    throw e
  }
  if (error) history.replaceState(null, '', '/board/' + location.hash)
  renderWho()
  await load()
  addEventListener('hashchange', () => {
    S.diff = null
    load().catch(fail)
  })
  setInterval(() => {
    if (document.visibilityState === 'visible' && !S.busy && !$('dialog').open) refresh()
  }, 8000)
}

/** The periodic reload; renderDrawer keeps an open Issue that someone is writing in. */
async function refresh() {
  try {
    await load()
  } catch (e) {
    if (e instanceof Unauthorized) signIn(e.message)
  }
}

function fail(e) {
  if (e instanceof Unauthorized) return signIn(e.message)
  $('main').replaceChildren(h('div', { class: 'center' }, h('div', { class: 'box' },
    h('div', { class: 'emblem' }), h('h1', { text: '看板没有打开' }), h('p', { text: e.message }),
    h('button', { class: 'btn', onclick: () => location.reload(), text: '重新加载' }))))
}

// ---------- sign-in ----------
function signIn(login, error) {
  $('who').hidden = $('switch').hidden = true
  closeDrawer(false)
  const back = '/board/' + location.hash
  const href = (login || '/v1/access/web/login') + '?return=' + encodeURIComponent(back)
  $('main').replaceChildren(h('div', { class: 'center' }, h('div', { class: 'box' },
    h('div', { class: 'emblem' }),
    h('h1', { text: '登录项目看板' }),
    h('p', { text: '用企业微信登录。在 Alcove 加入组织、设备获批的成员可以进入，看到的项目和在 Alcove 里一样。' }),
    error && h('div', { class: 'alert', text: LOGIN_ERRORS[error] ?? '登录没有完成，请重试。' }),
    h('a', { class: 'btn primary', href, text: '用企业微信登录' }))))
}

function renderWho() {
  const who = $('who')
  who.replaceChildren(person(S.me.display_name), h('span', { class: 'name', text: S.me.display_name || S.me.user_id }),
    h('button', { class: 'btn quiet', text: '退出', onclick: async () => {
      await api('POST', '/v1/project/web/logout').catch(() => {})
      location.replace('/board/')
    } }))
  who.hidden = false
}

// ---------- the board ----------
function render() {
  renderSwitch()
  const main = $('main')
  if (!S.project) {
    main.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'box' },
      h('div', { class: 'emblem' }), h('h1', { text: '还没有项目' }),
      h('p', { text: '新建一个项目，加入成员，再把工作拆成 Issue 派给成员的 bot。' }),
      h('button', { class: 'btn primary', onclick: newProject, text: '新建项目' }))))
    closeDrawer(false)
    return
  }
  const issues = S.board.issues
  const open = issues.filter((i) => !finished(i)).length
  const review = issues.filter((i) => i.state === 'review').length
  const counts = Object.fromEntries(S.board.load.map((l) => [l.user_id, l.count]))
  const owner = S.project.role === 'owner'
  main.replaceChildren(
    h('div', { class: 'head' },
      h('div', { class: 'text' },
        h('h1', { text: S.project.name }),
        h('div', { class: 'row' }, chip([owner ? '我是负责人' : '成员']), S.board.repos.map((r) => chip([r.repo])),
          S.project.auto_merge && chip(['自动合并', 'done'])),
        h('p', { text: issues.length
          ? `${issues.length} 条 Issue，${open} 条还没结束${review ? `，${review} 条交付等评审` : ''}。`
          : '本项目暂无 Issue。新建一条，选好负责人和交付方式。' }),
        h('div', { class: 'team' }, S.board.members.map((m) => h('span', { class: 'mate' }, person(m.display_name || m.user_id),
          h('b', { text: m.display_name || m.user_id }), counts[m.user_id] ? chip([`${counts[m.user_id]} 项在手`, 'running']) : null)))),
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary', onclick: newIssue, text: '新建 Issue' }),
        owner && h('button', { class: 'btn', onclick: settings, text: '项目设置' }))),
    h('div', { class: 'lanes' }, LANES.map((lane) => {
      const items = issues.filter((i) => lane.states.includes(i.state) || (lane === LANES[0] && !STATES[i.state]))
      return h('section', { class: 'lane', tone: lane.tone, 'aria-label': lane.title },
        h('h2', {}, h('span', { class: 'dot' }), lane.title, h('span', { class: 'n', text: String(items.length) })),
        items.length ? items.map((i) => card(i, lane)) : h('p', { class: 'empty', text: lane.empty }))
    })))
  renderDrawer()
}

function card(issue, lane) {
  const who = name(issue.assignee)
  const kind = issue.repo || KINDS[issue.kind] || issue.kind
  return h('button', { class: 'card', tone: lane.tone, 'aria-current': S.issue?.id === issue.id ? 'true' : null,
    onclick: () => go(S.project.id, issue.id) },
    issue.state !== lane.plain && h('div', { class: 'row' }, stateChip(issue.state)),
    h('div', { class: 't', text: issue.title }),
    issue.anomaly && h('div', { class: 'note', style: { '--note': issue.state === 'blocked' ? 'var(--danger)' : 'var(--waiting)' }, text: issue.anomaly }),
    h('div', { class: 'foot' }, who ? [person(who), h('span', { text: who })] : h('span', { text: '未分派' }), h('span', { class: 'k', text: kind })))
}

function renderSwitch() {
  const sw = $('switch')
  if (S.projects.length < 1) return void (sw.hidden = true)
  const select = h('select', { 'aria-label': '切换项目', onchange: (e) => {
    if (e.target.value === '+') {
      e.target.value = S.project.id
      return newProject()
    }
    go(e.target.value)
  } }, S.projects.map((p) => h('option', { value: p.id, selected: p.id === S.project?.id, text: p.name })), h('option', { value: '+', text: '新建项目…' }))
  sw.replaceChildren(select)
  sw.hidden = false
}

// ---------- one Issue ----------
let shown = ''
function closeDrawer(navigate = true) {
  $('drawer').hidden = $('scrim').hidden = true
  shown = ''
  if (navigate && S.project) go(S.project.id)
}
$('scrim').addEventListener('click', () => closeDrawer())
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('drawer').hidden && !$('dialog').open) closeDrawer()
})

function renderDrawer() {
  const issue = S.issue
  if (!issue) return closeDrawer(false)
  const drawer = $('drawer')
  const deliveries = S.board.deliveries.filter((d) => d.issue_id === issue.id).sort((a, b) => b.round - a.round)
  const events = S.board.events.filter((e) => e.issue_id === issue.id).reverse()
  const key = JSON.stringify([issue, deliveries, events, S.diff, S.board.members])
  // Someone writing a comment or a review keeps it while the board refreshes underneath; their own change redraws it.
  const writing = !S.acted && [...drawer.querySelectorAll('textarea, input[type=text]')].some((el) => el.value.trim())
  if (key === shown || (writing && shown && JSON.parse(shown)[0].id === issue.id)) return
  const wasOpen = !drawer.hidden
  shown = key
  const latest = deliveries[0]
  const reviewable = latest && latest.kind !== 'code' && issue.state === 'review' && latest.state === 'open' &&
    (!latest.generation || latest.generation === issue.generation)
  const post = (action, body, done) => act(() => api('POST', `/v1/projects/${encodeURIComponent(S.project.id)}/issues/${encodeURIComponent(issue.id)}/${action}`, body), done)
  const anomalyTone = issue.state === 'blocked' ? 'danger' : 'waiting'

  drawer.replaceChildren(
    h('header', {},
      h('div', { class: 'text' },
        h('h2', { tabindex: '-1', text: issue.title }),
        h('div', { class: 'row' }, stateChip(issue.state), chip([(KINDS[issue.kind] ?? issue.kind) + '交付']),
          issue.review && chip(['需要评审']), issue.repo && chip([issue.repo]), issue.ticket_id && chip(['Ticket ' + issue.ticket_id])),
        h('div', { class: 'row help' }, person(name(issue.assignee) || '?'),
          issue.assignee ? `${name(issue.assignee)}负责，${name(issue.creator)}创建` : `未分派，${name(issue.creator)}创建`)),
      h('button', { class: 'btn quiet', 'aria-label': '关闭', onclick: () => closeDrawer(), text: '关闭' })),
    h('div', { class: 'body' },
      issue.anomaly && h('div', { class: 'callout', tone: anomalyTone, text: issue.anomaly }),
      issue.body && h('section', {}, h('h3', { text: '要做什么' }), h('p', { class: 'prose', text: issue.body })),
      reviewable && reviewBox(latest, post),
      h('section', {}, h('h3', { text: '交付' }),
        deliveries.length ? deliveries.map((d) => round(d, d === latest)) : h('p', { class: 'help', text: '负责人提交交付后，每一轮都会出现在这里。' })),
      S.diff && diffView(),
      events.length > 0 && h('section', {}, h('h3', {}, '经过', h('span', { class: 'help', text: events.length + ' 条记录' })),
        h('ol', { class: 'timeline' }, events.map(step))),
      !finished(issue) && actions(issue, post)))
  drawer.hidden = $('scrim').hidden = false
  if (!wasOpen) drawer.querySelector('h2')?.focus()
}

function reviewBox(delivery, post) {
  const form = h('form', { class: 'act review', onsubmit: (e) => e.preventDefault() },
    h('h4', { text: `评审第 ${delivery.round} 轮交付` }),
    h('textarea', { name: 'text', rows: 3, placeholder: '要求修改时写清楚改哪里', 'aria-label': '评审意见' }),
    h('div', { class: 'row end' },
      h('button', { class: 'btn danger', type: 'button', text: '拒绝', onclick: () => review('reject') }),
      h('button', { class: 'btn', type: 'button', text: '要求修改', onclick: () => review('changes_requested') }),
      h('button', { class: 'btn primary', type: 'button', text: '批准', onclick: () => review('approve') })))
  const review = (action) => {
    const text = value(form, 'text')
    if (action === 'changes_requested' && !text) return toast('请写下要修改的地方', 'danger')
    post('reviews', { delivery_id: delivery.id, action, text }, { approve: '已批准', changes_requested: '已要求修改', reject: '已拒绝' }[action])
  }
  return form
}

function round(d, latest) {
  const ref = d.reference ?? {}
  const content = []
  if (d.kind === 'answer') {
    if (ref.text) content.push(h('p', { class: 'prose', text: ref.text }))
    if (ref.sources?.length) content.push(h('div', { class: 'help', text: '来源' }), h('ul', { class: 'paths' }, ref.sources.map((s) => h('li', { text: s }))))
  } else if (d.kind === 'file') {
    if (ref.note) content.push(h('p', { class: 'prose', text: ref.note }))
    if (ref.paths?.length) content.push(h('ul', { class: 'paths' }, ref.paths.map((p) => h('li', { text: p }))))
  } else if (d.kind === 'code') {
    content.push(h('p', { class: 'prose', text: `${ref.repo ?? ''} 的 PR #${ref.pr ?? ''}，分支 ${ref.branch ?? ''}。代码在 Gitea 的 PR 里评审。` }))
  }
  const state = DELIVERY[d.state] ?? [d.state]
  const ci = d.kind === 'code' && chip(['CI ' + (d.ci || '等待状态'), { success: 'done', failure: 'danger', error: 'danger', pending: 'running' }[d.ci]])
  return h('article', { class: 'round' + (latest ? ' latest' : '') },
    h('div', { class: 'top' }, h('b', { text: `第 ${d.round} 轮` }), chip(state), ci,
      h('div', { class: 'row' },
        d.kind === 'file' && ref.proposal_id && h('button', { class: 'btn', text: S.diff?.delivery === d.id ? '收起差异' : '查看文件差异', onclick: () => toggleDiff(d) }),
        d.kind === 'code' && /^https?:\/\//.test(ref.url ?? '') && h('a', { class: 'btn primary', href: ref.url, target: '_blank', rel: 'noopener noreferrer', text: '在 Gitea 打开 PR' }))),
    content.length > 0 && h('div', { class: 'content' }, content))
}

async function toggleDiff(d) {
  if (S.diff?.delivery === d.id) {
    S.diff = null
    return renderDrawer()
  }
  try {
    const data = await api('GET', `/v1/projects/${encodeURIComponent(S.project.id)}/deliveries/${encodeURIComponent(d.id)}/diff`)
    S.diff = { delivery: d.id, data }
    renderDrawer()
  } catch (e) {
    toast(e.message, 'danger')
  }
}

function diffView() {
  const { delivery, data } = S.diff
  const file = (path, side) => `/v1/projects/${encodeURIComponent(S.project.id)}/deliveries/${encodeURIComponent(delivery)}/file?` +
    new URLSearchParams({ path, side })
  const changes = { added: ['新增', 'done'], modified: ['修改', 'waiting'], deleted: ['删除', 'danger'] }
  return h('section', {},
    h('h3', { text: `文件差异：基线版本 ${data.parent}，${data.files.length} 个文件有变化${data.revision != null ? `，已写回版本 ${data.revision}` : ''}` }),
    data.files.map((f) => h('div', { class: 'file' },
      h('div', { class: 'top' }, h('span', { text: f.path }), chip(changes[f.change] ?? [f.change]),
        h('div', { class: 'row' },
          f.before && h('a', { class: 'btn', href: file(f.path, 'before'), download: '', text: '下载交付前' }),
          f.after && h('a', { class: 'btn', href: file(f.path, 'after'), download: '', text: '下载交付后' }))),
      f.lines?.length > 0 && h('pre', {}, f.lines.map((l) => h('span', { class: l.op, text: ({ add: '+ ', remove: '- ' }[l.op] ?? '  ') + String(l.line).replace(/\n$/, '') }))))))
}

function step(ev) {
  let detail = {}
  try { detail = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail ?? {} } catch {}
  const text = [detail.assignee && '交给 ' + name(detail.assignee), detail.text, detail.reason].filter(Boolean).join('\n')
  return h('li', { tone: EVENT_TONES[ev.event] },
    h('span', { class: 'pin' }),
    h('div', {},
      h('div', { class: 'what' }, h('b', { text: `${name(ev.actor)} ${EVENTS[ev.event] ?? ev.event}` }), ev.state && chip([STATES[ev.state]?.[0] ?? ev.state]),
        h('time', { datetime: ev.at, text: when(ev.at) })),
      text && h('p', { text })))
}

function actions(issue, post) {
  const comment = h('form', { class: 'act', onsubmit: async (e) => {
    e.preventDefault()
    const text = value(comment, 'text')
    if (!text) return toast('先写下评论', 'danger')
    await post('comments', { text }, '评论已提交')
  } },
    h('h4', { text: '评论' }),
    h('textarea', { name: 'text', rows: 3, placeholder: '补充要求，或回答负责人的问题', 'aria-label': '评论内容' }),
    h('div', { class: 'row end' }, h('button', { class: 'btn primary', text: '提交评论' })))
  const assign = issue.state === 'proposed'
    ? h('div', { class: 'act' }, h('h4', { text: '确认提议' }), h('p', { class: 'help', text: '确认后这条提议分派给负责人开始执行。' }),
      h('div', { class: 'row end' }, h('button', { class: 'btn primary', text: '确认提议并分派', onclick: () => post('confirm', {}, '提议已确认') })))
    : h('form', { class: 'act', onsubmit: (e) => {
      e.preventDefault()
      post('assign', { assignee: value(assign, 'assignee') }, '负责人已更新')
    } }, h('h4', { text: '改派' }),
    h('div', { class: 'row' },
      h('select', { name: 'assignee', 'aria-label': '负责人', style: { flex: '1' } }, S.board.members.map((m) =>
        h('option', { value: m.user_id, selected: m.user_id === issue.assignee, text: m.display_name || m.user_id }))),
      h('button', { class: 'btn', text: '改派' })))
  const close = h('form', { class: 'act', onsubmit: (e) => {
    e.preventDefault()
    const reason = value(close, 'reason')
    if (!reason) return toast('请写下关闭原因', 'danger')
    post('close', { reason }, 'Issue 已关闭')
  } }, h('textarea', { name: 'reason', rows: 2, placeholder: '关闭原因，比如：需求取消', 'aria-label': '关闭原因' }),
  h('div', { class: 'row end' }, h('button', { class: 'btn danger', text: '关闭 Issue' })))
  return h('section', {}, h('h3', { text: '下一步' }), comment, assign,
    h('details', { class: 'more' }, h('summary', { text: '关闭这条 Issue…' }), close))
}

// ---------- dialogs ----------
function dialog(title, body, submit, label) {
  const d = $('dialog')
  const form = h('form', { method: 'dialog', onsubmit: async (e) => {
    e.preventDefault()
    if (await submit(form)) d.close()
  } }, h('h2', { text: title }), body,
  h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', text: '取消', onclick: () => d.close() }),
    label && h('button', { class: 'btn primary', text: label })))
  d.replaceChildren(form)
  d.showModal()
  form.querySelector('input, textarea, select')?.focus()
  return form
}
const field = (label, control, help) => h('label', { class: 'field' }, label, control, help && h('small', { text: help }))

function newProject() {
  dialog('新建项目', field('项目名称', h('input', { type: 'text', name: 'name', required: true, maxlength: 200, placeholder: '比如：官网改版' })),
    async (form) => {
      let created
      const ok = await act(async () => {
        created = await api('POST', '/v1/projects', { name: value(form, 'name') })
      }, '项目已新建')
      if (ok && created) go(created.id)
      return ok
    }, '新建项目')
}

function newIssue() {
  const repos = S.board.repos
  const form = dialog('新建 Issue', [
    field('标题', h('input', { type: 'text', name: 'title', required: true, maxlength: 300, placeholder: '一句话说清要做什么' })),
    field('说明', h('textarea', { name: 'body', rows: 4, placeholder: '背景、要求和验收标准' })),
    h('div', { class: 'two' },
      field('负责人', h('select', { name: 'assignee', required: true }, h('option', { value: '', text: '选择成员' }),
        S.board.members.map((m) => h('option', { value: m.user_id, text: m.display_name || m.user_id })))),
      field('交付方式', h('select', { name: 'kind', onchange: () => sync() },
        Object.entries(KINDS).filter(([k]) => k !== 'code' || repos.length).map(([k, v]) => h('option', { value: k, text: v }))))),
    repos.length > 0 && field('Gitea 仓库', h('select', { name: 'repo' }, repos.map((r) => h('option', { value: r.repo, text: r.repo + (r.reviewer ? '，评审人 ' + r.reviewer : '') })))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'review', checked: true }), '交付后需要评审'),
    field('决策 ID（可选）', h('input', { type: 'text', name: 'decision_id' }), '填写总 Bot 给出的决策 ID 时，先建成待确认提议，确认后再分派。')
  ], async (f) => {
    const kind = value(f, 'kind')
    const body = { title: value(f, 'title'), body: value(f, 'body'), assignee: value(f, 'assignee'), kind, review: kind === 'code' || f.elements.review.checked }
    if (kind === 'code') body.repo = value(f, 'repo')
    if (value(f, 'decision_id')) body.decision_id = value(f, 'decision_id')
    return act(() => api('POST', `/v1/projects/${encodeURIComponent(S.project.id)}/issues`, body), body.decision_id ? '提议已创建，等待确认' : 'Issue 已新建')
  }, '创建')
  const sync = () => {
    const code = value(form, 'kind') === 'code'
    if (form.elements.repo) form.elements.repo.closest('label').hidden = !code
    form.elements.review.disabled = code
    if (code) form.elements.review.checked = true
  }
  sync()
}

function settings() {
  const base = '/v1/projects/' + encodeURIComponent(S.project.id)
  const members = S.board.members.filter((m) => m.role === 'member')
  const d = $('dialog')
  const done = async (fn, text) => {
    if (await act(fn, text)) settings()
  }
  const add = h('form', { class: 'row', onsubmit: (e) => {
    e.preventDefault()
    done(() => api('POST', base + '/members', { user_id: value(add, 'user_id') }), '成员已添加')
  } }, h('input', { type: 'text', name: 'user_id', required: true, placeholder: '组织成员 ID，比如 zhangsan', 'aria-label': '组织成员 ID', style: { flex: '1' } }),
  h('button', { class: 'btn', text: '添加成员' }))
  const repo = h('form', { onsubmit: (e) => {
    e.preventDefault()
    const body = { owner: value(repo, 'owner'), repo: value(repo, 'repo') }
    if (value(repo, 'reviewer')) body.reviewer = value(repo, 'reviewer')
    done(() => api('POST', base + '/repos', body), 'Gitea 仓库已绑定')
  } }, h('div', { class: 'two' }, field('所有者', h('input', { type: 'text', name: 'owner', required: true })), field('仓库名称', h('input', { type: 'text', name: 'repo', required: true }))),
  h('div', { class: 'row', style: { marginTop: '10px' } }, h('input', { type: 'text', name: 'reviewer', placeholder: '评审人 Gitea 用户名（可选）', 'aria-label': '评审人', style: { flex: '1' } }), h('button', { class: 'btn', text: '绑定仓库' })))
  const merge = h('input', { type: 'checkbox', checked: S.project.auto_merge, onchange: () =>
    done(() => api('PATCH', base, { auto_merge: merge.checked }), '自动合并设置已保存') })
  d.replaceChildren(h('div', { class: 'sheet' },
    h('h2', { text: '项目设置' }),
    h('h3', { text: '成员' }),
    h('ul', { class: 'plain people' }, S.board.members.map((m) => h('li', {}, person(m.display_name || m.user_id, 'lg'),
      h('div', { class: 'who2' }, h('b', { text: m.display_name || m.user_id }), h('span', { text: (m.role === 'owner' ? '负责人，' : '成员，') + m.user_id })),
      m.role === 'member' && h('button', { class: 'btn quiet danger', type: 'button', text: '移除',
        onclick: () => done(() => api('DELETE', base + '/members/' + encodeURIComponent(m.user_id)), '成员已移除') })))),
    add,
    members.length === 0 && h('p', { class: 'help', text: '项目里还只有你。添加组织成员后可以把 Issue 派给他们。' }),
    h('hr'),
    h('h3', { text: '代码仓库' }),
    h('p', { class: 'help', text: '绑定后可以新建代码类 Issue，交付以 PR 提交、在 Gitea 评审。' }),
    repo,
    h('label', { class: 'check' }, merge, '评审通过后自动合并（受组织策略与分支保护限制）'),
    h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', text: '完成', onclick: () => d.close() }))))
  if (!d.open) d.showModal()
}

start().catch(fail)
