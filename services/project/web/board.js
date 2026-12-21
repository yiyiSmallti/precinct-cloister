import { showReleases } from './releases.js'
import { showAgents } from './agents.js'
import { showKnowledge } from './knowledge.js'
import { showMembers } from './members.js'
import { showDevices } from './devices.js'
import { showSessions, showSession, issueSessions } from './sessions.js'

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
  awaiting: ['待确认', 'waiting'], waiting: ['等人回复', 'waiting'], blocked: ['受阻', 'danger'], review: ['待评审', 'waiting'],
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
  dispatch_notified: '已通知接收端', dispatch_deferred: '暂不开始', dispatch_confirmed: '本人确认开始', external_claimed: '接收端开始执行', external_report: '接收端回报',
  ci: 'CI 更新', ci_failed: 'CI 失败', delivery: '交付', assigned: '分派', running: '开始执行', waiting: '等人', blocked: '受阻',
  awaiting_start: '等待开工确认', returned: '退回待分派', unblocked: '解除阻塞', executors: '执行者小结', started: '开工',
  bot_review: '评审 bot 要求修改', bot_review_held: '评审 bot 意见（留给成员）', bot_review_clear: '评审 bot 未发现问题',
  review_ready: '待评审', ready_report: '交付说明'
}
const EVENT_TONES = {
  approved: 'done', merged: 'done', changes_requested: 'waiting', bot_review: 'waiting', bot_review_held: 'waiting', bot_review_clear: 'done', waiting: 'waiting', rejected: 'danger', ci_failed: 'danger',
  blocked: 'danger', withdrawn: 'danger', closed: 'danger', delivery: 'waiting', running: 'running', assigned: 'running', confirmed: 'running'
}
const LOGIN_ERRORS = {
  not_member: '此账号尚未取得看板访问权限，或该企业微信尚未绑定连廊账号。如你是组织成员，请先用 Gitea 登录后在左下角绑定企业微信。',
  expired: '登录链接已经过期，请重新登录。',
  wecom: '企业微信登录没有完成，请重试。'
}
const WECOM_BIND_ERRORS = {
  taken: '该企业微信账号已绑定到其他成员，无法重复绑定。',
  wecom: '企业微信授权没有完成，请重试。',
  expired: '绑定链接已过期，请重新发起绑定。',
  unauthorized: '登录状态已失效，请重新登录后再绑定。'
}
// What waits on a person, most urgent first, and what to do about it.
const NEEDS = {
  blocked: { rank: 0, why: '受阻，需要有人解决', go: '查看' },
  review: { rank: 1, why: '交付等评审', go: '去评审' },
  waiting: { rank: 3, why: '负责人在等回复', go: '去回复' },
  proposed: { rank: 4, why: '总 Bot 的提议，等确认后分派', go: '确认' },
  awaiting: { rank: 3, why: '派单等负责人确认开工', go: '去确认' }
}
function dispatchLabel(issue) {
  if (finished(issue)) return ''
  if (issue.dispatch_status === 'pending') return issue.dispatch_notified ? '已通知，等待本人确认' : '等待接收端查收'
  if (issue.dispatch_status === 'later') return '本人已暂缓'
  if (issue.dispatch_status === 'expired') return '确认已过期，需重新分派'
  if (issue.dispatch_status === 'accepted') return '本人已确认，等待 Agent 领取'
  return ''
}
function humanStep(issue) {
  if (['pending','later','expired'].includes(issue.dispatch_status))
    return {why: dispatchLabel(issue), go: '查看'}
  return NEEDS[issue.state]
}
const ACTIVE = { pending: 0, assigned: 1, awaiting: 1, running: 1 }

const chip = ([label, tone] = [], kind) => label && h('span', { class: 'chip', tone }, kind && mk(kind), label)
const stateChip = (s) => chip(STATES[s] ?? [s], STATE_MARK[s])
const when = (at) => {
  const d = new Date(at)
  return isNaN(d) ? at : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const finished = (issue) => issue.state === 'closed' || issue.state === 'completed'
const latestRound = (issue) => S.board.deliveries.filter((d) => d.issue_id === issue.id).sort((a, b) => b.round - a.round)[0]

// ---------- state ----------
// q, scope, who and attention narrow the board; view, group, lanes and open shape it; shown is how many cards a
// column shows before 「再显示」.
const FRESH = () => ({ who: null, q: '', scope: 'all', attention: false, shown: {}, lanes: {}, open: {} })
const S = { me: null, projects: [], project: null, board: null, issue: null, diff: null, view: 'board', group: 'none',
  ...FRESH(), busy: false, acted: false, loaded: '' }
// Pages beside the board, by their hash.
const PAGES = { '#/ci': 'ci', '#/releases': 'releases', '#/agents': 'agents', '#/knowledge': 'knowledge', '#/sessions': 'sessions', '#/sessions/mine': 'mine', '#/members': 'members', '#/devices': 'devices' }
/** The page beside the board a hash names, if any: one of PAGES, or one session (#/s/<id>). */
const pageOf = (hash) => PAGES[hash] ?? (/^#\/s\/[^/]+$/.test(hash) ? 'session'
  : /^#\/index-action\/[0-9a-f-]{36}$/.test(hash) ? 'index-action' : undefined)
const route = () => {
  const m = /^#\/p\/([^/]+)(?:\/i\/([^/]+))?/.exec(location.hash)
  return { project: m && decodeURIComponent(m[1]), issue: m && m[2] && decodeURIComponent(m[2]) }
}
const href = (project, issue) => (project ? '#/p/' + encodeURIComponent(project) + (issue ? '/i/' + encodeURIComponent(issue) : '') : '#')
const go = (project, issue) => (location.hash = href(project, issue))
const name = (id) => S.board?.members.find((m) => m.user_id === id)?.display_name || (id === S.me?.user_id && S.me.display_name) || id || ''
const base = () => '/v1/projects/' + encodeURIComponent(S.project.id)

class Unauthorized extends Error {
  constructor(login, provider, wecomLogin, wecomAutoProvision, wecomBotLogin, wecomBotName) {
    super(login)
    this.provider = provider
    this.wecomLogin = wecomLogin
    this.wecomAutoProvision = Boolean(wecomAutoProvision)
    this.wecomBotLogin = wecomBotLogin
    this.wecomBotName = wecomBotName || '连廊'
  }
}
async function showIndexAction(id, signal) {
  const path='/v1/project/index-actions/'+id
  const details=await api('GET',path,undefined,{signal})
  if (signal.aborted) return
  const status=h('p',{text:details.state==='pending'?'这项操作不会自动执行。请核对后再确认。':({
    applied:'已执行',failed:'未通过现有权限或状态检查',executing:'正在执行，请勿重复提交',
    unknown:'结果不确定，请到原页面核对',expired:'提议已过期',
  }[details.state] || '此提议不可执行')})
  const button=h('button',{class:'btn primary',type:'button',text:'确认执行',onclick:async()=>{
    button.disabled=true
    try {
      const result=await api('POST',path+'/confirm',{})
      status.textContent=result.state==='applied'?'已执行。':'未确认结果，请勿重复提交。'
      if (result.url && new URL(result.url,location.origin).origin===location.origin) status.append(h('a',{href:result.url,text:' 打开项目'}))
    } catch(e) {
      status.textContent=e.message || '未确认结果，请勿重复提交。'
    }
  }})
  const target=[details.target?.project,details.target?.issue].filter(Boolean).join(' / ')
  $('main').replaceChildren(h('section',{class:'card'},h('h1',{text:details.label}),status,
    ...(target?[h('p',{text:'目标：'+target})]:[]),h('pre',{text:JSON.stringify(details.before ? {参数:details.parameters,原状态:details.before} : details.parameters,null,2)}),
    ...(details.state==='pending'?[button]:[]),h('a',{href:'/board/#',text:' 返回看板'})))
}
let view
async function api(method, path, body, { signal } = {}) {
  const headers = { 'x-cloister-web': '1' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (view) headers['x-cloister-view'] = view
  const r = await fetch(path, { method, headers, cache: 'no-store', body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', signal })
  if (r.ok && path === '/v1/project/web/me') view = r.headers.get('x-cloister-view')
  const data = r.status === 204 ? null : await r.json().catch(() => null)
  if (r.status === 412 && data?.error === 'board_session_changed') {
    document.body.hidden = true
    location.reload()
    throw new Error('登录已切换')
  }
  if (r.status === 401) throw new Unauthorized(data?.login, data?.provider, data?.wecom_login, data?.wecom_auto_provision, data?.wecom_bot_login, data?.wecom_bot_name)
  if (!r.ok) {
    const error = new Error(data?.message || '请求失败（' + r.status + '）')
    error.status = r.status
    throw error
  }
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
// Each load is numbered; only the newest one applies, so a slow answer for the project just left never lands
// under the one just opened.
let loads = 0
let closeCI
function leaveCI() {
  closeCI?.()
  closeCI = undefined
}

let navigation
let loading = false
let projectRead
let refreshedAt = 0

// Share the sidebar read across rapid tab changes. Only the current route paints it.
function readProjects() {
  return projectRead ??= api('GET', '/v1/projects').then(data => data.projects)
    .finally(() => { projectRead = null })
}

async function load() {
  const hash = location.hash
  if (pageOf(hash) && S.loaded === hash) return
  navigation?.abort()
  navigation = new AbortController()
  const { signal } = navigation
  loading = true
  const mine = ++loads
  const request = (method, path, body, options = {}) => {
    if (method !== 'GET') return api(method, path, body, options)
    const local = options.signal
    return api(method, path, body, { signal: local && AbortSignal.any ? AbortSignal.any([signal, local]) : local ?? signal })
  }
  try {
    await openPage(mine, request, signal)
  } catch (e) {
    if (!signal.aborted && hash === location.hash) throw e
  } finally {
    if (mine === loads) loading = false
  }
}

async function openPage(mine, api, signal) {
  const aside = pageOf(location.hash)
  if (aside !== 'ci' && S.loaded === '#/ci') {
    leaveCI()
  }
  if (aside) {
    S.loaded = location.hash
    closePeek()
    $('top').hidden = true
    renderSide(aside)
    $('main').replaceChildren(empty('正在加载…', ''))
    let projectUpdate
    if (Date.now() - refreshedAt > 15000 || S.acted) {
      const update = readProjects().then(projects => {
        if (signal.aborted) return
        refreshedAt = Date.now()
        if (JSON.stringify(projects) === JSON.stringify(S.projects)) return
        S.projects = projects
        renderSide(aside)
      })
      projectUpdate = update.then(() => S.projects).catch(e => {
        if (signal.aborted) return
        if (e instanceof Unauthorized) fail(e)
        else toast('项目列表读取失败：' + e.message, 'danger')
      })
    }
    if (signal.aborted) return
    const unauthorized = (e) => {
      if (signal.aborted) return true
      if (!(e instanceof Unauthorized)) return false
      fail(e)
      return true
    }
    if (aside === 'ci') {
      import('./ci.js').then(({ showCI }) => {
        if (signal.aborted || pageOf(location.hash) !== 'ci' || closeCI) return
        closeCI = showCI($('main'), { h, api, icon, toast, projectId: S.project?.id, unauthorized })
      }).catch((e) => { if (!signal.aborted && pageOf(location.hash) === 'ci') fail(e) })
      return
    }
    if (aside === 'index-action') return showIndexAction(location.hash.split('/').at(-1), signal)
    if (aside === 'agents') return showAgents($('main'), { h, api, icon, me: S.me, toast, unauthorized })
    if (aside === 'knowledge') return showKnowledge($('main'), { h, api, toast, unauthorized })
    if (aside === 'members') return showMembers($('main'), { h, api, toast, unauthorized, me: S.me })
    if (aside === 'devices') return showDevices($('main'), { h, api, toast, unauthorized, me: S.me })
    const ctx = { h, api, icon, mk, toast, unauthorized, projectUpdate, projects: S.projects, me: S.me }
    if (aside === 'sessions' || aside === 'mine') return showSessions($('main'), ctx, { mine: aside === 'mine' })
    if (aside === 'session') return showSession($('main'), ctx, decodeURIComponent(location.hash.slice(4)))
    return showReleases($('main'), { h, api, signal, boardLink: href, unauthorized })
  }
  const wanted = route()
  if (S.loaded.startsWith('#/') || (wanted.project && wanted.project !== S.project?.id)) {
    S.loaded = ''
    renderSide('board')
    $('main').replaceChildren(empty('正在加载看板…', ''))
  }
  const getBoard = id => api('GET', '/v1/projects/' + encodeURIComponent(id) + '/board')
  const known = wanted.project ? S.projects.find(p => p.id === wanted.project) : S.projects[0]
  const [projects, early] = await Promise.all([
    S.acted ? api('GET', '/v1/projects').then(data => data.projects) : readProjects(),
    known && getBoard(known.id).then(board => ({ board }), error => ({ error }))
  ])
  if (signal.aborted) return
  refreshedAt = Date.now()
  const project = projects.find((p) => p.id === wanted.project) ?? projects[0] ?? null
  if (known && known.id === project?.id && early.error) throw early.error
  let board = null
  if (project) board = known?.id === project.id ? early.board : await getBoard(project.id)
  if (mine !== loads) return
  if (project?.id !== S.project?.id) Object.assign(S, FRESH())
  S.projects = projects
  S.project = project
  S.board = board
  S.issue = S.board?.issues.find((i) => i.id === wanted.issue) ?? null
  loadIssueSessions()
  if (S.diff && (!S.issue || !S.board.deliveries.some((d) => d.id === S.diff.delivery && d.issue_id === S.issue.id))) S.diff = null
  // The periodic reload redraws only when something changed, so a long board keeps its place and the search its caret.
  const key = JSON.stringify([S.projects, S.board, location.hash])
  if (key === S.loaded && !S.acted) return
  S.loaded = key
  render()
}

// The open Issue's sessions (ADR 0013 S3), read once when it opens: every listing of someone else's sessions is an
// audit record in sync, so the periodic reload does not ask again.
function loadIssueSessions() {
  const issue = S.issue
  if (!issue) return (S.sess = null)
  if (S.sess?.issue === issue.id) return
  const st = (S.sess = { issue: issue.id, loading: true })
  api('GET', '/v1/org/sessions?issue=' + encodeURIComponent(issue.id))
    .then((d) => { st.rows = d.sessions; st.names = { projects: d.projects, issues: d.issues } },
      (e) => { if (e instanceof Unauthorized) return signIn(e.message); st.error = '会话读取失败：' + e.message })
    // Only while the board still shows this Issue: a page beside the board (会话, 知识…) keeps S.issue but not the panel.
    .finally(() => { st.loading = false; if (S.sess === st && S.issue?.id === st.issue && route().issue === st.issue && !pageOf(location.hash)) renderPeek() })
}

async function start() {
  const qs = new URLSearchParams(location.search)
  const error = qs.get('login_error')
  const wecomBound = qs.get('wecom_bound')
  const wecomError = qs.get('wecom_error')
  try {
    S.me = await api('GET', '/v1/project/web/me')
  } catch (e) {
    if (e instanceof Unauthorized) return signIn(e.message, error, e.provider, e.wecomLogin, e.wecomAutoProvision, e.wecomBotLogin, e.wecomBotName)
    throw e
  }
  if (error || wecomBound || wecomError) history.replaceState(null, '', '/board/' + location.hash)
  const checkAccount = () => {
    if (view && document.visibilityState === 'visible')
      api('GET', '/v1/project/web/me').catch(e => { if (e instanceof Unauthorized) fail(e) })
  }
  document.addEventListener('visibilitychange', checkAccount)
  addEventListener('pageshow', event => { if (event.persisted) checkAccount() })
  addEventListener('hashchange', () => {
    S.diff = null
    load().catch(fail)
  })
  await load()
  if (wecomBound) toast('已绑定企业微信账号')
  else if (wecomError) toast(WECOM_BIND_ERRORS[wecomError] ?? '企业微信绑定失败，请重试。', 'danger')
  setInterval(() => {
    if (document.visibilityState === 'visible' && !loading && !S.busy && !$('dialog').open) load().catch((e) => e instanceof Unauthorized && signIn(e.message, null, e.provider, e.wecomLogin, e.wecomAutoProvision, e.wecomBotLogin, e.wecomBotName))
  }, 8000)
}

function fail(e) {
  navigation?.abort()
  leaveCI()
  if (e instanceof Unauthorized) return signIn(e.message, null, e.provider, e.wecomLogin, e.wecomAutoProvision, e.wecomBotLogin, e.wecomBotName)
  $('main').replaceChildren(empty('看板没有打开', e.message, h('button', { class: 'btn', onclick: () => location.reload(), text: '重新加载' })))
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true } catch { return false }
}

// ---------- sign-in ----------
let botPollTimer = null
function stopBotPoll() { if (botPollTimer) { clearInterval(botPollTimer); botPollTimer = null } }

function signIn(login, error, provider = S.me?.provider, wecomLogin, wecomAutoProvision = false, wecomBotLogin, wecomBotName = '连廊') {
  stopBotPoll()
  leaveCI()
  const isGitea = provider === 'gitea'
  const identity = isGitea ? 'Gitea' : '企业微信'
  $('top').hidden = $('side').hidden = true
  closePeek()
  const back = '/board/' + location.hash
  const to = (login || S.me?.login || '/v1/project/web/login') + '?return=' + encodeURIComponent(back)
  const hasWecomOAuth = isGitea && Boolean(wecomLogin)
  const hasWecomBot = Boolean(wecomBotLogin)
  const hasWecom = hasWecomOAuth || hasWecomBot
  const lead = isGitea
    ? '使用组织账号登录看板，查看项目进展、评审交付并接入你的 Agent。'
    : '使用企业微信登录看板，查看你参与的项目与交付进度。'
  const botBox = h('div', { class: 'bot-code-box', hidden: true })
  const alertSlot = h('div', { class: 'login-alert-slot' },
    error && h('div', { class: 'alert login-alert', role: 'alert', text: LOGIN_ERRORS[error] ?? '登录没有完成，请重试。' }))

  const startBotLogin = async () => {
    stopBotPoll()
    alertSlot.replaceChildren()
    botBox.hidden = false
    botBox.replaceChildren(h('p', { class: 'help', text: '正在生成一次性登录口令…' }))
    try {
      const res = await api('POST', wecomBotLogin, { return: back })
      const cmd = '登录 ' + res.code
      const botLabel = res.bot_name || wecomBotName
      const statusText = h('small', { text: '等待你在企业微信发送口令（5 分钟内有效）…' })
      botBox.replaceChildren(
        h('div', { class: 'bot-code-head' },
          h('code', { class: 'bot-code-val', text: cmd }),
          h('button', {
            class: 'btn',
            type: 'button',
            onclick: async () => { toast((await copyText(cmd)) ? '已复制口令' : '请手动复制口令') },
            text: '复制口令'
          })),
        h('p', { class: 'help', text: '打开企业微信，私聊机器人「' + botLabel + '」发送上面的口令，验证通过后页面将自动登录。' }),
        statusText)
      botPollTimer = setInterval(async () => {
        if (!botBox.isConnected) return stopBotPoll()
        try {
          const st = await api('GET', '/v1/project/web/login/wecom-bot/status?code=' + encodeURIComponent(res.code))
          if (st.status === 'verified') {
            stopBotPoll()
            statusText.textContent = '验证通过，正在登录…'
            const done = await api('POST', '/v1/project/web/login/wecom-bot/complete', { code: res.code })
            const target = done.redirect || '/board/'
            const dest = new URL(target, location.origin)
            if (dest.origin === location.origin && dest.pathname === location.pathname && dest.search === location.search) {
              if (dest.hash !== location.hash) location.hash = dest.hash
              location.reload()
            } else {
              location.replace(target)
            }
          } else if (st.status === 'expired') {
            stopBotPoll()
            botBox.replaceChildren(
              h('p', { class: 'help', text: '登录口令已过期。' }),
              h('button', { class: 'btn', type: 'button', onclick: startBotLogin, text: '重新获取口令' }))
          }
        } catch (e) {
          stopBotPoll()
          alertSlot.replaceChildren(h('div', { class: 'alert login-alert', role: 'alert', text: e.message }))
          botBox.hidden = true
        }
      }, 2000)
    } catch (e) {
      botBox.hidden = true
      alertSlot.replaceChildren(h('div', { class: 'alert login-alert', role: 'alert', text: e.message }))
    }
  }

  const card = h('div', { class: 'login-card' },
    h('div', { class: 'login-brand' },
      h('div', { class: 'login-mark', 'aria-hidden': 'true' }, logo()),
      h('h1', { text: '登录连廊' }),
      h('p', { class: 'login-sub', text: '人和 Agent 一起做项目' })),
    h('p', { class: 'login-lead', text: lead }),
    alertSlot,
    h('div', { class: 'login-methods' },
      h('a', { class: 'btn primary login-btn', href: to },
        icon(isGitea ? 'code' : 'user'),
        h('span', { text: '使用 ' + identity + ' 登录' })),
      hasWecom && h('div', { class: 'login-divider', 'aria-hidden': 'true' }, h('span', { text: '或' })),
      hasWecomOAuth && h('a', { class: 'btn wecom-btn login-btn', href: wecomLogin + '?return=' + encodeURIComponent(back) },
        icon('chat'),
        h('span', { text: '使用企业微信扫码登录' })),
      hasWecomBot && h('button', { class: 'btn wecom-btn login-btn', type: 'button', onclick: startBotLogin },
        icon('chat'),
        h('span', { text: '使用企业微信机器人登录' }))),
    botBox,
    isGitea && h('div', { class: 'login-tip' },
      h('b', { text: wecomAutoProvision ? '企业微信自动建号说明' : '企业微信绑定说明' }),
      h('p', {
        text: wecomAutoProvision
          ? (hasWecomBot
              ? '仅限本企业微信成员使用：点击上方按钮获取口令并私聊发给企微机器人，首次验证将自动为你创建并绑定专属 Gitea 账号；已有 Gitea 账号请先用 Gitea 登录后在左下角绑定。'
              : '仅限本企业已激活的企业微信成员使用：首次扫码将自动为你创建并绑定专属 Gitea 账号；若你已有 Gitea 账号，请先用 Gitea 登录后在左下角绑定企业微信。')
          : hasWecom
            ? '首次使用企业微信登录？请先通过 Gitea 登录，在页面左下角点击个人账号旁的齿轮图标绑定企业微信，绑定后即可直接通过企业微信登录。'
            : '支持将连廊账号与企业微信 1:1 绑定。管理员在服务端配置企业微信后，登录后可在左下角绑定企业微信并在此直接登录。'
      })))
  $('main').replaceChildren(h('div', { class: 'login-stage' }, card))
}

function empty(title, text, action) {
  return h('div', { class: 'center' }, h('div', { class: 'box' },
    h('div', { class: 'seal', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')),
    h('h1', { text: title }), h('p', { text }), action))
}

// ---------- icons and marks ----------
const ICONS = {
  ci: 'M3 12h4l3-7 4 14 3-7h4',
  plus: 'M12 5v14M5 12h14', search: 'M11 17.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zm9 2.5-4.2-4.2',
  board: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4v16M15 4v16',
  list: 'M4 6h16M4 12h16M4 18h16', flag: 'M5 21V4h12l-2.5 4.5L17 13H5', reply: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v4',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  spark: 'M12 3c.6 4.4 2.6 6.4 7 7-4.4.6-6.4 2.6-7 7-.6-4.4-2.6-6.4-7-7 4.4-.6 6.4-2.6 7-7z',
  x: 'M6 6l12 12M18 6 6 18', file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
  code: 'm8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14', chat: 'M5 18.5V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8.5z',
  chev: 'M6 9l6 6 6-6',
  gear: 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7',
  plug: 'M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4', tag: 'M3 12.2V5a2 2 0 0 1 2-2h7.2l8.6 8.6a1.5 1.5 0 0 1 0 2.1l-7.1 7.1a1.5 1.5 0 0 1-2.1 0zM7.5 7.5h.01',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5a7.5 7.5 0 0 1 15 0',
  out: 'M14 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 8l-4 4 4 4M6 12h10'
}
const SVG = 'http://www.w3.org/2000/svg'
/** An SVG element with its attributes; the CSP allows no style attributes, so colors come from classes. */
function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG, tag)
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value))
  el.append(...kids)
  return el
}
const icon = (name) => svg('svg', { viewBox: '0 0 24 24', class: 'i', 'aria-hidden': 'true' }, svg('path', { d: ICONS[name] }))
/** The board's mark: the arches of a cloister. */
const logo = () => svg('svg', { viewBox: '0 0 26 20', 'aria-hidden': 'true' },
  svg('path', { d: 'M1 19h24M1 3h24M2 19V3M24 19V3' }), svg('path', { d: 'M5 19v-6a3 3 0 0 1 6 0v6M15 19v-6a3 3 0 0 1 6 0v6' }))

// The marks of state, the shapes Alcove draws (internal/shell/marks.go), so a state reads without its color: eight
// rays turning while a bot works, a diamond when it is a person's move, a solid round with a tick or a cross cut out
// when it ended. What has not started yet is a dashed ring, what is queued for a bot a ring round a dot, what was
// closed a square.
const ring = (dash) => svg('circle', { cx: 8, cy: 8, r: 5.4, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, ...(dash && { 'stroke-dasharray': '2.3 2' }) })
const solid = (cut) => [svg('circle', { cx: 8, cy: 8, r: 6.6, fill: 'currentColor' }), svg('path', { d: cut, class: 'cut' })]
const MARKS = {
  run: () => svg('g', { class: 'spin', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }, ...[...Array(8).keys()].map((i) => {
    const a = (i * 45 - 90) * Math.PI / 180
    const at = (r) => [(8 + r * Math.cos(a)).toFixed(2), (8 + r * Math.sin(a)).toFixed(2)]
    const [x1, y1] = at(3), [x2, y2] = at(6.4)
    return svg('line', { x1, y1, x2, y2, 'stroke-opacity': (0.2 + 0.8 * i / 7).toFixed(2) })
  })),
  todo: () => ring(true),
  queued: () => [ring(false), svg('circle', { cx: 8, cy: 8, r: 2.3, fill: 'currentColor' })],
  wait: () => svg('path', { d: 'M8 1.6 14.4 8 8 14.4 1.6 8z', fill: 'currentColor' }),
  done: () => solid('m5 8.3 2 2 4-4.3'),
  fail: () => solid('m5.6 5.6 4.8 4.8M10.4 5.6l-4.8 4.8'),
  stop: () => svg('rect', { x: 3, y: 3, width: 10, height: 10, rx: 2.5, fill: 'currentColor' })
}
const mk = (kind) => svg('svg', { viewBox: '0 0 16 16', class: 'mk ' + kind, 'aria-hidden': 'true' }, ...[MARKS[kind]()].flat())
/** Each state's mark: a person's move is a diamond whatever the column, and blocked work is a cross. */
const STATE_MARK = { proposed: 'wait', pending: 'todo', assigned: 'queued', awaiting: 'wait', running: 'run', waiting: 'wait', blocked: 'fail', review: 'wait', completed: 'done', closed: 'stop' }
/** An Issue's mark; a dispatch waiting on its assignee is a person's move too. */
const markOf = (issue) => mk(issue.state !== 'blocked' && humanStep(issue) ? 'wait' : STATE_MARK[issue.state] ?? 'todo')
const KIND_ICON = { answer: 'chat', file: 'file', code: 'code' }
/** A person's initial on a color of their own, the same everywhere. */
function face(id, cls = '') {
  if (!id) return h('span', { class: 'person empty ' + cls, 'aria-hidden': 'true', text: '?' })
  let hue = 0
  for (const c of id) hue = (hue * 31 + c.charCodeAt(0)) % 360
  return h('span', { class: 'person ' + cls, style: { '--hue': String(hue) }, title: name(id), 'aria-hidden': 'true', text: [...name(id)][0]?.toUpperCase() ?? '?' })
}
const ago = (at) => {
  const s = (Date.now() - new Date(at)) / 1000
  if (!(s >= 0)) return ''
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' 分钟前'
  if (s < 86400) return Math.round(s / 3600) + ' 小时前'
  if (s < 86400 * 30) return Math.round(s / 86400) + ' 天前'
  return when(at)
}

// ---------- the way every Issue travels ----------
const STAGES = ['提议', '分派', '执行', '交付', '评审', '完成']
/** Whose move it is, as a color. */
const TONE = { proposed: 'human', pending: 'idle', assigned: 'bot', awaiting: 'human', running: 'bot', waiting: 'human', blocked: 'stuck', review: 'human', completed: 'done', closed: 'idle' }
const STOP = { proposed: 0, pending: 1, assigned: 1, awaiting: 1, running: 2, waiting: 2, blocked: 2, review: 4, completed: 5 }
// The board's columns: the statuses in the order work moves. Blocked and waiting stay in 执行中, flagged on the card,
// so a stuck Issue keeps its place in the flow (as Jira's flags do) instead of hiding in a column of its own.
const COLS = [
  { id: 'todo', title: '待开始', states: ['proposed', 'pending'], mark: 'todo' },
  { id: 'assigned', title: '已分派', states: ['assigned'], mark: 'queued' },
  { id: 'awaiting', title: '待确认', states: ['awaiting'], mark: 'wait' },
  { id: 'running', title: '执行中', states: ['running', 'waiting', 'blocked'], mark: 'run' },
  { id: 'review', title: '评审中', states: ['review'], mark: 'wait' },
  { id: 'done', title: '已结束', states: ['completed', 'closed'], mark: 'done' }
]
const colOf = (issue) => COLS.find((c) => c.states.includes(issue.state)) ?? COLS[0]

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
  const note = (i) => (i === 3 && p.rounds ? `${p.rounds} 轮` : i === 2 && p.back ? `退回 ${p.back} 次` : '')
  return h('ol', { class: 'track' + (big ? ' big' : ''), tone: TONE[issue.state] ?? 'idle', 'aria-label': `走到「${STAGES[p.stop]}」：${STATES[issue.state]?.[0] ?? issue.state}` },
    STAGES.map((stage, i) => h('li', {
      class: [i < p.stop ? 'past' : i === p.stop ? 'now' : 'next', i === 0 && !p.proposed ? 'skip' : '', i === p.stop && issue.state === 'closed' ? 'closed' : ''].join(' '),
      style: { '--s': String(i) }
    },
    h('span', { class: 'stop' }),
    big && h('span', { class: 'name', text: stage }),
    big && h('span', { class: 'date', text: dates[i] ? when(dates[i]) : '' }),
    note(i) && h('span', { class: 'mark-n', text: note(i) }))))
}

/** What a card says about why it waits, if it does. */
function flag(issue) {
  const dispatch = dispatchLabel(issue)
  if (dispatch) return h('div', { class: 'flag', tone: 'waiting' }, icon('reply'), h('span', { text: dispatch }))
  const latest = issue.state === 'review' && latestRound(issue)
  const says = {
    blocked: ['flag', '受阻', issue.anomaly || '需要有人解决'],
    waiting: ['reply', '等人回复', issue.anomaly || '负责人在等回复'],
    proposed: ['spark', '待确认', '总 Bot 的提议，确认后分派'],
    review: ['eye', '待评审', latest ? `第 ${latest.round} 轮${KINDS[latest.kind] ?? ''}交付` : '交付等评审']
  }[issue.state]
  return says && h('div', { class: 'flag', tone: TONE[issue.state] }, icon(says[0]), h('span', {}, h('b', { text: says[1] + '：' }), says[2]))
}
/** A repository by its own name: the owner is the same on most cards and leaves no room for the rest. */
const repoName = (repo) => repo?.split('/').pop() || repo

// ---------- the frame: the sidebar for where you are, the header for the project you are in ----------
const hueOf = (id) => [...String(id)].reduce((hue, c) => (hue * 31 + c.charCodeAt(0)) % 360, 0)
async function logout() {
  navigation?.abort()
  await api('POST', '/v1/project/web/logout').catch(() => {})
  location.replace('/board/')
}
function renderSide(page) {
  const side = $('side')
  const link = (to, label, mark, current, title) => h('a', { class: 'nav', href: to, title, 'aria-current': current ? 'page' : null }, mark, h('span', { class: 'label', text: label }))
  const pmark = (p) => h('span', { class: 'pmark', style: { '--hue': String(hueOf(p.id)) }, 'aria-hidden': 'true', text: [...p.name][0] ?? '·' })
  side.replaceChildren(
    h('a', { class: 'brand', href: href(S.project?.id ?? S.projects[0]?.id) }, h('b', { 'aria-hidden': 'true' }, logo()), h('span', {},h('strong', { text: '连廊' }), h('small', { text: '人和 Agent 一起做项目' }))),
    h('nav', { class: 'nav-group', 'aria-label': '页面' },
      link(href(S.project?.id ?? S.projects[0]?.id), '看板', icon('board'), page === 'board'),
      link('#/sessions', '会话', icon('chat'), page === 'sessions' || page === 'session'),
      link('#/sessions/mine', '我的会话', icon('user'), page === 'mine'),
      link('#/knowledge', '知识', icon('list'), page === 'knowledge'),
      link('#/ci', 'CI/CD', icon('ci'), page === 'ci'),
      link('#/releases', '发布版本', icon('tag'), page === 'releases'),
      link('#/agents', '接入 Agent', icon('plug'), page === 'agents'),
      S.me.can_manage_directory && link('#/members', '邀请成员', icon('user'), page === 'members'),
      S.me.is_org_admin && link('#/devices', '设备与成员', icon('gear'), page === 'devices')),
    h('div', { class: 'nav-title' }, h('span', { text: '项目' }),
      h('button', { class: 'btn quiet icon', title: '新建项目', 'aria-label': '新建项目', onclick: newProject }, icon('plus'))),
    h('nav', { class: 'nav-group projects', 'aria-label': '项目' }, S.projects.length
      ? S.projects.map((p) => link(href(p.id), p.name, pmark(p), page === 'board' && p.id === S.project?.id, p.name))
      : h('p', { class: 'help', text: '还没有项目' })),
    h('div', { class: 'grow' }),
    h('div', { class: 'me' }, face(S.me.user_id),
      h('div', { class: 'who' },
        h('b', { text: S.me.display_name || S.me.user_id }),
        h('small', { text: S.me.wecom ? '企微：' + S.me.wecom.name : S.me.user_id })),
      S.me.wecom_enabled && h('button', {
        class: 'btn quiet icon' + (S.me.wecom ? ' bound' : ''),
        title: S.me.wecom ? '企业微信已绑定（点击管理）' : '绑定企业微信账号',
        'aria-label': '企业微信账号绑定',
        onclick: wecomDialog
      }, icon('gear')),
      h('button', { class: 'btn quiet icon', title: '退出登录', 'aria-label': '退出登录', onclick: logout }, icon('out'))))
  side.hidden = false
}

function wecomDialog() {
  stopBotPoll()
  const d = $('dialog')
  const back = '/board/' + location.hash
  const bindHref = '/v1/project/web/wecom/bind?return=' + encodeURIComponent(back)
  const w = S.me.wecom
  const useBot = Boolean(S.me.wecom_bot_enabled)
  const botBox = h('div', { class: 'bot-code-box', hidden: true })

  const startBotBind = async () => {
    stopBotPoll()
    botBox.hidden = false
    botBox.replaceChildren(h('p', { class: 'help', text: '正在生成一次性绑定口令…' }))
    try {
      const res = await api('POST', '/v1/project/web/wecom/bot-code')
      const cmd = '绑定 ' + res.code
      const botLabel = res.bot_name || S.me.wecom_bot_name || '连廊'
      botBox.replaceChildren(
        h('div', { class: 'bot-code-head' },
          h('code', { class: 'bot-code-val', text: cmd }),
          h('button', {
            class: 'btn',
            type: 'button',
            onclick: async () => { toast((await copyText(cmd)) ? '已复制绑定口令' : '请手动复制口令') },
            text: '复制口令'
          })),
        h('p', { class: 'help', text: '打开企业微信，私聊机器人「' + botLabel + '」发送上面的口令，绑定完成后此窗口会自动更新（5 分钟内有效）。' }))
      botPollTimer = setInterval(async () => {
        if (!d.open) return stopBotPoll()
        try {
          const st = await api('GET', '/v1/project/web/wecom/bot-code/' + encodeURIComponent(res.code))
          if (st.status === 'verified') {
            stopBotPoll()
            S.me = await api('GET', '/v1/project/web/me')
            renderSide(pageOf(location.hash) ?? 'board')
            d.close()
            toast('已绑定企业微信账号')
          } else if (st.status === 'conflict') {
            stopBotPoll()
            botBox.replaceChildren(h('div', { class: 'alert', text: WECOM_BIND_ERRORS.taken }))
          } else if (st.status === 'expired') {
            stopBotPoll()
            botBox.replaceChildren(h('p', { class: 'help', text: '绑定口令已过期，请重新获取。' }))
          }
        } catch { stopBotPoll() }
      }, 2000)
    } catch (e) {
      botBox.replaceChildren(h('div', { class: 'alert', text: e.message }))
    }
  }

  const unbind = async () => {
    const ok = await act(async () => {
      await api('DELETE', '/v1/project/web/wecom')
      S.me = await api('GET', '/v1/project/web/me')
    }, '已解除企业微信绑定')
    if (ok) d.close()
  }
  const bindAction = (label) => useBot
    ? h('button', { class: 'btn primary', type: 'button', onclick: startBotBind, text: label })
    : h('a', { class: 'btn primary', href: bindHref, text: label })
  const body = w
    ? [
        h('p', { class: 'help', text: '已绑定企业微信账号。可通过企业微信登录连廊，并与日常助手对话及接收提醒。' }),
        h('div', { class: 'wecom-card' },
          h('div', { class: 'who' },
            h('b', { text: w.name }),
            h('span', { text: '企微 ID：' + w.userid + (w.bound_at ? ' · 绑定于 ' + when(w.bound_at) : '') }))),
        botBox,
        h('div', { class: 'row end' },
          h('button', { class: 'btn', type: 'button', text: '解除绑定', onclick: unbind }),
          bindAction('更换企业微信'))
      ]
    : [
        h('p', { class: 'help', text: '绑定企业微信账号后，可直接通过企业微信登录连廊，并在企业微信里与日常助手对话、接收任务提醒。每个企业微信账号仅能绑定一位成员。' }),
        botBox,
        h('div', { class: 'row end' },
          h('button', { class: 'btn', type: 'button', text: '取消', onclick: () => { stopBotPoll(); d.close() } }),
          bindAction(useBot ? '获取绑定口令' : '扫码绑定企业微信'))
      ]
  d.replaceChildren(h('div', { class: 'wecom-modal' },
    h('div', { class: 'row split' },
      h('h2', { text: '企业微信账号绑定' }),
      h('button', { class: 'btn quiet icon', type: 'button', title: '关闭', 'aria-label': '关闭', onclick: () => { stopBotPoll(); d.close() } }, icon('x'))),
    body))
  d.addEventListener('close', stopBotPoll, { once: true })
  d.showModal()
}

const VIEW = { board: '看板', list: '列表' }
function renderTop(counts) {
  const top = $('top')
  renderSide('board')
  if (!S.project) return (top.hidden = true)
  const members = S.board?.members ?? []
  const pressed = (on) => (on ? 'true' : 'false')
  const reset = () => (S.shown = {})
  const owner = S.project.role === 'owner'
  top.replaceChildren(
    h('div', { class: 'bar' },
      // On a narrow screen the sidebar's project list folds away; this picker stands in for it.
      h('select', { class: 'mobile-picker', 'aria-label': '切换项目', onchange: (e) => (e.target.value === '+' ? (e.target.value = S.project.id, newProject()) : go(e.target.value)) },
        S.projects.map((p) => h('option', { value: p.id, selected: p.id === S.project.id, text: p.name })), h('option', { value: '+', text: '新建项目…' })),
      h('div', { class: 'title' }, h('h1', { text: S.project.name }), chip([owner ? '负责人' : '成员'])),
      h('button', { class: 'people-stack', title: '项目成员', 'aria-label': `项目成员 ${members.length} 人`, onclick: settings },
        members.slice(0, 5).map((m) => face(m.user_id)), members.length > 5 && h('span', { class: 'more', text: '+' + (members.length - 5) })),
      h('div', { class: 'grow' }),
      h('button', { class: 'btn quiet', onclick: settings }, icon('gear'), owner ? '项目设置' : '成员'),
      h('button', { class: 'btn primary', onclick: () => newIssue() }, icon('plus'), '新建 Issue')),
    S.board && h('div', { class: 'tools' },
      h('input', { id: 'q', type: 'search', class: 'search', value: S.q, placeholder: '搜索（按 /）', 'aria-label': '搜索 Issue',
        oninput: (e) => { S.q = e.target.value; reset(); render() } }),
      h('span', { class: 'sep' }),
      h('button', { class: 'filter attention', 'aria-pressed': pressed(S.attention), onclick: () => { S.attention = !S.attention; reset(); render() } },
        mk('wait'), '需要人处理', h('span', { class: 'n', text: String(counts.attention) })),
      h('button', { class: 'filter', 'aria-pressed': pressed(S.scope === 'mine'), onclick: () => { S.scope = S.scope === 'mine' ? 'all' : 'mine'; reset(); render() } },
        '我负责的', h('span', { class: 'n', text: String(counts.mine) })),
      h('button', { class: 'filter', 'aria-pressed': pressed(S.scope === 'created'), onclick: () => { S.scope = S.scope === 'created' ? 'all' : 'created'; reset(); render() } },
        '我创建的', h('span', { class: 'n', text: String(counts.created) })),
      members.length > 1 && h('select', { class: 'filter who-filter', 'aria-label': '负责人',
        onchange: (e) => { S.who = e.target.value || null; reset(); render() } },
      h('option', { value: '', text: '所有负责人' }), members.map((m) => h('option', { value: m.user_id, selected: S.who === m.user_id, text: m.display_name || m.user_id }))),
      h('div', { class: 'grow' }),
      h('div', { class: 'seg', role: 'group', 'aria-label': '布局' }, Object.entries(VIEW).map(([k, label]) =>
        h('button', { 'aria-pressed': pressed(S.view === k), onclick: () => { S.view = k; render() } }, icon(k), label))),
      S.view === 'board' && h('div', { class: 'seg', role: 'group', 'aria-label': '分组' }, [['none', '不分组'], ['person', '按负责人']].map(([k, label]) =>
        h('button', { 'aria-pressed': pressed(S.group === k), onclick: () => { S.group = k; render() }, text: label })))))
  top.hidden = false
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
/** What the search and the filters leave of the board. */
function narrowed() {
  const q = S.q.trim().toLowerCase()
  return S.board.issues.filter((i) =>
    (!S.who || i.assignee === S.who) &&
    (!S.attention || humanStep(i)) &&
    (S.scope !== 'mine' || i.assignee === S.me.user_id) &&
    (S.scope !== 'created' || i.creator === S.me.user_id) &&
    (!q || [i.title, i.body, name(i.assignee), i.assignee, i.repo].some((t) => (t ?? '').toLowerCase().includes(q))))
}
const LIMIT = 12
/** The first cards of a column, and a 「再显示」 for the rest. */
function capped(key, items, draw) {
  const limit = S.shown[key] ?? LIMIT
  const rest = items.length - limit
  return [items.slice(0, limit).map(draw), rest > 0 && h('div', { class: 'more-rows' }, h('button', { class: 'btn quiet',
    onclick: () => { S.shown[key] = limit + LIMIT * 2; render() }, text: `再显示 ${Math.min(rest, LIMIT * 2)} 条，还有 ${rest} 条` }))]
}

let drawn = ''
function draw() {
  const main = $('main')
  if (!S.project) {
    renderTop({})
    closePeek()
    return main.replaceChildren(empty('还没有项目', '新建一个项目，加入成员，再把工作拆成 Issue 派给成员的 bot。',
      h('button', { class: 'btn primary', onclick: newProject, text: '新建项目' })))
  }
  const all = S.board.issues
  renderTop({ attention: all.filter((i) => humanStep(i)).length, mine: all.filter((i) => i.assignee === S.me.user_id).length,
    created: all.filter((i) => i.creator === S.me.user_id).length })
  const issues = narrowed().sort((a, b) => (humanStep(a) ? 0 : 1) - (humanStep(b) ? 0 : 1) || newest(a, b))
  const first = drawn !== S.project.id + S.view
  drawn = S.project.id + S.view
  if (!all.length) {
    main.replaceChildren(empty('本项目暂无 Issue', '新建一条 Issue，选好负责人和交付方式，bot 接手后这里就会动起来。',
      h('button', { class: 'btn primary', onclick: () => newIssue(), text: '新建 Issue' })))
  } else if (S.view === 'list') {
    main.replaceChildren(listView(issues, first))
  } else if (S.group === 'person') {
    // Lanes for every current member, then for anyone who still has Issues here after leaving the project.
    const people = [...new Set([...S.board.members.map((m) => m.user_id), ...issues.map((i) => i.assignee || '')])].sort((a, b) => (a === '') - (b === ''))
    main.replaceChildren(h('div', { class: 'board' + (first ? ' draw' : '') }, people.map((id) => {
      const mine = issues.filter((i) => (i.assignee || '') === id)
      if (!mine.length) return null
      const closed = S.lanes[id]
      return h('section', { class: 'lane' + (closed ? ' closed' : '') },
        h('div', { class: 'lane-head', role: 'button', tabindex: '0', 'aria-expanded': closed ? 'false' : 'true', onclick: () => { S.lanes[id] = !closed; render() } },
          h('span', { class: 'tw' }, icon('chev')), face(id), id ? name(id) : '还没分派', h('span', { class: 'n', text: String(mine.length) })),
        columns(mine, id))
    })))
  } else {
    main.replaceChildren(h('div', { class: 'board' + (first ? ' draw' : '') }, columns(issues, '')))
  }
  renderPeek()
}

function columns(issues, lane) {
  const folded = !S.open['done' + lane]
  let n = 0
  return h('div', { class: 'cols' + (folded ? ' folded-done' : ''), style: { '--n': String(COLS.length) } }, COLS.map((col) => {
    const items = issues.filter((i) => colOf(i) === col)
    const key = col.id + ':' + lane
    if (col.id === 'done' && folded) {
      return h('div', { class: 'col strip', role: 'button', tabindex: '0', title: '展开已结束', onclick: () => { S.open['done' + lane] = true; render() } },
        mk(col.mark), h('span', { text: `${col.title} ${items.length}` }))
    }
    const waiting = items.filter((i) => humanStep(i)).length
    return h('section', { class: 'col', 'aria-label': col.title },
      h('header', {}, mk(col.mark), col.title, h('span', { class: 'n', text: String(items.length) }),
        waiting > 0 && h('span', { class: 'load', title: waiting + ' 条需要人处理' }, mk('wait'), String(waiting)),
        h('div', { class: 'end' },
          col.id === 'todo' && h('button', { class: 'btn quiet icon', title: '新建 Issue', 'aria-label': '新建 Issue', onclick: () => newIssue(lane || null) }, icon('plus')),
          col.id === 'done' && h('button', { class: 'btn quiet icon', title: '收起', 'aria-label': '收起已结束', onclick: () => { S.open['done' + lane] = false; render() } }, icon('x')))),
      h('div', { class: 'stack' }, items.length ? capped(key, items, (i) => card(i, n++)) : h('p', { class: 'empty', text: S.q || S.attention || S.scope !== 'all' || S.who ? '没有符合的' : '没有' })))
  }))
}

function card(issue, i) {
  const open = () => go(S.project.id, issue.id)
  const p = position(issue)
  // A card that waits on a person wears the metal edge, as Alcove's approval slips do.
  return h('div', { class: ['card', humanStep(issue) ? 'metal' : '', finished(issue) ? 'finished ' + issue.state : ''].join(' '), tone: TONE[issue.state],
    role: 'button', tabindex: '0', 'aria-current': S.issue?.id === issue.id ? 'true' : null, style: { '--i': String(Math.min(i, 16)) },
    onclick: open, onkeydown: (e) => e.key === 'Enter' && open() },
  h('div', { class: 't', text: issue.title }),
  flag(issue),
  h('div', { class: 'meta' },
    h('span', { class: 'k', title: (KINDS[issue.kind] ?? issue.kind) + '交付' + (issue.repo ? '，' + issue.repo : '') },
      icon(KIND_ICON[issue.kind] ?? 'file'), h('span', { text: repoName(issue.repo) || KINDS[issue.kind] || issue.kind })),
    p.rounds > 0 && h('span', { class: 'x', text: `${p.rounds} 轮` }),
    p.back > 0 && h('span', { class: 'x', text: `退回 ${p.back}` }),
    h('span', { class: 'end' }, h('span', { title: when(updated(issue)), text: ago(updated(issue)) }), face(issue.assignee))))
}

function listView(issues, first) {
  let n = 0
  const row = (issue) => {
    const col = colOf(issue)
    const open = () => go(S.project.id, issue.id)
    return h('div', { class: 'lrow', role: 'button', tabindex: '0', style: { '--i': String(Math.min(n++, 30)) }, onclick: open, onkeydown: (e) => e.key === 'Enter' && open() },
      markOf(issue), h('span', { class: 't', text: issue.title }, humanStep(issue) && h('small', { text: dispatchLabel(issue) || STATES[issue.state][0] })),
      track(issue), h('span', { class: 'who' }, face(issue.assignee), name(issue.assignee) || '还没分派'), h('span', { class: 'when', text: ago(updated(issue)) }))
  }
  return h('div', { class: 'list' + (first ? ' draw' : '') }, COLS.map((col) => {
    const items = issues.filter((i) => colOf(i) === col)
    return items.length > 0 && [h('div', { class: 'group' }, mk(col.mark), col.title, h('span', { class: 'n', text: String(items.length) })),
      capped('list:' + col.id, items, row)]
  }))
}

addEventListener('keydown', (e) => {
  if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && $('q')) {
    e.preventDefault()
    $('q').focus()
  }
  if (e.key === 'Escape' && !$('peek').hidden && !$('dialog').open) go(S.project.id)
})

// ---------- peek: one Issue docked beside the board ----------
// No scrim: the board stays live beside it, so the reviewer still sees the rest of the column. The board makes room
// for it (body.peeking) instead of passing under it.
let shown = ''
function closePeek() {
  $('peek').hidden = true
  document.body.classList.remove('peeking')
  shown = ''
}

/** force redraws even over a draft, which then comes back in the same boxes (toggling a diff). */
function renderPeek(force = false) {
  const issue = S.issue
  const peek = $('peek')
  if (!issue) return closePeek()
  const deliveries = S.board.deliveries.filter((d) => d.issue_id === issue.id).sort((a, b) => b.round - a.round)
  const events = S.board.events.filter((e) => e.issue_id === issue.id).reverse()
  const key = JSON.stringify([issue, deliveries, events, S.diff, S.board.members, S.sess])
  // Someone writing a comment or a review keeps it while the board refreshes underneath; their own change redraws it.
  const writing = !S.acted && !force && [...peek.querySelectorAll('textarea, input[type=text]')].some((el) => el.value.trim())
  const same = peek.dataset.issue === issue.id && !peek.hidden
  if (same && (key === shown || writing)) return
  const drafts = same && !S.acted ? [...peek.querySelectorAll('textarea[aria-label]')].map((el) => [el.getAttribute('aria-label'), el.value]) : []
  shown = key
  peek.dataset.issue = issue.id
  const latest = deliveries[0]
  const reviewable = latest && latest.kind !== 'code' && issue.state === 'review' && latest.state === 'open' &&
    (!latest.generation || latest.generation === issue.generation)
  const post = (action, body, done) => act(() => api('POST', `${base()}/issues/${encodeURIComponent(issue.id)}/${action}`, body), done)
  const need = humanStep(issue)
  const whose = need ? '轮到人' : finished(issue) ? '已结束' : issue.state === 'pending' ? '等分派' : '在 bot 手上'
  const why = issue.anomaly || dispatchLabel(issue) || (issue.state === 'review' && latest ? `第 ${latest.round} 轮${KINDS[latest.kind] ?? ''}交付等评审` : need?.why ??
    { pending: '还没交给任何人的 bot', assigned: '已分派，等 bot 接手', running: name(issue.assignee) + '的 bot 正在做', completed: '交付已批准或已合并', closed: '已关闭，不再继续' }[issue.state])
  const col = colOf(issue)
  peek.replaceChildren(
    h('header', {}, markOf(issue), col.title, h('span', { class: 'dot', text: '·' }), h('span', { text: '更新于 ' + ago(updated(issue)) }), h('div', { class: 'grow' }),
      h('button', { class: 'btn quiet icon', title: '关闭（Esc）', 'aria-label': '关闭', onclick: () => go(S.project.id) }, icon('x'))),
    h('div', { class: 'scroll' + (same ? '' : ' draw') },
      h('div', { class: 'headline' },
        h('h1', { tabindex: '-1', text: issue.title }),
        h('dl', { class: 'props' },
          h('dt', { text: '状态' }), h('dd', {}, (dispatchLabel(issue) ? chip([dispatchLabel(issue), 'waiting'], 'wait') : stateChip(issue.state)), issue.review && chip(['需要评审'])),
          h('dt', { text: '负责人' }), h('dd', {}, face(issue.assignee), name(issue.assignee) || '还没分派'),
          h('dt', { text: '创建人' }), h('dd', {}, face(issue.creator), name(issue.creator)),
          h('dt', { text: '交付方式' }), h('dd', {}, icon(KIND_ICON[issue.kind] ?? 'file'), (KINDS[issue.kind] ?? issue.kind) + (issue.repo ? '，' + issue.repo : '')),
          issue.ticket_id && [h('dt', { text: 'Ticket' }), h('dd', { text: issue.ticket_id })])),
      h('div', { class: 'journey' }, track(issue, true)),
      h('div', { class: 'now-line', tone: TONE[issue.state] }, h('b', { text: whose }), why),
      issue.assignee === S.me.user_id && S.me.cloud_dispatch_enabled && issue.offer_id && ['pending','later'].includes(issue.dispatch_status) &&
        h('a', { class: 'btn', href: '/board/dispatch/'+encodeURIComponent(issue.offer_id)+'/cloud', text: '选择云端 Agent 处理' }),
      issue.body && h('section', { class: 'sect' }, h('h2', { text: '要做什么' }), h('p', { class: 'prose', text: issue.body })),
      h('section', { class: 'sect' }, h('h2', {}, '交付', h('span', { class: 'n', text: deliveries.length ? deliveries.length + ' 轮' : '' })),
        deliveries.length ? deliveries.map((d) => round(d, d === latest)) : h('p', { class: 'help', text: '负责人提交交付后，每一轮都会出现在这里，最新的在最上面。' }),
        S.diff && diffView()),
      issueSessions({ h, mk, icon }, S.sess),
      events.length > 0 && h('section', { class: 'sect' }, h('h2', {}, '经过', h('span', { class: 'n', text: events.length + ' 条' })),
        h('ol', { class: 'timeline' }, events.map(step)))),
    !finished(issue) && dock(issue, latest, reviewable, post))
  for (const [label, text] of drafts) {
    const el = peek.querySelector(`textarea[aria-label="${label}"]`)
    if (el) el.value = text
  }
  const opening = peek.hidden
  peek.hidden = false
  document.body.classList.add('peeking')
  if (opening || !same) peek.querySelector('h1')?.focus({ preventScroll: true })
}

function dock(issue, latest, reviewable, post) {
  const review = reviewable && h('form', { class: 'review metal', onsubmit: (e) => e.preventDefault() },
    h('h3', {}, mk('wait'), `评审第 ${latest.round} 轮交付`),
    h('textarea', { name: 'text', rows: 2, placeholder: '要求修改时写清楚改哪里', 'aria-label': '评审意见' }),
    h('div', { class: 'row end' },
      h('button', { class: 'btn danger', type: 'button', text: '拒绝', onclick: () => decide('reject') }),
      h('button', { class: 'btn', type: 'button', text: '要求修改', onclick: () => decide('changes_requested') }),
      h('button', { class: 'btn primary', type: 'button', text: '批准', onclick: () => decide('approve') })))
  const decide = (action) => {
    const text = value(review, 'text')
    if (action === 'changes_requested' && !text) return toast('请写下要修改的地方', 'danger')
    post('reviews', { delivery_id: latest.id, action, text }, { approve: '已批准', changes_requested: '已要求修改', reject: '已拒绝' }[action])
  }
  const comment = h('form', { onsubmit: (e) => {
    e.preventDefault()
    const text = value(comment, 'text')
    if (!text) return toast('先写下评论', 'danger')
    post('comments', { text }, '评论已提交')
  } },
  h('textarea', { name: 'text', rows: 2, placeholder: issue.state === 'waiting' ? '回复负责人…' : '写评论，补充要求或回答问题…', 'aria-label': '评论内容' }))
  const who = issue.state !== 'proposed' && h('select', { 'aria-label': '改派给', style: { width: 'auto' },
    onchange: (e) => e.target.value !== issue.assignee && post('assign', { assignee: e.target.value }, '负责人已更新') },
  S.board.members.map((m) => h('option', { value: m.user_id, selected: m.user_id === issue.assignee, text: '负责人：' + (m.display_name || m.user_id) })))
  const close = () => dialog('关闭这条 Issue', field('关闭原因', h('textarea', { name: 'reason', required: true, rows: 3, placeholder: '比如：需求取消' }),
    '关闭后负责人的 bot 会停下，这条 Issue 不再继续。'), (f) => post('close', { reason: value(f, 'reason') }, 'Issue 已关闭'), '关闭 Issue')
  const authorMustConfirm = !issue.parent && issue.proposed_by === 'bot:' + issue.creator && issue.creator !== S.me.user_id
  return h('div', { class: 'dock' }, review, comment,
    h('div', { class: 'row split' },
      h('div', { class: 'row' }, who, issue.state === 'proposed' && (authorMustConfirm ? h('small', { text: '等提出需求的成员确认' })
        : h('button', { class: 'btn primary', text: '确认并分派', onclick: () => post('confirm', {}, '提议已确认') })),
        // A bot that failed or declined returns the Issue to 待分派 with the same assignee: give it another go.
        issue.state === 'pending' && issue.assignee && h('button', { class: 'btn', text: '重新派给' + name(issue.assignee), onclick: () => post('assign', { assignee: issue.assignee }, '已重新分派') }),
        // 待确认: the assignee starts or returns the dispatch here; the same choice exists on the chat card.
        issue.state === 'awaiting' && h('button', { class: 'btn primary', text: '开工', onclick: () => post('start', {}, '已开工，等待 Agent 开始') }),
        issue.state === 'awaiting' && h('button', { class: 'btn quiet', text: '退回',
          onclick: () => dialog('退回这条派单', field('退回原因', h('textarea', { name: 'reason', rows: 3, placeholder: '比如：现在人手不够，或这条不该由我来做' }),
            '退回后 Issue 回到待分派，可以改派或稍后再派。'), (f) => post('return', { reason: value(f, 'reason') }, '已退回待分派'), '退回') }),
        h('button', { class: 'btn quiet danger', text: '关闭 Issue', onclick: close })),
      h('button', { class: 'btn' + (reviewable ? '' : ' primary'), text: '提交评论', onclick: () => comment.requestSubmit() })))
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
        d.kind === 'file' && ref.proposal_id && h('button', { class: 'btn', text: S.diff?.delivery === d.id ? '收起差异' : '查看文件差异', onclick: () => toggleDiff(d) }),
        d.kind === 'code' && d.preview_state === 'ready' && /^https?:\/\//.test(d.preview_url ?? '') && h('a', { class: 'btn', href: d.preview_url, target: '_blank', rel: 'noopener noreferrer', text: '打开预览' }),
        d.kind === 'code' && /^https?:\/\//.test(ref.url ?? '') && h('a', { class: 'btn primary', href: ref.url, target: '_blank', rel: 'noopener noreferrer', text: '在 Gitea 打开 PR' }))),
    body)
}

async function toggleDiff(d) {
  if (S.diff?.delivery === d.id) {
    S.diff = null
    return renderPeek(true)
  }
  const from = S.project.id + '/' + S.issue.id
  try {
    const data = await api('GET', `${base()}/deliveries/${encodeURIComponent(d.id)}/diff`)
    // The reviewer may have moved to another Issue while it loaded; its diff must not show under that one.
    if (from !== S.project?.id + '/' + S.issue?.id) return
    S.diff = { delivery: d.id, data }
    renderPeek(true)
  } catch (e) {
    toast(e.message, 'danger')
  }
}

function diffView() {
  const { delivery, data } = S.diff
  const file = (path, side) => `${base()}/deliveries/${encodeURIComponent(delivery)}/file?` + new URLSearchParams({ path, side })
  const changes = { added: ['新增', 'done'], modified: ['修改', 'waiting'], deleted: ['删除', 'danger'] }
  return [h('p', { class: 'help', text: `文件差异：基线版本 ${data.parent}，${data.files.length} 个文件有变化${data.revision != null ? `，已写回版本 ${data.revision}` : ''}。` }),
    data.files.map((f) => h('div', { class: 'file' },
      h('div', { class: 'top' }, h('span', { text: f.path }), chip(changes[f.change] ?? [f.change]),
        h('div', { class: 'row' },
          f.before && h('a', { class: 'btn', href: file(f.path, 'before'), download: '', text: '交付前' }),
          f.after && h('a', { class: 'btn', href: file(f.path, 'after'), download: '', text: '交付后' }))),
      f.lines?.length > 0 && h('pre', {}, f.lines.map((l) => h('span', { class: l.op, text: ({ add: '+ ', remove: '- ' }[l.op] ?? '  ') + String(l.line).replace(/\n$/, '') })))))]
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

// A new Issue goes to its author by default, and to code into the project's
// repository when it has one: most Issues are the author's own coding work.
function newIssue(assignee = S.who || S.me?.user_id) {
  const repos = S.board.repos
  const form = dialog('新建 Issue', [
    field('标题', h('input', { type: 'text', name: 'title', required: true, maxlength: 300, placeholder: '一句话说清要做什么' })),
    field('说明', h('textarea', { name: 'body', rows: 4, placeholder: '背景、要求和验收标准' })),
    h('div', { class: 'two' },
      field('负责人', h('select', { name: 'assignee', required: true }, h('option', { value: '', text: '选择成员' }),
        S.board.members.map((m) => h('option', { value: m.user_id, selected: m.user_id === assignee, text: m.user_id === S.me?.user_id ? `${m.display_name || m.user_id}（我）` : m.display_name || m.user_id })))),
      field('交付方式', h('select', { name: 'kind', onchange: () => sync() },
        Object.entries(KINDS).filter(([k]) => k !== 'code' || repos.length).map(([k, v]) => h('option', { value: k, text: v, selected: k === 'code' }))))),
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
  const owners = S.board.members.filter((m) => m.role === 'owner').length
  d.replaceChildren(h('div', { class: 'sheet-body' },
    h('h2', { text: owner ? '项目设置' : '成员' }),
    h('h3', { text: '成员' }),
    h('ul', { class: 'people', style: { display: 'grid', gap: '10px' } }, S.board.members.map((m) => h('li', {}, face(m.user_id, 'lg'),
      h('div', { class: 'who' }, h('b', { text: m.display_name || m.user_id }), h('span', { text: (m.role === 'owner' ? '管理员，' : '成员，') + m.user_id })),
      owner && m.role === 'member' && h('div', { class: 'row', style: { gap: '4px' } },
        h('button', { class: 'btn quiet', type: 'button', text: '设为管理员',
          onclick: () => done(() => api('PATCH', base() + '/members/' + encodeURIComponent(m.user_id), { role: 'owner' }), '已设为管理员') }),
        h('button', { class: 'btn quiet danger', type: 'button', text: '移除',
          onclick: () => done(() => api('DELETE', base() + '/members/' + encodeURIComponent(m.user_id)), '成员已移除') })),
      owner && m.role === 'owner' && owners > 1 && m.user_id !== S.me.user_id &&
        h('button', { class: 'btn quiet', type: 'button', text: '取消管理员',
          onclick: () => done(() => api('PATCH', base() + '/members/' + encodeURIComponent(m.user_id), { role: 'member' }), '已取消管理员') })))),
    add,
    owner && [h('hr'), h('h3', { text: '代码仓库' }),
      h('p', { class: 'help', text: S.board.repos.length ? '已绑定：' + S.board.repos.map((r) => r.repo).join('、') + '。' : '绑定后可以新建代码类 Issue，交付以 PR 提交、在 Gitea 评审。' }),
      repo, h('label', { class: 'check' }, merge, '评审通过后自动合并（受组织策略与分支保护限制）')],
    h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', text: '完成', onclick: () => d.close() }))))
  if (!d.open) d.showModal()
}

start().catch(fail)
