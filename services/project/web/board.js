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
  proposed: ['待确认提议', 'running'], pending: ['待分派'], assigned: ['已分派', 'running'], running: ['进行中', 'running'],
  waiting: ['等人回复', 'waiting'], blocked: ['受阻', 'danger'], review: ['待评审', 'waiting'],
  completed: ['已完成', 'done'], closed: ['已关闭']
}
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
// What waits on a person, most urgent first, and what to do about it.
const NEEDS = {
  blocked: { rank: 0, why: '受阻，需要有人解决', go: '查看' },
  review: { rank: 1, why: '交付等评审', go: '去评审' },
  waiting: { rank: 2, why: '负责人在等回复', go: '去回复' },
  proposed: { rank: 3, why: '总 Bot 的提议，等确认后分派', go: '确认' }
}
const ACTIVE = { pending: 0, assigned: 1, running: 1 }

const chip = ([label, tone] = []) => label && h('span', { class: 'chip', tone, text: label })
const stateChip = (s) => chip(STATES[s] ?? [s])
const person = (name, cls = '') => h('span', { class: 'person ' + cls, 'aria-hidden': 'true', text: [...(name || '?')][0].toUpperCase() })
const when = (at) => {
  const d = new Date(at)
  return isNaN(d) ? at : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const finished = (issue) => issue.state === 'closed' || issue.state === 'completed'
const latestRound = (issue) => S.board.deliveries.filter((d) => d.issue_id === issue.id).sort((a, b) => b.round - a.round)[0]

// ---------- state ----------
// q, scope and who narrow the board; shown is how many rows each part shows before 「再显示」.
const LIMITS = { needs: 8, todo: 8, doing: 8, done: 20 }
const S = { me: null, projects: [], project: null, board: null, issue: null, diff: null, who: null, q: '', scope: 'all', need: null,
  shown: { ...LIMITS }, busy: false, acted: false, open: {}, loaded: '' }
const route = () => {
  const m = /^#\/p\/([^/]+)(?:\/i\/([^/]+))?/.exec(location.hash)
  return { project: m && decodeURIComponent(m[1]), issue: m && m[2] && decodeURIComponent(m[2]) }
}
const href = (project, issue) => (project ? '#/p/' + encodeURIComponent(project) + (issue ? '/i/' + encodeURIComponent(issue) : '') : '#')
const go = (project, issue) => (location.hash = href(project, issue))
const name = (id) => S.board?.members.find((m) => m.user_id === id)?.display_name || id || ''
const base = () => '/v1/projects/' + encodeURIComponent(S.project.id)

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

/** Runs a change, then reloads; done is what the toast says. */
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
  const project = S.projects.find((p) => p.id === wanted.project) ?? S.projects[0] ?? null
  if (project?.id !== S.project?.id) Object.assign(S, { who: null, q: '', scope: 'all', need: null, shown: { ...LIMITS } })
  S.project = project
  S.board = S.project ? await api('GET', base() + '/board') : null
  S.issue = S.board?.issues.find((i) => i.id === wanted.issue) ?? null
  if (S.diff && (!S.issue || !S.board.deliveries.some((d) => d.id === S.diff.delivery && d.issue_id === S.issue.id))) S.diff = null
  // The periodic reload redraws only when something changed, so a long board keeps its place and the search its caret.
  const key = JSON.stringify([S.projects, S.board, location.hash])
  if (key === S.loaded && !S.acted) return
  S.loaded = key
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
  await load()
  addEventListener('hashchange', () => {
    S.diff = null
    scrollTo(0, 0)
    load().catch(fail)
  })
  setInterval(() => {
    if (document.visibilityState === 'visible' && !S.busy && !$('dialog').open) load().catch((e) => e instanceof Unauthorized && signIn(e.message))
  }, 8000)
}

function fail(e) {
  if (e instanceof Unauthorized) return signIn(e.message)
  $('main').replaceChildren(empty('看板没有打开', e.message, h('button', { class: 'btn', onclick: () => location.reload(), text: '重新加载' })))
}

// ---------- sign-in ----------
function signIn(login, error) {
  $('bar').hidden = true
  const back = '/board/' + location.hash
  const to = (login || '/v1/access/web/login') + '?return=' + encodeURIComponent(back)
  $('main').replaceChildren(empty('登录项目看板', '用企业微信登录。在 Alcove 加入组织、设备获批的成员可以进入，看到的项目和在 Alcove 里一样。',
    [error && h('div', { class: 'alert', text: LOGIN_ERRORS[error] ?? '登录没有完成，请重试。' }),
      h('a', { class: 'btn primary', href: to, text: '用企业微信登录' })]))
}

// ---------- the line every Issue travels ----------
const STAGES = ['提议', '分派', '执行', '交付', '评审', '完成']
/** Whose move it is, as the color of the stop the Issue is at. */
const TONE = { proposed: 'human', pending: 'idle', assigned: 'bot', running: 'bot', waiting: 'human', blocked: 'stuck', review: 'human', completed: 'done', closed: 'idle' }
const STOP = { proposed: 0, pending: 1, assigned: 1, running: 2, waiting: 2, blocked: 2, review: 4, completed: 5 }

function position(issue) {
  const rounds = S.board.deliveries.filter((d) => d.issue_id === issue.id).length
  const back = S.board.events.filter((e) => e.issue_id === issue.id && e.event === 'changes_requested').length
  const stop = STOP[issue.state] ?? (rounds ? 3 : 1)
  return { stop, rounds, back, proposed: !!issue.decision_id || issue.state === 'proposed' }
}

/** When the Issue first reached each stop, from its timeline. */
function reached(issue) {
  const at = {}
  const stopOf = { proposed: 0, created: 1, confirmed: 1, assigned: 1, reassigned: 1, running: 2, delivery: 3, approved: 4, changes_requested: 4, rejected: 4, merged: 5 }
  for (const e of S.board.events.filter((e) => e.issue_id === issue.id)) {
    const i = stopOf[e.event]
    if (i !== undefined && !at[i]) at[i] = e.at
    if (e.event === 'delivery') at[3] = e.at
  }
  if (issue.state === 'completed') at[5] ??= issue.updated_at
  return at
}

function track(issue, big = false) {
  const p = position(issue)
  const dates = big ? reached(issue) : {}
  const tone = TONE[issue.state] ?? 'idle'
  const note = (i) => (i === 3 && p.rounds ? `${p.rounds} 轮` : i === 2 && p.back ? `退回 ${p.back} 次` : '')
  return h('ol', { class: 'track' + (big ? ' big' : ''), tone, 'aria-label': `走到「${STAGES[p.stop]}」：${STATES[issue.state]?.[0] ?? issue.state}` },
    STAGES.map((stage, i) => h('li', {
      class: [i < p.stop ? 'past' : i === p.stop ? 'now' : 'next', i === 0 && !p.proposed ? 'skip' : '', i === p.stop && issue.state === 'closed' ? 'closed' : ''].join(' ')
    },
    h('span', { class: 'stop' }),
    big && h('span', { class: 'name', text: stage }),
    big && h('span', { class: 'date', text: dates[i] ? when(dates[i]) : i === p.stop ? STATES[issue.state]?.[0] ?? '' : '' }),
    note(i) && h('span', { class: 'mark-n', text: note(i) }))))
}

// ---------- the bar: the mark, the projects, the people, me ----------
function renderBar() {
  const bar = $('bar')
  const waiting = S.board ? S.board.issues.filter((i) => NEEDS[i.state]).length : 0
  bar.replaceChildren(h('div', { class: 'wrap' },
    h('div', { class: 'mark' }, h('i', { 'aria-hidden': 'true' }), '项目看板'),
    h('nav', { class: 'projects', 'aria-label': '项目' },
      S.projects.map((p) => h('button', { 'aria-current': p.id === S.project?.id ? 'true' : null, onclick: () => go(p.id) },
        p.name, p.id === S.project?.id && waiting > 0 && h('span', { class: 'count', title: waiting + ' 条轮到人', text: String(waiting) }))),
      h('button', { class: 'add', onclick: newProject, text: '新建项目' })),
    S.board && h('div', { class: 'people-filter', role: 'group', 'aria-label': '只看某人负责的' }, S.board.members.map((m) => {
      const label = m.display_name || m.user_id
      const b = person(label)
      return h('button', { class: 'person', 'aria-pressed': S.who === m.user_id ? 'true' : 'false', title: '只看' + label + '负责的',
        onclick: () => { S.who = S.who === m.user_id ? null : m.user_id; S.shown = { ...LIMITS }; render() } }, b.textContent)
    })),
    h('div', { class: 'me' }, person(S.me.display_name), h('span', { class: 'name', text: S.me.display_name || S.me.user_id }),
      h('button', { text: '退出', onclick: async () => {
        await api('POST', '/v1/project/web/logout').catch(() => {})
        location.replace('/board/')
      } }))))
  bar.hidden = false
}

// ---------- the project page ----------
function render() {
  const focus = document.activeElement?.id
  const caret = focus && document.activeElement.selectionStart
  draw()
  const el = focus && $(focus)
  if (el) {
    el.focus()
    if (caret != null) el.setSelectionRange(caret, caret)
  }
}

const updated = (i) => i.updated_at || i.created_at || ''
const newest = (a, b) => updated(b).localeCompare(updated(a))
/** What the search, the scope and the chosen member leave of the board. */
function narrowed() {
  const q = S.q.trim().toLowerCase()
  return S.board.issues.filter((i) =>
    (!S.who || i.assignee === S.who) &&
    (S.scope !== 'mine' || i.assignee === S.me.user_id) &&
    (S.scope !== 'created' || i.creator === S.me.user_id) &&
    (!q || [i.title, i.body, name(i.assignee), i.assignee, i.repo].some((t) => (t ?? '').toLowerCase().includes(q))))
}
/** The first rows of a group, and a 「再显示」 for the rest. */
function capped(part, items, draw) {
  const shown = items.slice(0, S.shown[part])
  const rest = items.length - shown.length
  return [shown.map(draw), rest > 0 && h('div', { class: 'more-rows' }, h('button', { class: 'btn quiet small',
    onclick: () => { S.shown[part] += LIMITS[part] * 3; render() }, text: `再显示 ${Math.min(rest, LIMITS[part] * 3)} 条，还有 ${rest} 条` }))]
}

function draw() {
  renderBar()
  const main = $('main')
  if (!S.project) {
    return main.replaceChildren(empty('还没有项目', '新建一个项目，加入成员，再把工作拆成 Issue 派给成员的 bot。',
      h('button', { class: 'btn primary', onclick: newProject, text: '新建项目' })))
  }
  if (S.issue) return renderIssue()
  delete main.dataset.issue
  const issues = narrowed().sort(newest)
  const waiting = issues.filter((i) => NEEDS[i.state]).sort((a, b) => NEEDS[a.state].rank - NEEDS[b.state].rank)
  const kinds = Object.keys(NEEDS).map((k) => [k, waiting.filter((i) => i.state === k).length]).filter(([, n]) => n)
  if (!kinds.some(([k]) => k === S.need)) S.need = null
  const needs = waiting.filter((i) => !S.need || i.state === S.need)
  const active = issues.filter((i) => !NEEDS[i.state] && !finished(i))
  const done = issues.filter(finished)
  const narrowing = S.q.trim() || S.scope !== 'all' || S.who
  const owner = S.project.role === 'owner'
  const total = S.board.issues.length
  main.replaceChildren(h('div', { class: 'wrap' },
    h('div', { class: 'head' },
      h('div', { class: 'text' },
        h('h1', { text: S.project.name }),
        h('p', { text: total
          ? `${narrowing ? `找到 ${issues.length} 条，共 ${total} 条` : `${total} 条 Issue`}。${waiting.length} 条轮到人，${active.length} 条在 bot 手上，${done.length} 条已结束。`
          : '本项目暂无 Issue。新建一条，选好负责人和交付方式。' })),
      h('div', { class: 'actions' },
        h('button', { class: 'btn', onclick: settings, text: owner ? '项目设置' : '成员' }),
        h('button', { class: 'btn primary', onclick: newIssue, text: '新建 Issue' }))),
    total > 0 && h('div', { class: 'tools' },
      h('input', { id: 'q', type: 'search', class: 'search', value: S.q, placeholder: '搜索标题、说明或负责人（按 / 开始）', 'aria-label': '搜索 Issue',
        oninput: (e) => { S.q = e.target.value; S.shown = { ...LIMITS }; render() } }),
      h('div', { class: 'seg', role: 'group', 'aria-label': '范围' }, [['all', '全部'], ['mine', '我负责的'], ['created', '我创建的']].map(([k, label]) =>
        h('button', { 'aria-pressed': S.scope === k ? 'true' : 'false', onclick: () => { S.scope = k; S.shown = { ...LIMITS }; render() }, text: label }))),
      S.who && h('span', { class: 'who' }, '只看' + name(S.who) + '负责的',
        h('button', { class: 'btn quiet small', onclick: () => { S.who = null; render() }, text: '看全部' }))),
    total > 0 && h('div', { class: 'flow' },
      h('div', { class: 'stages', 'aria-hidden': 'true' }, h('span', { text: 'Issue' }), h('ol', {}, STAGES.map((s) => h('li', { text: s }))), h('span', { text: '负责人' }), h('span')),
      group('human', '轮到人', waiting.length, '评审交付、回复负责人、处理受阻、确认提议',
        kinds.length > 1 && h('div', { class: 'seg', role: 'group', 'aria-label': '只看一种' }, kinds.map(([k, n]) => h('button', {
          'aria-pressed': S.need === k ? 'true' : 'false', onclick: () => { S.need = S.need === k ? null : k; S.shown.needs = LIMITS.needs; render() },
          text: `${STATES[k][0]} ${n}` })))),
      needs.length ? capped('needs', needs, row) : h('p', { class: 'empty-row', text: narrowing ? '没有符合条件的事项轮到人。' : '现在没有轮到人的事。' }),
      group('bot', '在 bot 手上', active.length, '待分派、已分派和执行中的'),
      active.length ? capped('doing', active, row) : h('p', { class: 'empty-row', text: 'bot 手上没有工作。' }),
      done.length > 0 && group('done', '已结束', done.length, '',
        h('button', { class: 'btn quiet small', onclick: () => { S.open.done = !S.open.done; render() }, text: S.open.done ? '收起' : '展开' })),
      S.open.done && capped('done', done, row))))
}

function empty(title, text, action) {
  return h('div', { class: 'center' }, h('div', { class: 'box' },
    h('div', { class: 'line', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')), h('h1', { text: title }), h('p', { text }), action))
}

function group(tone, title, n, about, extra) {
  return h('div', { class: 'group', tone }, h('h2', { text: title }), h('span', { class: 'n', text: String(n) }), about && h('p', { text: about }), extra)
}

function row(issue) {
  const need = NEEDS[issue.state]
  const latest = issue.state === 'review' && latestRound(issue)
  const why = issue.anomaly || (latest ? `第 ${latest.round} 轮${KINDS[latest.kind] ?? ''}交付等评审` : need?.why)
  const open = () => go(S.project.id, issue.id)
  const confirm = (e) => {
    e.stopPropagation()
    act(() => api('POST', `${base()}/issues/${encodeURIComponent(issue.id)}/confirm`, {}), '提议已确认')
  }
  const who = name(issue.assignee)
  return h('div', { class: 'issue-row' + (finished(issue) ? ' done' : ''), tone: TONE[issue.state], role: 'link', tabindex: '0', onclick: open,
    onkeydown: (e) => e.key === 'Enter' && open() },
  h('div', { class: 'what' }, h('span', { class: 't', text: issue.title }),
    h('span', { class: 'sub' }, stateChip(issue.state), why && h('span', { class: 'note', text: why }), h('span', { text: issue.repo || KINDS[issue.kind] || issue.kind }))),
  track(issue),
  h('div', { class: 'owner' }, who ? [person(who), h('span', { text: who })] : h('span', { text: '还没分派' })),
  h('div', { class: 'next' }, need && (issue.state === 'proposed'
    ? h('button', { class: 'btn nudge small', onclick: confirm, text: '确认并分派' })
    : h('a', { class: 'btn nudge small', href: href(S.project.id, issue.id), onclick: (e) => e.stopPropagation(), text: need.go }))))
}

addEventListener('keydown', (e) => {
  if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && $('q')) {
    e.preventDefault()
    $('q').focus()
  }
})

// ---------- one Issue ----------
let shown = ''
function renderIssue() {
  const issue = S.issue
  const main = $('main')
  const deliveries = S.board.deliveries.filter((d) => d.issue_id === issue.id).sort((a, b) => b.round - a.round)
  const events = S.board.events.filter((e) => e.issue_id === issue.id).reverse()
  const key = JSON.stringify([issue, deliveries, events, S.diff, S.board.members])
  // Someone writing a comment or a review keeps it while the page refreshes underneath; their own change redraws it.
  const writing = !S.acted && [...main.querySelectorAll('textarea, input[type=text]')].some((el) => el.value.trim())
  const same = main.dataset.issue === issue.id
  if (same && (key === shown || writing)) return
  shown = key
  main.dataset.issue = issue.id
  const latest = deliveries[0]
  const reviewable = latest && latest.kind !== 'code' && issue.state === 'review' && latest.state === 'open' &&
    (!latest.generation || latest.generation === issue.generation)
  const post = (action, body, done) => act(() => api('POST', `${base()}/issues/${encodeURIComponent(issue.id)}/${action}`, body), done)
  const need = NEEDS[issue.state]
  const whose = need ? '轮到人' : finished(issue) ? '已结束' : issue.state === 'pending' ? '等分派' : '在 bot 手上'
  const why = issue.anomaly || (issue.state === 'review' && latest ? `第 ${latest.round} 轮${KINDS[latest.kind] ?? ''}交付等评审` : need?.why ??
    { pending: '还没交给任何人的 bot', assigned: '已分派，等 bot 接手', running: name(issue.assignee) + '的 bot 正在做', completed: '交付已批准或已合并', closed: '已关闭，不再继续' }[issue.state])
  main.replaceChildren(h('div', { class: 'wrap issue' },
    h('div', { class: 'issue-head' },
      h('a', { class: 'crumb', href: href(S.project.id), text: S.project.name }),
      h('h1', { tabindex: '-1', text: issue.title }),
      h('div', { class: 'row' }, stateChip(issue.state), chip([(KINDS[issue.kind] ?? issue.kind) + '交付']),
        issue.review && chip(['需要评审']), issue.repo && chip([issue.repo]), issue.ticket_id && chip(['Ticket ' + issue.ticket_id])),
      h('div', { class: 'by' }, person(name(issue.assignee) || '?'),
        issue.assignee ? `${name(issue.assignee)}负责，${name(issue.creator)}创建` : `还没分派，${name(issue.creator)}创建`)),
    track(issue, true),
    h('div', { class: 'now-line', tone: TONE[issue.state] }, h('b', { text: whose }), why),
    h('div', { class: 'split' },
      h('div', { class: 'content' },
        issue.body && h('section', {}, h('h2', { text: '要做什么' }), h('p', { class: 'prose', text: issue.body })),
        h('section', {}, h('h2', {}, '交付', h('span', { class: 'n', text: deliveries.length ? deliveries.length + ' 轮' : '' })),
          deliveries.length ? deliveries.map((d) => round(d, d === latest)) : h('p', { class: 'help', text: '负责人提交交付后，每一轮都会出现在这里，最新的在最上面。' })),
        S.diff && diffView(),
        events.length > 0 && h('section', {}, h('h2', {}, '经过', h('span', { class: 'n', text: events.length + ' 条记录' })),
          h('ol', { class: 'timeline' }, events.map(step)))),
      h('aside', { class: 'side-col' }, reviewable && reviewBox(latest, post), !finished(issue) && actions(issue, post),
        finished(issue) && h('div', { class: 'act' }, h('h3', { text: STATES[issue.state][0] }), h('p', { class: 'help', text: '这条 Issue 已经结束，不能再改动。' }))))))
  if (!same) main.querySelector('h1')?.focus()
}

function reviewBox(delivery, post) {
  const form = h('form', { class: 'act review', onsubmit: (e) => e.preventDefault() },
    h('h3', { text: `评审第 ${delivery.round} 轮交付` }),
    h('textarea', { name: 'text', rows: 4, placeholder: '要求修改时写清楚改哪里', 'aria-label': '评审意见' }),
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
  const body = []
  if (d.kind === 'answer') {
    if (ref.text) body.push(h('p', { class: 'prose', text: ref.text }))
    if (ref.sources?.length) body.push(h('div', { class: 'help', text: '来源' }), h('ul', { class: 'paths' }, ref.sources.map((s) => h('li', { text: s }))))
  } else if (d.kind === 'file') {
    if (ref.note) body.push(h('p', { class: 'prose', text: ref.note }))
    if (ref.paths?.length) body.push(h('ul', { class: 'paths' }, ref.paths.map((p) => h('li', { text: p }))))
  } else if (d.kind === 'code') {
    body.push(h('p', { class: 'prose', text: `${ref.repo ?? ''} 的 PR #${ref.pr ?? ''}，分支 ${ref.branch ?? ''}。代码在 Gitea 的 PR 里评审。` }))
  }
  const ci = d.kind === 'code' && chip(['CI ' + (d.ci || '等待状态'), { success: 'done', failure: 'danger', error: 'danger', pending: 'running' }[d.ci]])
  return h('article', { class: 'round' + (latest ? ' latest' : ''), tone: latest ? TONE[S.issue?.state] : null },
    h('div', { class: 'top' }, h('b', { text: `第 ${d.round} 轮` }), chip(DELIVERY[d.state] ?? [d.state]), ci,
      h('div', { class: 'row' },
        d.kind === 'file' && ref.proposal_id && h('button', { class: 'btn small', text: S.diff?.delivery === d.id ? '收起差异' : '查看文件差异', onclick: () => toggleDiff(d) }),
        d.kind === 'code' && /^https?:\/\//.test(ref.url ?? '') && h('a', { class: 'btn small primary', href: ref.url, target: '_blank', rel: 'noopener noreferrer', text: '在 Gitea 打开 PR' }))),
    body.length > 0 && h('div', { class: 'body' }, body))
}

async function toggleDiff(d) {
  if (S.diff?.delivery === d.id) {
    S.diff = null
    return renderIssue()
  }
  try {
    S.diff = { delivery: d.id, data: await api('GET', `${base()}/deliveries/${encodeURIComponent(d.id)}/diff`) }
    renderIssue()
  } catch (e) {
    toast(e.message, 'danger')
  }
}

function diffView() {
  const { delivery, data } = S.diff
  const file = (path, side) => `${base()}/deliveries/${encodeURIComponent(delivery)}/file?` + new URLSearchParams({ path, side })
  const changes = { added: ['新增', 'done'], modified: ['修改', 'waiting'], deleted: ['删除', 'danger'] }
  return h('section', {},
    h('h2', {}, '文件差异', h('span', { class: 'n', text: `基线版本 ${data.parent}，${data.files.length} 个文件有变化${data.revision != null ? `，已写回版本 ${data.revision}` : ''}` })),
    data.files.map((f) => h('div', { class: 'file' },
      h('div', { class: 'top' }, h('span', { text: f.path }), chip(changes[f.change] ?? [f.change]),
        h('div', { class: 'row' },
          f.before && h('a', { class: 'btn small', href: file(f.path, 'before'), download: '', text: '下载交付前' }),
          f.after && h('a', { class: 'btn small', href: file(f.path, 'after'), download: '', text: '下载交付后' }))),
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
  const comment = h('form', { class: 'act', onsubmit: (e) => {
    e.preventDefault()
    const text = value(comment, 'text')
    if (!text) return toast('先写下评论', 'danger')
    post('comments', { text }, '评论已提交')
  } },
  h('h3', { text: issue.state === 'waiting' ? '回复负责人' : '评论' }),
  h('textarea', { name: 'text', rows: 3, placeholder: '补充要求，或回答负责人的问题', 'aria-label': '评论内容' }),
  h('div', { class: 'row end' }, h('button', { class: 'btn primary', text: '提交评论' })))
  const assign = issue.state === 'proposed'
    ? h('div', { class: 'act' }, h('h3', { text: '确认提议' }), h('p', { class: 'help', text: '确认后这条提议分派给负责人开始执行。' }),
      h('div', { class: 'row end' }, h('button', { class: 'btn primary', text: '确认并分派', onclick: () => post('confirm', {}, '提议已确认') })))
    : h('form', { class: 'act', onsubmit: (e) => {
      e.preventDefault()
      post('assign', { assignee: value(assign, 'assignee') }, '负责人已更新')
    } }, h('h3', { text: '负责人' }),
    h('div', { class: 'row' },
      h('select', { name: 'assignee', 'aria-label': '负责人', style: { flex: '1', width: 'auto' } }, S.board.members.map((m) =>
        h('option', { value: m.user_id, selected: m.user_id === issue.assignee, text: m.display_name || m.user_id }))),
      h('button', { class: 'btn', text: '改派' })))
  const close = h('form', { class: 'act', onsubmit: (e) => {
    e.preventDefault()
    const reason = value(close, 'reason')
    if (!reason) return toast('请写下关闭原因', 'danger')
    post('close', { reason }, 'Issue 已关闭')
  } }, h('input', { type: 'text', name: 'reason', placeholder: '关闭原因，比如：需求取消', 'aria-label': '关闭原因' }),
  h('div', { class: 'row end' }, h('button', { class: 'btn danger', text: '关闭 Issue' })))
  return [comment, assign, h('details', { class: 'more' }, h('summary', { text: '关闭这条 Issue…' }), close)]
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
  dialog('新建项目', field('项目名称', h('input', { type: 'text', name: 'name', required: true, maxlength: 200, placeholder: '比如：官网改版' }),
    '新建后你是负责人，可以加入成员、绑定 Gitea 仓库。'),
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
        S.board.members.map((m) => h('option', { value: m.user_id, selected: m.user_id === S.who, text: m.display_name || m.user_id })))),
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
    return act(() => api('POST', `${base()}/issues`, body), body.decision_id ? '提议已创建，等待确认' : 'Issue 已新建')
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
  const owner = S.project.role === 'owner'
  const d = $('dialog')
  const done = async (fn, text) => {
    if (await act(fn, text)) settings()
  }
  const add = owner && h('form', { class: 'row', onsubmit: (e) => {
    e.preventDefault()
    done(() => api('POST', base() + '/members', { user_id: value(add, 'user_id') }), '成员已添加')
  } }, h('input', { type: 'text', name: 'user_id', required: true, placeholder: '组织成员 ID，比如 zhangsan', 'aria-label': '组织成员 ID', style: { flex: '1', width: 'auto' } }),
  h('button', { class: 'btn', text: '添加成员' }))
  const repo = owner && h('form', { onsubmit: (e) => {
    e.preventDefault()
    const body = { owner: value(repo, 'owner'), repo: value(repo, 'repo') }
    if (value(repo, 'reviewer')) body.reviewer = value(repo, 'reviewer')
    done(() => api('POST', base() + '/repos', body), 'Gitea 仓库已绑定')
  } }, h('div', { class: 'two' }, field('所有者', h('input', { type: 'text', name: 'owner', required: true })), field('仓库名称', h('input', { type: 'text', name: 'repo', required: true }))),
  h('div', { class: 'row', style: { marginTop: '10px' } }, h('input', { type: 'text', name: 'reviewer', placeholder: '评审人 Gitea 用户名（可选）', 'aria-label': '评审人', style: { flex: '1', width: 'auto' } }), h('button', { class: 'btn', text: '绑定仓库' })))
  const merge = owner && h('input', { type: 'checkbox', checked: S.project.auto_merge, onchange: () =>
    done(() => api('PATCH', base(), { auto_merge: merge.checked }), '自动合并设置已保存') })
  d.replaceChildren(h('div', { class: 'sheet' },
    h('h2', { text: owner ? '项目设置' : '成员' }),
    h('h3', { text: '成员' }),
    h('ul', { class: 'people', style: { display: 'grid', gap: '10px' } }, S.board.members.map((m) => h('li', {}, person(m.display_name || m.user_id, 'lg'),
      h('div', { class: 'who' }, h('b', { text: m.display_name || m.user_id }), h('span', { text: (m.role === 'owner' ? '负责人，' : '成员，') + m.user_id })),
      owner && m.role === 'member' && h('button', { class: 'btn quiet danger', type: 'button', text: '移除',
        onclick: () => done(() => api('DELETE', base() + '/members/' + encodeURIComponent(m.user_id)), '成员已移除') })))),
    add,
    owner && [h('hr'), h('h3', { text: '代码仓库' }),
      h('p', { class: 'help', text: S.board.repos.length ? '已绑定：' + S.board.repos.map((r) => r.repo).join('、') + '。' : '绑定后可以新建代码类 Issue，交付以 PR 提交、在 Gitea 评审。' }),
      repo, h('label', { class: 'check' }, merge, '评审通过后自动合并（受组织策略与分支保护限制）')],
    h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', text: '完成', onclick: () => d.close() }))))
  if (!d.open) d.showModal()
}

start().catch(fail)
