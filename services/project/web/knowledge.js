// The 知识 tab (ADR 0008 决定 5): what the org bot wrote into org:knowledge waits here as pending revisions until
// a member with knowledge.review approves it (it then replaces the entry whole) or rejects it. Everyone in the org
// can read the queue. Texts from the server only ever go in as text.
const STATES = [['proposed', '待评审'], ['approved', '已生效'], ['rejected', '已驳回']]

export async function showKnowledge(main, { h, api, toast, unauthorized }) {
  let state = 'proposed'
  const page = h('section', { class: 'release-catalog knowledge', 'aria-label': '知识' })
  const tabs = h('div', { class: 'seg', role: 'group', 'aria-label': '状态' })
  const body = h('div', { class: 'knowledge-list' })
  const note = (s) => h('p', { class: 'release-note', text: s })
  page.append(h('div', { class: 'release-heading' }, h('h1', { text: '知识' }), tabs), body)
  main.replaceChildren(page)

  function drawTabs() {
    tabs.replaceChildren(...STATES.map(([k, label]) =>
      h('button', { 'aria-pressed': state === k ? 'true' : 'false', text: label, onclick: () => { state = k; list() } })))
  }

  async function list() {
    drawTabs()
    body.replaceChildren(note('正在读取…'))
    let data
    try {
      data = await api('GET', '/v1/org/knowledge/revisions?state=' + state)
    } catch (e) {
      if (!page.isConnected || unauthorized(e)) return
      body.replaceChildren(note('读取失败：' + e.message), h('button', { class: 'btn', text: '重试', onclick: list }))
      return
    }
    if (!page.isConnected) return
    if (!data.revisions.length) {
      body.replaceChildren(note(state === 'proposed' ? '没有待评审的知识。总 bot 整理出新知识后会出现在这里。' : '这里还没有内容。'))
      return
    }
    body.replaceChildren(...data.revisions.map((r) => card(r, data.may_review)))
  }

  function card(r, mayReview) {
    const detail = h('div', { class: 'knowledge-detail', hidden: true })
    const at = new Date(r.created_at)
    const article = h('article', { class: 'release-project knowledge-card' },
      h('h2', {}, h('button', { class: 'linkish', 'aria-expanded': 'false', text: r.target,
        onclick: (e) => toggle(e.currentTarget, r, detail, mayReview) })),
      h('div', { class: 'release-repo' },
        h('p', { text: r.reason }),
        h('p', { class: 'release-note', text: '由 ' + r.author + (Number.isNaN(+at) ? '' : ' 于 ' + at.toLocaleString('zh-CN')) + ' 提交' }),
        r.changed_since_write && h('span', { class: 'chip', 'data-tone': 'stuck', text: '内容已在提交后变化' }),
        r.source_count > 0 && h('span', { class: 'chip', text: `来源：${r.source_count} 段会话` })),
      detail)
    return article
  }

  async function toggle(button, r, detail, mayReview) {
    if (!detail.hidden) {
      detail.hidden = true
      button.setAttribute('aria-expanded', 'false')
      return
    }
    detail.hidden = false
    button.setAttribute('aria-expanded', 'true')
    detail.replaceChildren(note('正在读取内容…'))
    let d
    try {
      d = await api('GET', '/v1/org/knowledge/revisions/' + encodeURIComponent(r.id))
    } catch (e) {
      if (unauthorized(e)) return
      detail.replaceChildren(note('读取失败：' + e.message))
      return
    }
    const pane = (title, text) => h('div', { class: 'knowledge-pane' }, h('h3', { text: title }), h('pre', { text: text ?? '' }))
    const actions = d.revision.state === 'proposed' && mayReview && h('div', { class: 'knowledge-actions' },
      h('button', { class: 'btn primary', text: '批准', onclick: () => decide(r, 'approve') }),
      h('button', { class: 'btn danger', text: '驳回', onclick: () => decide(r, 'reject') }))
    // replaceChildren would print a false or null as text: only what is there goes in.
    detail.replaceChildren(...[
      d.changed_since_write && note('这一条提交之后，条目又被改过：批准会用下面右侧的内容整份替换现在的内容。'),
      h('div', { class: 'knowledge-diff' }, pane(d.current ? '现在的内容' : '现在没有这个条目', d.current?.content), pane('提交的内容', d.revision.content)),
      sources(d.sources ?? []),
      actions || (d.revision.state === 'proposed' && note('需要知识评审权限才能批准或驳回，请联系组织管理员。'))].filter(Boolean))
  }

  // ADR 0013 第 8 节: where the revision came from. Everyone reviewing sees the excerpt; the session itself opens only
  // for whoever may read it — the others see 「只能看摘录」 and no address.
  function sources(list) {
    if (!list.length) return null
    return h('section', { class: 'knowledge-sources', 'aria-label': '来源' },
      h('h3', { text: '来源' }),
      ...list.map((s) => h('div', { class: 'knowledge-source', 'data-can-open': s.can_open ? 'true' : 'false' },
        h('p', { class: 'release-note' },
          s.can_open
            ? h('a', { href: '#/s/' + encodeURIComponent(s.session_id), class: 'source-link', text: `会话「${s.session_title || s.session_id}」第 ${s.from_seq}–${s.to_seq} 条` })
            : h('span', { text: `一段会话的第 ${s.from_seq}–${s.to_seq} 条` }),
          h('span', { text: s.from === 'suggestion' ? '（成员在会话里提为知识）' : '（总 bot 读的会话摘要）' }),
          !s.can_open && h('span', { class: 'chip', text: '你没有这个会话的查看权限，只能看摘录' })),
        h('pre', { class: 'excerpt', text: s.excerpt }))))
  }

  async function decide(r, action) {
    try {
      await api('POST', '/v1/org/knowledge/revisions/' + encodeURIComponent(r.id) + '/' + action, {})
      toast(action === 'approve' ? '已批准，知识已生效' : '已驳回')
      list()
    } catch (e) {
      if (!unauthorized(e)) toast(e.message, 'danger')
    }
  }

  await list()
}
