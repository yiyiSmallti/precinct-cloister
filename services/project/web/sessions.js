// 会话 (ADR 0013 S3): the organization's session repository on the board. The 会话 page searches the sessions the
// member may see, grouped by project; 我的会话 lists all of their own; a session opens read-only, laid out as Alcove's
// conversation view: tool calls folded, diffs as the board shows delivery diffs, redaction placeholders as marks, the
// manifest on top and its summary, approvals and artifacts beside. sync decides what each member may see and audits
// every read of someone else's session; nothing here filters. Texts from the server only ever go in as text.

const STATUS = {
  running: ['进行中', 'running', 'run'], idle: ['等下一轮', 'waiting', 'wait'], done: ['已完成', 'done', 'done'], failed: ['失败', 'danger', 'fail'],
  cancelled: ['已取消', null, 'stop'], abandoned: ['已放弃', null, 'stop']
}
const KIND = { task: '任务', 'issue-run': 'Issue 执行', 'code-owner': '编码主理', 'code-review': '编码审查', terminal: '终端', shell: 'Shell' }
const MODE = { hosted: '托管', local: '本机', cloud: '云端' }
const OUTCOME = { allow: ['允许', 'done'], deny: ['拒绝', 'danger'], cancelled: ['取消'], unknown: ['结果不明', 'waiting'] }
const ANSWERED = { alcove: '在 Alcove 里答', terminal: '在终端里答' }
/** What each placeholder kind hides, for the mark's label (Gatehouse rules, NER kinds, and known secrets). */
const REDACTED = {
  SECRET: '密钥', PHONE: '手机号', ID_CARD: '身份证号', BANK_CARD: '银行卡号', EMAIL: '邮箱', USCC: '统一社会信用代码',
  PLATE: '车牌', LICENSE_PLATE: '车牌', IP: '内网地址', INTERNAL_IP: '内网地址', DOMAIN: '内部域名', INTERNAL_DOMAIN: '内部域名',
  PERSON: '人名', NAME: '人名', ADDRESS: '地址', LOCATION: '地址', ACCOUNT: '账号', ORG: '机构名'
}
// {{KIND_xxxxxxxx}}: Gatehouse's placeholder (base32 of an HMAC, 8 characters); «secret:名字»: a key the device knew.
const MARK_RE = /\{\{([A-Z][A-Z0-9_]*?)_([a-z2-7]{8})\}\}|«secret:([^»\n]{1,80})»/g
const PAGE = 500
const MAX_EVENTS = 2000

export async function showSessions(main, ctx, { mine = false } = {}) {
  const { h, api, unauthorized } = ctx
  let projects = ctx.projects
  const f = { q: '', project: '', status: '', kind: '', has_pr: '' }
  const page = h('section', { class: 'release-catalog sessions', 'aria-label': mine ? '我的会话' : '会话' })
  const body = h('div', { class: 'session-results' })
  const note = (s) => h('p', { class: 'release-note', text: s })
  const select = (key, label, options) => h('select', { class: 'filter', 'aria-label': label, onchange: (e) => { f[key] = e.target.value; list() } },
    options.map(([v, t]) => h('option', { value: v, text: t })))
  const projectSelect = () => select('project', '项目', [['', '所有项目'], ...projects.map(p => [p.id, p.name])])
  let timer
  const search = h('input', { type: 'search', class: 'search', id: 'session-q', placeholder: '搜索会话：人名、消息、工具、文件…', 'aria-label': '搜索会话',
    oninput: (e) => { f.q = e.target.value.trim(); clearTimeout(timer); timer = setTimeout(list, 300) } })
  page.append(
    h('div', { class: 'release-heading' }, h('h1', { text: mine ? '我的会话' : '会话' }),
      h('div', { class: 'seg', role: 'group', 'aria-label': '范围' },
        h('a', { class: 'seg-link', href: '#/sessions', 'aria-pressed': mine ? 'false' : 'true', text: '我能看的' }),
        h('a', { class: 'seg-link', href: '#/sessions/mine', 'aria-pressed': mine ? 'true' : 'false', text: '我的会话' }))),
    h('p', { class: 'help session-intro', text: mine
      ? '你在组织工作区里的全部会话，包括没挂项目的。只有你本人和有会话查看权限的人看得到没挂项目的会话。'
      : '组织工作区里的会话会上传到连廊。这里列出你有权查看的：你自己的，和你所在项目 Issue 上的。' }),
    h('div', { class: 'tools session-tools' }, search,
      projects.length > 0 && projectSelect(),
      select('status', '状态', [['', '所有状态'], ...Object.entries(STATUS).map(([k, v]) => [k, v[0]])]),
      select('kind', '种类', [['', '所有种类'], ...Object.entries(KIND)]),
      select('has_pr', 'PR', [['', '有无 PR 都要'], ['1', '有 PR'], ['0', '没有 PR']])),
    body)
  main.replaceChildren(page)

  ctx.projectUpdate?.then(updated => {
    if (!updated || updated === projects || !page.isConnected) return
    projects = updated
    page.querySelector('select[aria-label="项目"]')?.remove()
    if (projects.length) {
      const filter = projectSelect()
      search.after(filter)
      filter.value = f.project
    }
    if (f.project && !projects.some(p => p.id === f.project)) {
      f.project = ''
      list()
    }
  })
  let asked = 0
  async function list() {
    const mineAsk = ++asked
    body.replaceChildren(note('正在读取…'))
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(f)) if (v) qs.set(k, v)
    if (mine) qs.set('mine', '1')
    let data
    try {
      data = await api('GET', '/v1/org/sessions?' + qs)
    } catch (e) {
      if (!page.isConnected || mineAsk !== asked || unauthorized(e)) return
      body.replaceChildren(note('读取失败：' + e.message), h('button', { class: 'btn', text: '重试', onclick: list }))
      return
    }
    if (!page.isConnected || mineAsk !== asked) return
    const rows = data.sessions
    if (!rows.length) {
      body.replaceChildren(note(f.q || f.project || f.status || f.kind || f.has_pr ? '没有符合的会话。' : mine ? '你还没有上传过会话。在组织工作区里开的任务会出现在这里。' : '还没有你能看的会话。'))
      return
    }
    // Grouped by project, the member's own projects in their order first, then the rest, then 未挂项目.
    const order = new Map(projects.map((p, i) => [p.id, i]))
    const groups = new Map()
    for (const s of rows) {
      const key = s.scope_project || ''
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(s)
    }
    const keys = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9) || a.localeCompare(b))
    body.replaceChildren(
      h('p', { class: 'help', text: `${rows.length} 个会话${rows.length >= 100 ? '（只列最近 100 个，可以再缩小范围）' : ''}` }),
      ...keys.map((k) => h('article', { class: 'release-project session-group' },
        h('h2', {}, k ? (data.projects[k] || k) : '未挂项目', h('span', { class: 'n', text: String(groups.get(k).length) })),
        h('ul', { class: 'session-rows' }, groups.get(k).map((s) => h('li', {}, sessionRow(ctx, s, data)))))))
  }
  await list()
}

/** One session as a row: status, title, who, with what, on which Issue, when, PR. */
export function sessionRow(ctx, s, names = {}, { issue = true } = {}) {
  const { h, mk } = ctx
  const st = STATUS[s.status] ?? [s.status]
  const iss = s.issue_id && names.issues?.[s.issue_id]
  const open = () => (location.hash = '#/s/' + encodeURIComponent(s.id))
  return h('div', { class: 'srow', role: 'link', tabindex: '0', 'data-session': s.id, onclick: (e) => { if (!e.target.closest('a')) open() }, onkeydown: (e) => e.key === 'Enter' && open() },
    mk(st[2] ?? 'todo'),
    h('div', { class: 'srow-main' },
      h('div', { class: 't', text: s.title || s.summary?.split('\n')[0]?.slice(0, 80) || '未命名会话' }),
      h('div', { class: 'srow-meta' },
        person(ctx, s), h('span', { text: [KIND[s.kind] ?? s.kind, s.executor, s.model].filter(Boolean).join(' · ') }),
        issue && s.issue_id && h('span', { class: 'issue-ref', text: (iss ? iss.title : s.issue_id) + (s.generation ? ` · 第 ${s.generation} 代` : '') }),
        h('span', { title: span(s), text: when(s.started_at) + duration(s) }),
        s.length > 0 && h('span', { text: s.length + ' 条' }))),
    h('div', { class: 'srow-end' },
      h('span', { class: 'chip', tone: st[1] }, st[0]),
      s.pr && /^https?:\/\//.test(s.pr.url) && h('a', { class: 'chip pr', href: s.pr.url, target: '_blank', rel: 'noopener noreferrer', text: 'PR' + (s.pr.state ? ' · ' + s.pr.state : '') })))
}

/** The Issue panel's 会话 section: the sessions on this Issue, every generation, newest first. */
export function issueSessions(ctx, state) {
  const { h } = ctx
  const head = h('h2', {}, '会话', h('span', { class: 'n', text: state?.rows ? state.rows.length + ' 个' : '' }))
  let content
  if (!state || state.loading) content = h('p', { class: 'help', text: '正在读取会话…' })
  else if (state.error) content = h('p', { class: 'help', text: state.error })
  else if (!state.rows.length) content = h('p', { class: 'help', text: '执行这条 Issue 的会话上传后会出现在这里，每一代派工的都有。' })
  else {
    // By generation, the newest first; a session without one goes last.
    const gens = [...new Set(state.rows.map((s) => s.generation ?? 0))].sort((a, b) => b - a)
    content = gens.map((g) => [gens.length > 1 && h('div', { class: 'help gen', text: g ? `第 ${g} 代派工` : '未标代次' }),
      h('ul', { class: 'session-rows compact' }, state.rows.filter((s) => (s.generation ?? 0) === g).map((s) => h('li', {}, sessionRow(ctx, s, state.names, { issue: false }))))])
  }
  return h('section', { class: 'sect issue-sessions', 'aria-label': '会话' }, head, content)
}

export async function showSession(main, ctx, id) {
  const { h, api, unauthorized, icon } = ctx
  const loading = h('p', { class: 'release-note session-loading', text: '正在打开会话…' })
  main.replaceChildren(loading)
  let data
  try {
    data = await api('GET', '/v1/org/sessions/' + encodeURIComponent(id))
  } catch (e) {
    // Someone who went elsewhere while it loaded keeps the page they went to.
    if (!loading.isConnected || unauthorized(e)) return
    const denied = /may not|权限|forbidden/i.test(e.message)
    main.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'box' },
      h('h1', { text: denied ? '没有权限查看这个会话' : '会话没有打开' }),
      h('p', { text: denied ? '只有会话的本人、这个会话所挂 Issue 的项目成员和有会话查看权限的人能看。这次查看已记入审计。' : e.message }),
      h('a', { class: 'btn', href: '#/sessions', text: '回到会话' }))))
    return
  }
  if (!loading.isConnected) return
  const s = data.session
  const events = []
  let length = s.length
  let purged = s.purged_at
  const transcript = h('ol', { class: 'transcript', 'aria-label': '会话记录' })
  const side = h('aside', { class: 'session-side', 'aria-label': '摘要、审批与产物' })
  const more = h('div', { class: 'more-rows' })
  const pick = suggestForm(ctx, s, transcript)
  const view = h('section', { class: 'session-view', 'aria-label': '会话' },
    header(ctx, s, data),
    h('div', { class: 'session-body' }, h('div', { class: 'session-main' }, pick, transcript, more), side))
  main.replaceChildren(view)

  async function page() {
    more.replaceChildren(h('p', { class: 'help', text: '正在读取会话记录…' }))
    try {
      // At most MAX_EVENTS a turn; 「再读」 reads the next ones.
      for (const stop = events.length + MAX_EVENTS; events.length < stop;) {
        const p = await api('GET', `/v1/org/sessions/${encodeURIComponent(id)}/events?offset=${events.length}&limit=${PAGE}`)
        length = p.length
        purged = purged || p.purged_at
        if (!p.events.length) break
        events.push(...p.events)
        transcript.append(...p.events.map((e) => entry(ctx, e)))
        if (events.length >= length) break
      }
    } catch (e) {
      if (unauthorized(e)) return
      more.replaceChildren(h('p', { class: 'help', text: '读取失败：' + e.message }), h('button', { class: 'btn', text: '重试', onclick: page }))
      return
    }
    if (!view.isConnected) return
    // A purged session keeps its length but has no events left to read.
    more.replaceChildren(events.length < length && !purged
      ? h('button', { class: 'btn quiet', text: `再读 ${Math.min(MAX_EVENTS, length - events.length)} 条，还有 ${length - events.length} 条`, onclick: page })
      : h('p', { class: 'help end-note', text: purged ? '这个会话已过保留期或被管理员删除，只留下清单。' : events.length ? `共 ${events.length} 条，到底了。` : '这个会话还没有上传记录。' }))
    drawSide(ctx, side, s, events)
  }
  await page()
}

/**
 * 「提为知识」 (ADR 0013 第 8 节): the member picks a range of this session — clicking an entry's number sets where it
 * starts, a second click where it ends — names the knowledge entry it belongs in and sends it. The org bot drafts a
 * pending revision from it, with this range as its source; nothing becomes knowledge until it is approved on 知识.
 */
function suggestForm(ctx, s, transcript) {
  const { h, api } = ctx
  const say = (text, tone) => (ctx.toast ? ctx.toast(text, tone) : (status.textContent = text))
  let id = crypto.randomUUID()
  const num = (name, label) => h('label', {}, label, h('input', { type: 'number', min: '1', step: '1', name, class: 'seq-input', oninput: mark }))
  const from = num('from_seq', '从第'), to = num('to_seq', '到第')
  const target = h('input', { type: 'text', name: 'target', maxlength: '256', placeholder: '知识条目，例如 faq/报价', 'aria-label': '知识条目' })
  const noteBox = h('textarea', { name: 'note', rows: '2', maxlength: '4000', placeholder: '想沉淀什么（可不填）', 'aria-label': '说明' })
  const status = h('p', { class: 'help', role: 'status' })
  const form = h('form', { class: 'suggest-form', hidden: true, 'aria-label': '提为知识',
    onsubmit: async (e) => {
      e.preventDefault()
      const a = Number(from.querySelector('input').value), b = Number(to.querySelector('input').value || a)
      if (!(a >= 1) || !(b >= a)) return say('先点会话记录里的条目编号，选出起止条目', 'danger')
      if (!target.value.trim()) return say('写上要整理进哪个知识条目', 'danger')
      try {
        await api('POST', '/v1/org/knowledge/suggestions', { id, session_id: s.id, from_seq: a, to_seq: b, target: target.value.trim(), note: noteBox.value })
        id = crypto.randomUUID()
        status.textContent = `已交给总 bot：第 ${a}–${b} 条，条目「${target.value.trim()}」。它起草的修订会出现在「知识」页签等评审。`
        say('已提为知识，等总 bot 起草')
      } catch (err) {
        if (!ctx.unauthorized(err)) say('没有提交：' + err.message, 'danger')
      }
    } },
    h('p', { class: 'help', text: '点会话记录里条目左边的编号选起点，再点一次选终点。总 bot 会据此起草一条知识修订，评审通过前不会成为知识。' }),
    h('div', { class: 'row' }, from, to, target),
    noteBox,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit', text: '交给总 bot 起草' }),
      h('button', { class: 'btn quiet', type: 'button', text: '取消', onclick: () => { form.hidden = true; toggle.setAttribute('aria-expanded', 'false'); mark() } })),
    status)
  const toggle = h('button', { class: 'btn', type: 'button', 'aria-expanded': 'false', text: '提为知识',
    onclick: () => { form.hidden = !form.hidden; toggle.setAttribute('aria-expanded', String(!form.hidden)); mark() } })
  function mark() {
    const a = Number(from.querySelector('input').value), b = Number(to.querySelector('input').value || a)
    for (const el of transcript.querySelectorAll('.ev')) {
      const n = Number(el.dataset.seq)
      el.classList.toggle('picked', !form.hidden && a >= 1 && n >= a && n <= b)
    }
  }
  transcript.addEventListener('click', (e) => {
    const seq = e.target.closest?.('.seq')
    if (!seq || form.hidden) return
    const n = Number(seq.closest('.ev')?.dataset.seq)
    if (!(n >= 1)) return
    const fi = from.querySelector('input'), ti = to.querySelector('input')
    if (!fi.value || ti.value) { fi.value = String(n); ti.value = '' } else if (n < Number(fi.value)) { ti.value = fi.value; fi.value = String(n) } else ti.value = String(n)
    mark()
  })
  return h('div', { class: 'suggest' }, h('div', { class: 'row' }, toggle), form)
}

function header(ctx, s, names) {
  const { h, icon } = ctx
  const st = STATUS[s.status] ?? [s.status]
  const iss = s.issue_id && names.issues?.[s.issue_id]
  const project = s.scope_project || s.project_id
  const crumb = h('nav', { class: 'crumb', 'aria-label': '位置' },
    h('a', { href: '#/sessions', text: '会话' }),
    project && [h('span', { text: '/' }), h('a', { href: '#/p/' + encodeURIComponent(project), text: names.projects?.[project] || project })],
    iss && [h('span', { text: '/' }), h('a', { href: '#/p/' + encodeURIComponent(iss.project_id) + '/i/' + encodeURIComponent(s.issue_id), text: iss.title })])
  const dd = (label, value) => value && [h('dt', { text: label }), h('dd', {}, value)]
  return h('header', { class: 'session-head' }, crumb,
    h('h1', { text: s.title || '未命名会话' }),
    h('div', { class: 'row' }, h('span', { class: 'chip', tone: st[1] }, ctx.mk(st[2] ?? 'todo'), st[0]),
      h('span', { class: 'chip', text: KIND[s.kind] ?? s.kind }), s.mode && h('span', { class: 'chip', text: MODE[s.mode] ?? s.mode }),
      s.pr && /^https?:\/\//.test(s.pr.url) && h('a', { class: 'btn', href: s.pr.url, target: '_blank', rel: 'noopener noreferrer' }, icon('code'), '打开 PR')),
    h('dl', { class: 'props session-props' },
      dd('成员', person(ctx, s, true)),
      dd('执行者', [s.executor, s.runtime && s.runtime !== s.executor ? `（${s.runtime}）` : ''].join('')),
      dd('模型', s.model),
      dd('起止', span(s) + duration(s)),
      dd('分支', [s.branch, s.base && `基线 ${String(s.base).slice(0, 10)}`].filter(Boolean).join('，')),
      dd('工作区', [names.projects?.[s.workspace_id] ? `「${names.projects[s.workspace_id]}」的代码工作区` : s.workspace_id, s.worktree && `worktree ${s.worktree}`].filter(Boolean).join('，')),
      dd('用量', usage(s.usage)),
      dd('脱敏', redaction(s))))
}

function drawSide(ctx, side, s, events) {
  const { h } = ctx
  const jump = (seq, label) => h('button', { class: 'linkish', text: label, onclick: () => {
    const el = document.getElementById('ev-' + seq)
    if (!el) return
    el.querySelector('details')?.setAttribute('open', '')
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el.classList.add('flash')
    setTimeout(() => el.classList.remove('flash'), 1400)
  } })
  const approvals = events.filter((e) => e.type === 'approval')
  const artifacts = events.filter((e) => e.type === 'artifact')
  side.replaceChildren(
    h('section', { class: 'side-card' }, h('h2', { text: '摘要' }),
      s.summary ? h('p', { class: 'prose' }, marked(ctx, s.summary)) : h('p', { class: 'help', text: '还没有压缩摘要或报告。' })),
    h('section', { class: 'side-card' }, h('h2', {}, '审批', h('span', { class: 'n', text: String(approvals.length) })),
      approvals.length ? h('ul', {}, approvals.map((e) => {
        const o = OUTCOME[e.outcome] ?? [e.outcome || '未答']
        return h('li', {}, h('span', { class: 'chip', tone: o[1] }, o[0]), jump(e.seq, e.tool || e.action || '审批'))
      })) : h('p', { class: 'help', text: '没有审批。' })),
    h('section', { class: 'side-card' }, h('h2', {}, '产物', h('span', { class: 'n', text: String(artifacts.length) })),
      artifacts.length ? h('ul', {}, artifacts.map((e) => h('li', {},
        e.kind === 'pr' && /^https?:\/\//.test(e.url ?? '') ? h('a', { href: e.url, target: '_blank', rel: 'noopener noreferrer', text: 'PR ' + (e.branch ?? '') })
          : jump(e.seq, e.kind === 'diff' ? `差异：${(e.files ?? []).length} 个文件` : ARTIFACT[e.kind] ?? e.kind)))) : h('p', { class: 'help', text: '没有产物。' })))
}
const ARTIFACT = { diff: '差异', pr: 'PR', files: '文件', delivery: '交付' }

/** One event of the transcript. */
function entry(ctx, e) {
  const { h, icon } = ctx
  const li = (cls, ...kids) => h('li', { class: 'ev ' + cls, id: 'ev-' + e.seq, 'data-seq': String(e.seq) }, h('span', { class: 'seq', text: '#' + e.seq }), ...kids)
  switch (e.type) {
    case 'message':
      return li('msg ' + (e.role === 'user' ? 'user' : 'assistant'), h('div', { class: 'who', text: e.role === 'user' ? '成员' : '模型' }), h('div', { class: 'bubble prose' }, marked(ctx, e.text ?? '')))
    case 'reasoning':
      return li('quiet', h('p', { class: 'help', text: e.omitted ? '思考内容未上传（组织策略）' : '' }), !e.omitted && e.text && h('details', {}, h('summary', { text: '思考' }), h('pre', {}, marked(ctx, e.text))))
    case 'tool': {
      const args = typeof e.args === 'string' ? e.args : JSON.stringify(e.args ?? {}, null, 2)
      const result = typeof e.result === 'string' ? e.result : e.result === undefined ? '' : JSON.stringify(e.result, null, 2)
      return li('tool' + (e.isError ? ' error' : ''), h('details', {},
        h('summary', {}, icon('code'), h('b', { text: e.tool ?? '工具' }), h('span', { class: 'brief' }, marked(ctx, oneLine(args))),
          e.isError && h('span', { class: 'chip', tone: 'danger', text: '出错' })),
        h('div', { class: 'tool-body' }, h('div', { class: 'help', text: '参数' }), h('pre', {}, marked(ctx, args)),
          result && [h('div', { class: 'help', text: '结果' + (e.truncated ? '（太长，只留头尾）' : '') }), h('pre', {}, marked(ctx, result))])))
    }
    case 'subagent':
      return li('tool', h('details', {},
        h('summary', {}, icon('spark'), h('b', { text: '子代理 ' + (e.agent ?? '') }), h('span', { class: 'brief', text: [e.status, e.steps != null && e.steps + ' 步'].filter(Boolean).join(' · ') })),
        h('div', { class: 'tool-body' }, e.args && h('pre', {}, marked(ctx, typeof e.args === 'string' ? e.args : JSON.stringify(e.args, null, 2))),
          e.answer && [h('div', { class: 'help', text: '回答' }), h('pre', {}, marked(ctx, String(e.answer)))])))
    case 'compaction':
      return li('quiet', h('details', {}, h('summary', { text: '上下文已压缩，这是压缩摘要' }), h('p', { class: 'prose' }, marked(ctx, e.text ?? ''))))
    case 'notice':
      return li('quiet', h('p', { class: 'help' }, marked(ctx, e.text ?? '')))
    case 'approval': {
      const o = OUTCOME[e.outcome] ?? [e.outcome || '未答']
      return li('approval', h('div', { class: 'approval-card', tone: (OUTCOME[e.outcome] ?? [])[1] },
        h('div', { class: 'row' }, ctx.mk('wait'), h('b', { text: '审批：' + (e.tool || e.action || '') }), h('span', { class: 'chip', tone: o[1] }, o[0]),
          h('span', { class: 'help', text: [ANSWERED[e.answeredIn] ?? e.answeredIn, e.device && '设备 ' + e.device].filter(Boolean).join('，') })),
        e.reason && h('p', {}, marked(ctx, e.reason))))
    }
    case 'artifact':
      return li('artifact', artifact(ctx, e))
    case 'report':
      return li('quiet', h('div', { class: 'side-card' }, h('h2', { text: '报告' }), h('p', { class: 'prose' }, marked(ctx, e.text ?? e.summary ?? JSON.stringify(e)))))
    case 'revise':
      return li('quiet', h('p', { class: 'help', text: `修订了第 ${e.ref} 条：` }), e.entry ? h('ol', { class: 'transcript nested' }, entry(ctx, { ...e.entry, seq: e.seq + '·' })) : null)
    default:
      return li('quiet', h('details', {}, h('summary', { text: e.type }), h('pre', {}, marked(ctx, JSON.stringify(e, null, 2)))))
  }
}

function artifact(ctx, e) {
  const { h, icon } = ctx
  if (e.kind === 'pr') {
    return h('div', { class: 'round' }, h('div', { class: 'top' }, icon('code'), h('b', { text: 'PR' }), e.state && h('span', { class: 'chip', text: e.state }),
      /^https?:\/\//.test(e.url ?? '') && h('a', { class: 'btn primary', href: e.url, target: '_blank', rel: 'noopener noreferrer', text: '打开 PR' })),
    e.branch && h('p', { class: 'help', text: '分支 ' + e.branch }))
  }
  if (e.kind === 'diff') {
    const files = e.files ?? []
    const changes = { added: ['新增', 'done'], A: ['新增', 'done'], modified: ['修改', 'waiting'], M: ['修改', 'waiting'], deleted: ['删除', 'danger'], D: ['删除', 'danger'], renamed: ['改名'], R: ['改名'] }
    return h('div', { class: 'session-diff' },
      h('p', { class: 'help', text: `代码差异：${files.length} 个文件${e.branch ? '，分支 ' + e.branch : ''}${e.base ? '，基线 ' + String(e.base).slice(0, 10) : ''}${e.uncommitted ? '，含未提交改动' : ''}。打码的行按打码后的样子显示，仓库里的代码不受影响。` }),
      files.map((f) => h('div', { class: 'file' },
        h('div', { class: 'top' }, h('span', { text: (f.oldPath && f.oldPath !== f.path ? f.oldPath + ' → ' : '') + f.path }),
          chip(ctx, changes[f.status] ?? [f.status]),
          (f.added || f.removed) ? h('span', { class: 'help', text: `+${f.added ?? 0} −${f.removed ?? 0}` }) : null),
        f.binary ? h('p', { class: 'help pad', text: '二进制文件' }) : f.tooBig ? h('p', { class: 'help pad', text: '文件太大，没有显示差异' })
          : f.text && h('pre', {}, diffLines(f.text).map(([op, line]) => h('span', { class: op }, marked(ctx, line)))))))
  }
  if (e.kind === 'files') return h('div', {}, h('b', { text: '文件' }), h('ul', { class: 'paths' }, (e.files ?? e.paths ?? []).map((p) => h('li', { text: typeof p === 'string' ? p : p.path }))))
  return h('details', {}, h('summary', { text: ARTIFACT[e.kind] ?? e.kind ?? '产物' }), h('pre', {}, marked(ctx, JSON.stringify(e, null, 2))))
}

/** A unified diff's lines with their op, headers dropped. */
function diffLines(text) {
  return String(text).replace(/\n$/, '').split('\n')
    .filter((l) => !/^(diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(l))
    .map((l) => [l.startsWith('@@') ? 'hunk' : l[0] === '+' ? 'add' : l[0] === '-' ? 'remove' : 'ctx', l])
}

/** Text with each redaction placeholder drawn as a mark that says what it hides, never what it was. */
export function marked(ctx, text) {
  const { h } = ctx
  const out = []
  let at = 0
  const s = String(text)
  for (const m of s.matchAll(MARK_RE)) {
    if (m.index > at) out.push(s.slice(at, m.index))
    const kind = m[3] ? 'SECRET' : m[1]
    const label = m[3] ? '密钥 ' + m[3] : (REDACTED[kind] ?? kind)
    out.push(h('span', { class: 'redact', 'data-kind': kind, title: `已打码的${REDACTED[kind] ?? kind}（${m[0]}）：同一个值在组织里打成同一个记号`, text: label + (m[2] ? ' ' + m[2].slice(0, 4) : '') }))
    at = m.index + m[0].length
  }
  if (at < s.length) out.push(s.slice(at))
  return out
}

const chip = (ctx, [label, tone] = []) => label && ctx.h('span', { class: 'chip', tone }, label)
const oneLine = (s) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > 140 ? t.slice(0, 140) + '…' : t }
function person(ctx, s, big = false) {
  const { h } = ctx
  const label = s.member_name || s.member
  let hue = 0
  for (const c of s.member) hue = (hue * 31 + c.charCodeAt(0)) % 360
  return h('span', { class: 'who-inline' },
    h('span', { class: 'person' + (big ? '' : ' sm'), style: { '--hue': String(hue) }, 'aria-hidden': 'true', text: [...label][0]?.toUpperCase() ?? '?' }),
    h('span', { text: label }), s.member_left && h('span', { class: 'chip', text: '已离开' }))
}
const when = (at) => {
  const d = new Date(at)
  return isNaN(d) ? '' : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const span = (s) => when(s.started_at) + (s.ended_at ? ' – ' + when(s.ended_at) : s.status === 'running' || s.status === 'idle' ? ' 起' : '')
function duration(s) {
  if (!s.ended_at) return ''
  const m = Math.round((new Date(s.ended_at) - new Date(s.started_at)) / 60000)
  if (!(m >= 0)) return ''
  return m < 60 ? `，${Math.max(m, 1)} 分钟` : `，${Math.floor(m / 60)} 小时 ${m % 60} 分`
}
function usage(u) {
  if (!u || typeof u !== 'object') return ''
  const n = (v) => (typeof v === 'number' ? v.toLocaleString('zh-CN') : null)
  return [n(u.input_tokens ?? u.inputTokens) && '输入 ' + n(u.input_tokens ?? u.inputTokens), n(u.output_tokens ?? u.outputTokens) && '输出 ' + n(u.output_tokens ?? u.outputTokens),
    n(u.tokens) && n(u.tokens) + ' token'].filter(Boolean).join('，')
}
function redaction(s) {
  const hits = { ...(s.redaction?.hits ?? {}) }
  for (const [k, v] of Object.entries(s.ner_hits ?? {})) hits[k] = (hits[k] ?? 0) + v
  const parts = Object.entries(hits).filter(([, v]) => v > 0).map(([k, v]) => `${REDACTED[k] ?? k} ${v} 处`)
  return [parts.length ? parts.join('，') : '没有打码', s.ner_state === 'skipped' ? '服务端人名识别未执行' : s.ner_state === 'done' ? '已过服务端人名识别' : ''].filter(Boolean).join('；')
}
