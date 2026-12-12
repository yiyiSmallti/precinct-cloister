// The 邀请成员 page, for directory administrators: invite a member by account and name, then pick up the single-use
// invite code (access's pickup page, on this origin) and hand it to them. Lists my invites; open ones can be revoked.
// Texts from the server only ever go in as text.
const STATE = {
  open: ['待使用', 'running'],
  used: ['已加入', 'done'],
  revoked: ['已撤销'],
  expired: ['已过期']
}
const DEVICE = {
  pending: ['设备待审批', 'waiting'],
  approved: ['设备已批准', 'done'],
  rejected: ['设备已拒绝', 'danger'],
  revoked: ['设备已撤销', 'danger']
}

export async function showMembers(main, { h, api, toast, unauthorized }) {
  const page = h('section', { class: 'page members', 'aria-labelledby': 'members-title' })
  const field = (label, control, help) =>
    h('label', { class: 'field' }, label, control, help && h('small', { class: 'help', text: help }))
  const result = h('div', { class: 'invite-result', 'aria-live': 'polite' })
  const listWrap = h('div', { class: 'invite-list-wrap' })
  const countChip = h('span', { class: 'chip', hidden: true })
  const submitBtn = h('button', { class: 'btn primary', type: 'submit', text: '创建邀请' })

  const form = h('form', { class: 'invite-form', onsubmit: (e) => { e.preventDefault(); create() } },
    field('账号', h('input', {
      type: 'text', name: 'org_user_id', required: true, maxlength: 64,
      pattern: '[A-Za-z0-9_.@\\-]+', autocomplete: 'off', placeholder: '比如：zhangsan'
    }), '成员在组织里的账号（字母、数字与 _.@-），加入后不能改'),
    h('div', { class: 'invite-two' },
      field('名字', h('input', { type: 'text', name: 'display_name', required: true, maxlength: 64, placeholder: '比如：张三' })),
      field('部门（可选）', h('input', { type: 'text', name: 'department', maxlength: 64, placeholder: '可不填' }))),
    h('div', { class: 'form-actions' }, submitBtn))

  const createPanel = h('section', { class: 'panel', 'aria-labelledby': 'invite-create-title' },
    h('div', { class: 'panel-head' }, h('h2', { id: 'invite-create-title', text: '新邀请' })),
    form,
    result)

  const refreshBtn = h('button', { class: 'btn', type: 'button', text: '刷新', onclick: () => load(true) })
  const listPanel = h('section', { class: 'panel', 'aria-labelledby': 'invite-list-title' },
    h('div', { class: 'panel-head' },
      h('h2', { id: 'invite-list-title' }, '我发出的邀请', countChip),
      refreshBtn),
    listWrap)

  page.append(
    h('header', { class: 'page-head' },
      h('h1', { id: 'members-title', text: '邀请成员' }),
      h('p', { text: '邀请只能用一次：创建后点「领取邀请码」得到邀请码和加入链接，私下交给本人。成员用它让第一台 Alcove 加入；之后的设备由已加入的设备担保加入，不需要新的邀请。' })),
    createPanel,
    listPanel)
  main.replaceChildren(page)

  const value = (key) => (form.elements[key]?.value ?? '').trim()
  let busy = false
  async function create() {
    if (busy) return
    busy = true
    submitBtn.disabled = true
    submitBtn.textContent = '正在创建…'
    try {
      const body = { org_user_id: value('org_user_id'), display_name: value('display_name') }
      if (value('department')) body.department = value('department')
      const inv = await api('POST', '/v1/project/web/directory/invites', body)
      form.reset()
      result.replaceChildren(h('div', { class: 'invite-created' },
        h('div', { class: 'invite-created-main' },
          h('b', { text: `已为 ${inv.display_name}（${inv.org_user_id}）创建邀请` }),
          h('small', { text: inv.pickup_url ? '在新页面领取邀请码，只能领取一次；关闭后无法再看到。' : '邀请已创建。' })),
        inv.pickup_url && h('a', {
          class: 'btn primary', href: inv.pickup_url, target: '_blank', rel: 'noopener noreferrer', text: '领取邀请码'
        })))
      toast('邀请已创建')
      await load()
    } catch (e) {
      if (!unauthorized(e)) toast(e.message, 'danger')
    } finally {
      busy = false
      submitBtn.disabled = false
      submitBtn.textContent = '创建邀请'
    }
  }

  async function revoke(inv) {
    if (!confirm(`撤销给 ${inv.display_name}（${inv.org_user_id}）的邀请？`)) return
    try {
      await api('DELETE', '/v1/project/web/directory/invites/' + encodeURIComponent(inv.invite_id))
      toast('邀请已撤销')
      await load()
    } catch (e) {
      if (!unauthorized(e)) toast(e.message, 'danger')
    }
  }

  function row(inv) {
    const at = new Date(inv.created_at)
    const exp = new Date(inv.expires_at)
    const [stateLabel, stateTone] = STATE[inv.state] ?? [inv.state]
    const [devLabel, devTone] = inv.device_state ? (DEVICE[inv.device_state] ?? [inv.device_state]) : []
    const times = [
      !Number.isNaN(+at) && (at.toLocaleString('zh-CN') + ' 创建'),
      inv.state === 'open' && !Number.isNaN(+exp) && (exp.toLocaleDateString('zh-CN') + ' 过期')
    ].filter(Boolean).join(' · ')

    return h('li', { class: 'invite-row' },
      h('div', { class: 'invite-main' },
        h('div', { class: 'invite-who' },
          h('b', { text: inv.display_name }),
          h('span', { class: 'invite-account', text: inv.org_user_id + (inv.department ? ' · ' + inv.department : '') }),
          h('span', { class: 'chip', tone: stateTone, text: stateLabel }),
          inv.state === 'open' && h('span', { class: 'chip', text: inv.pickup_state === 'claimed' ? '已领取' : '未领取' }),
          devLabel && h('span', { class: 'chip', tone: devTone, text: devLabel })),
        times && h('small', { class: 'invite-time', text: times })),
      (inv.pickup_url || inv.state === 'open') && h('div', { class: 'invite-actions' },
        inv.pickup_url && h('a', { class: 'btn', href: inv.pickup_url, target: '_blank', rel: 'noopener noreferrer', text: '领取邀请码' }),
        inv.state === 'open' && h('button', { class: 'btn quiet danger', type: 'button', text: '撤销', onclick: () => revoke(inv) })))
  }

  async function load(manual = false) {
    refreshBtn.disabled = true
    let data
    try {
      data = await api('GET', '/v1/project/web/directory/invites?limit=100')
    } catch (e) {
      refreshBtn.disabled = false
      if (!page.isConnected || unauthorized(e)) return
      countChip.hidden = true
      listWrap.replaceChildren(h('div', { class: 'invite-error', role: 'alert' },
        h('span', { text: '读取失败：' + e.message }),
        h('button', { class: 'btn', type: 'button', text: '重试', onclick: () => load() })))
      return
    }
    refreshBtn.disabled = false
    if (!page.isConnected) return
    countChip.textContent = String(data.invites.length)
    countChip.hidden = data.invites.length === 0
    listWrap.replaceChildren(data.invites.length
      ? h('ul', { class: 'invite-list' }, ...data.invites.map(row))
      : h('p', { class: 'invite-empty', text: '还没有发出邀请。' }))
    if (manual) toast('已刷新')
  }

  listWrap.append(h('p', { class: 'invite-empty', text: '正在读取…' }))
  await load()
}
