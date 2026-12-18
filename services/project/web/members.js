// The 邀请成员 page, for directory administrators: invite an existing deviceless member (chosen from the directory
// dropdown) or a new account by ID and name, then pick up the single-use invite code (access's pickup page, on this
// origin) and hand it to them. Lists my invites (an organization administrator sees everyone's); open ones can be revoked.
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
const MANUAL = '__new__'

export async function showMembers(main, { h, api, toast, unauthorized, me }) {
  const orgAdmin = Boolean(me?.is_org_admin)
  const page = h('section', { class: 'page members', 'aria-labelledby': 'members-title' })
  const field = (label, control, help) =>
    h('label', { class: 'field' }, label, control, help && h('small', { class: 'help', text: help }))
  const result = h('div', { class: 'invite-result', 'aria-live': 'polite' })
  const listWrap = h('div', { class: 'invite-list-wrap' })
  const countChip = h('span', { class: 'chip', hidden: true })
  const submitBtn = h('button', { class: 'btn primary', type: 'submit', text: '创建邀请' })

  const accountSelect = h('select', { name: 'account_pick', required: true },
    h('option', { value: '', text: '正在读取连廊已有账号…' }),
    h('option', { value: MANUAL, text: '＋ 手动输入新账号…' }))
  const manualInput = h('input', {
    type: 'text', name: 'org_user_id', maxlength: 64, hidden: true,
    pattern: '[A-Za-z0-9_.@\\-]+', autocomplete: 'off', placeholder: '比如：zhangsan'
  })
  const accountHelp = h('small', { class: 'help', text: '从连廊已有但尚未接入 Alcove 设备的账号中选择，或切换为手动输入新账号' })
  const nameInput = h('input', { type: 'text', name: 'display_name', required: true, maxlength: 64, placeholder: '比如：张三' })
  const deptInput = h('input', { type: 'text', name: 'department', maxlength: 64, placeholder: '可不填' })

  let candidates = new Map()
  let lastAutoFilled = false

  function syncAccountMode(focusManual = false) {
    const pick = accountSelect.value
    const manual = pick === MANUAL
    manualInput.hidden = !manual
    manualInput.required = manual
    if (manual) {
      accountHelp.textContent = '成员在组织里的账号（字母、数字与 _.@-），加入后不能改'
      if (lastAutoFilled) {
        nameInput.value = ''
        deptInput.value = ''
        lastAutoFilled = false
      }
      if (focusManual) manualInput.focus()
      return
    }
    accountHelp.textContent = '从连廊已有但尚未接入 Alcove 设备的账号中选择，或切换为手动输入新账号'
    const member = candidates.get(pick)
    if (member) {
      nameInput.value = member.display_name || ''
      deptInput.value = member.department || ''
      lastAutoFilled = true
    } else if (lastAutoFilled) {
      nameInput.value = ''
      deptInput.value = ''
      lastAutoFilled = false
    }
  }
  accountSelect.addEventListener('change', () => syncAccountMode(true))

  const accountField = h('label', { class: 'field' },
    '账号',
    h('div', { class: 'invite-account-pick' }, accountSelect, manualInput),
    accountHelp)

  const form = h('form', { class: 'invite-form', onsubmit: (e) => { e.preventDefault(); create() } },
    accountField,
    h('div', { class: 'invite-two' },
      field('名字', nameInput),
      field('部门（可选）', deptInput)),
    h('div', { class: 'form-actions' }, submitBtn))

  const createPanel = h('section', { class: 'panel', 'aria-labelledby': 'invite-create-title' },
    h('div', { class: 'panel-head' }, h('h2', { id: 'invite-create-title', text: '新邀请' })),
    form,
    result)

  const refreshBtn = h('button', { class: 'btn', type: 'button', text: '刷新', onclick: () => reloadAll(true) })
  const listPanel = h('section', { class: 'panel', 'aria-labelledby': 'invite-list-title' },
    h('div', { class: 'panel-head' },
      h('h2', { id: 'invite-list-title' }, orgAdmin ? '组织的邀请' : '我发出的邀请', countChip),
      refreshBtn),
    listWrap)

  page.append(
    h('header', { class: 'page-head' },
      h('h1', { id: 'members-title', text: '邀请成员' }),
      h('p', { text: '邀请只能用一次：创建后点「领取邀请码」得到邀请码和加入链接，私下交给本人。成员加入后，如显示「设备待审批」，请先向本人核实申请，再点击「批准设备」。后续设备由已加入的设备担保加入。' }),
      orgAdmin && h('p', {}, '扫码加入等不经过邀请的设备，在', h('a', { href: '#/devices', text: '设备与成员' }), '里批准或拒绝。')),
    createPanel,
    listPanel)
  main.replaceChildren(page)

  function renderCandidates(members) {
    const prev = accountSelect.value
    candidates = new Map(members.map((m) => [m.org_user_id, m]))
    const available = members.filter((m) => !m.has_open_invite)
    const opts = [
      h('option', {
        value: '',
        text: members.length
          ? (available.length ? `选择连廊已有账号（${available.length} 人可邀请）…` : '连廊已有无设备账号均已有待使用邀请')
          : '暂无待接入设备的连廊已有账号'
      }),
      ...members.map((m) => h('option', {
        value: m.org_user_id,
        disabled: Boolean(m.has_open_invite),
        text: `${m.display_name || m.org_user_id}（${m.org_user_id}）` +
          (m.department ? ' · ' + m.department : '') +
          (m.has_open_invite ? ' — 已有待使用邀请' : m.has_left ? ' — 已退出，可重新邀请' : '')
      })),
      h('option', { value: MANUAL, text: '＋ 手动输入新账号…' })
    ]
    accountSelect.replaceChildren(...opts)
    if (prev === MANUAL || (!available.length && !prev)) {
      accountSelect.value = MANUAL
    } else if (prev && candidates.has(prev) && !candidates.get(prev).has_open_invite) {
      accountSelect.value = prev
    } else {
      accountSelect.value = ''
    }
    syncAccountMode(false)
  }

  async function loadCandidates() {
    try {
      const data = await api('GET', '/v1/project/web/directory/members?invitable=1&limit=100')
      if (!page.isConnected) return
      renderCandidates(data.members ?? [])
    } catch (e) {
      if (!page.isConnected || unauthorized(e)) return
      candidates = new Map()
      accountSelect.replaceChildren(
        h('option', { value: MANUAL, text: '＋ 手动输入新账号…' }))
      accountSelect.value = MANUAL
      syncAccountMode(false)
    }
  }

  const value = (key) => (form.elements[key]?.value ?? '').trim()
  let busy = false
  async function create() {
    if (busy) return
    const orgUserId = accountSelect.value === MANUAL ? value('org_user_id') : accountSelect.value
    if (!orgUserId) {
      accountSelect.focus()
      toast('请先选择账号或切换为手动输入新账号', 'danger')
      return
    }
    busy = true
    submitBtn.disabled = true
    submitBtn.textContent = '正在创建…'
    try {
      const body = { org_user_id: orgUserId, display_name: value('display_name') }
      if (value('department')) body.department = value('department')
      const inv = await api('POST', '/v1/project/web/directory/invites', body)
      form.reset()
      lastAutoFilled = false
      result.replaceChildren(h('div', { class: 'invite-created' },
        h('div', { class: 'invite-created-main' },
          h('b', { text: `已为 ${inv.display_name}（${inv.org_user_id}）创建邀请` }),
          h('small', { text: inv.pickup_url ? '在新页面领取邀请码，只能领取一次；关闭后无法再看到。' : '邀请已创建。' })),
        inv.pickup_url && h('a', {
          class: 'btn primary', href: inv.pickup_url, target: '_blank', rel: 'noopener noreferrer', text: '领取邀请码'
        })))
      toast('邀请已创建')
      await reloadAll(false)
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
      await reloadAll(false)
    } catch (e) {
      if (!unauthorized(e)) toast(e.message, 'danger')
    }
  }

  async function approve(inv, button) {
    if (!confirm(`确认是 ${inv.display_name}（${inv.org_user_id}）本人申请加入，并批准这台设备访问组织？`)) return
    button.disabled = true
    button.textContent = '正在批准…'
    try {
      await api('POST', '/v1/project/web/directory/invites/' + encodeURIComponent(inv.invite_id) + '/approve')
      toast(`${inv.display_name} 的设备已批准`)
    } catch (e) {
      if (unauthorized(e)) return
      toast('未能批准设备，请核对最新状态。' + e.message, 'danger')
    }
    await reloadAll(false)
  }

  function row(inv) {
    const pending = inv.state === 'used' && inv.device_state === 'pending'
    const at = new Date(inv.created_at)
    const exp = new Date(inv.expires_at)
    const [stateLabel, stateTone] = STATE[inv.state] ?? [inv.state]
    const [devLabel, devTone] = inv.device_state ? (DEVICE[inv.device_state] ?? [inv.device_state]) : []
    const times = [
      !Number.isNaN(+at) && (at.toLocaleString('zh-CN') + ' 创建'),
      orgAdmin && !inv.mine && inv.created_by_name && ('由 ' + inv.created_by_name + ' 发出'),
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
      (pending || inv.pickup_url || inv.state === 'open') && h('div', { class: 'invite-actions' },
        pending && h('button', { class: 'btn primary', type: 'button', text: '批准设备', onclick: e => approve(inv, e.currentTarget) }),
        inv.pickup_url && h('a', { class: 'btn', href: inv.pickup_url, target: '_blank', rel: 'noopener noreferrer', text: '领取邀请码' }),
        inv.state === 'open' && h('button', { class: 'btn quiet danger', type: 'button', text: '撤销', onclick: () => revoke(inv) })))
  }

  async function loadInvites() {
    let data
    try {
      data = await api('GET', '/v1/project/web/directory/invites?limit=100')
    } catch (e) {
      if (!page.isConnected || unauthorized(e)) return false
      countChip.hidden = true
      listWrap.replaceChildren(h('div', { class: 'invite-error', role: 'alert' },
        h('span', { text: '读取失败：' + e.message }),
        h('button', { class: 'btn', type: 'button', text: '重试', onclick: () => reloadAll(false) })))
      return false
    }
    if (!page.isConnected) return false
    countChip.textContent = String(data.invites.length)
    countChip.hidden = data.invites.length === 0
    listWrap.replaceChildren(data.invites.length
      ? h('ul', { class: 'invite-list' }, ...data.invites.map(row))
      : h('p', { class: 'invite-empty', text: '还没有发出邀请。' }))
    return true
  }

  async function reloadAll(manual = false) {
    refreshBtn.disabled = true
    const [ok] = await Promise.all([loadInvites(), loadCandidates()])
    refreshBtn.disabled = false
    if (manual && ok && page.isConnected) toast('已刷新')
  }

  listWrap.append(h('p', { class: 'invite-empty', text: '正在读取…' }))
  await reloadAll(false)
}
