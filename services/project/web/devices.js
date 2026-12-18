// The 设备与成员 page, for organization administrators: approve or reject devices waiting for approval, revoke an
// approved device, and remove a member. Access checks the administrator again on every call and audits them as the
// actor. Texts from the server only ever go in as text.
const PLATFORM = { macos: 'Mac', windows: 'Windows', linux: 'Linux', ios: 'iPhone', android: 'Android' }
const ROLE = { org_owner: '组织所有者', org_admin: '组织管理员', dept_lead: '部门负责人' }

/** What went wrong, in words for the administrator (the server's own messages are for developers). */
function say(e) {
  if (e.status === 403) return '没有权限：只有组织管理员能做这件事，而且不能处理角色比自己高的成员。'
  if (e.status === 404) return '找不到这台设备或这位成员，可能已经被别人处理了。'
  if (e.status === 409) return '状态已经变了，页面已刷新，请再看一下。'
  if (e.status === 502 || e.status === 503) return '连廊暂时连不上组织服务，请稍后再试。'
  return '没有成功，请稍后再试。'
}

const when = (iso) => {
  const at = new Date(iso)
  return Number.isNaN(+at) ? '' : at.toLocaleString('zh-CN')
}

export async function showDevices(main, { h, api, toast, unauthorized, me }) {
  const page = h('section', { class: 'page members', 'aria-labelledby': 'devices-title' })
  const pendingWrap = h('div', { class: 'invite-list-wrap' }, h('p', { class: 'invite-empty', text: '正在读取…' }))
  const membersWrap = h('div', { class: 'invite-list-wrap' })
  const pendingChip = h('span', { class: 'chip', tone: 'waiting', hidden: true })
  const membersChip = h('span', { class: 'chip', hidden: true })
  const refreshBtn = h('button', { class: 'btn', type: 'button', text: '刷新', onclick: () => load(true) })

  page.append(
    h('header', { class: 'page-head' },
      h('h1', { id: 'devices-title', text: '设备与成员' }),
      h('p', { text: '批准设备前，请先向本人核实是他在申请。撤销设备后，那台电脑上的组织数据会被清除；移除成员会让这个人的所有设备退出组织。' })),
    h('section', { class: 'panel', 'aria-labelledby': 'devices-pending-title' },
      h('div', { class: 'panel-head' }, h('h2', { id: 'devices-pending-title' }, '待批准的设备', pendingChip), refreshBtn),
      pendingWrap),
    h('section', { class: 'panel', 'aria-labelledby': 'devices-members-title' },
      h('div', { class: 'panel-head' }, h('h2', { id: 'devices-members-title' }, '成员和已批准的设备', membersChip)),
      membersWrap))
  main.replaceChildren(page)

  const who = (m) => `${m.display_name}（${m.org_user_id}）`
  const deviceLabel = (d) => d.name + (PLATFORM[d.platform] ? ' · ' + PLATFORM[d.platform] : '')

  async function act(button, path, done) {
    button.disabled = true
    try {
      await api('POST', path)
      toast(done)
    } catch (e) {
      if (unauthorized(e)) return
      toast(say(e), 'danger')
    }
    await load(false)
  }

  function decide(m, d, action, button) {
    const device = encodeURIComponent(d.device_id)
    if (action === 'approve') {
      if (!confirm(`确认是 ${who(m)} 本人在申请，并批准「${d.name}」加入组织？`)) return
      return act(button, `/v1/project/web/directory/admin/devices/${device}/approve`, `已批准 ${m.display_name} 的「${d.name}」`)
    }
    if (action === 'reject') {
      if (!confirm(`拒绝 ${who(m)} 的「${d.name}」？这台设备不能再用这次申请加入组织。`)) return
      return act(button, `/v1/project/web/directory/admin/devices/${device}/reject`, `已拒绝 ${m.display_name} 的「${d.name}」`)
    }
    if (!confirm(`撤销 ${who(m)} 的「${d.name}」？\n\n这台设备会马上退出组织，设备上的组织数据会被清除。这一步不能撤回，之后要重新申请并批准才能再用。`)) return
    return act(button, `/v1/project/web/directory/admin/devices/${device}/revoke`, `已撤销 ${m.display_name} 的「${d.name}」`)
  }

  function remove(m, button) {
    const typed = prompt(`移除成员 ${who(m)}？\n\n这个人的所有设备都会退出并删除组织文件夹，他在组织里的登录也会失效。这一步不能撤回。\n\n确定的话，请输入他的账号「${m.org_user_id}」：`)
    if (typed === null) return
    if (typed.trim() !== m.org_user_id) {
      toast('输入的账号不对，没有移除。', 'danger')
      return
    }
    return act(button, `/v1/project/web/directory/admin/members/${encodeURIComponent(m.org_user_id)}/remove`, `已移除 ${m.display_name}`)
  }

  const btn = (text, cls, onclick) => h('button', { class: 'btn ' + cls, type: 'button', text, onclick: (e) => onclick(e.currentTarget) })

  function pendingRow({ m, d }) {
    return h('li', { class: 'invite-row' },
      h('div', { class: 'invite-main' },
        h('div', { class: 'invite-who' },
          h('b', { text: m.display_name }),
          h('span', { class: 'invite-account', text: m.org_user_id + (m.department ? ' · ' + m.department : '') }),
          h('span', { class: 'chip', text: deviceLabel(d) })),
        h('small', { class: 'invite-time', text: when(d.registered_at) + ' 申请' })),
      h('div', { class: 'invite-actions' },
        btn('批准', 'primary', (b) => decide(m, d, 'approve', b)),
        btn('拒绝', 'quiet danger', (b) => decide(m, d, 'reject', b))))
  }

  function memberRow(m) {
    const approved = m.devices.filter((d) => d.state === 'approved')
    const self = m.org_user_id === me?.user_id
    return h('li', { class: 'invite-row' },
      h('div', { class: 'invite-main' },
        h('div', { class: 'invite-who' },
          h('b', { text: m.display_name }),
          h('span', { class: 'invite-account', text: m.org_user_id + (m.department ? ' · ' + m.department : '') }),
          ROLE[m.org_role] && h('span', { class: 'chip', text: ROLE[m.org_role] }),
          self && h('span', { class: 'chip', text: '你自己' })),
        approved.length
          ? h('ul', { class: 'invite-list' }, ...approved.map((d) => h('li', { class: 'invite-who' },
            h('span', { text: deviceLabel(d) }),
            h('small', { class: 'invite-time', text: (d.approved_at ? when(d.approved_at) + ' 批准' : when(d.registered_at) + ' 加入') }),
            btn('撤销这台设备', 'quiet danger', (b) => decide(m, d, 'revoke', b)))))
          : h('small', { class: 'invite-time', text: '没有已批准的设备' })),
      !self && h('div', { class: 'invite-actions' }, btn('移除成员', 'danger', (b) => remove(m, b))))
  }

  let loading = false
  async function load(manual) {
    if (loading) return
    loading = true
    refreshBtn.disabled = true
    try {
      const data = await api('GET', '/v1/project/web/directory/admin/members')
      if (!page.isConnected) return
      const members = data.members ?? []
      const pending = members.flatMap((m) => m.devices.filter((d) => d.state === 'pending').map((d) => ({ m, d })))
        .sort((a, b) => a.d.registered_at.localeCompare(b.d.registered_at))
      pendingChip.textContent = String(pending.length)
      pendingChip.hidden = !pending.length
      membersChip.textContent = String(members.length)
      membersChip.hidden = !members.length
      pendingWrap.replaceChildren(pending.length
        ? h('ul', { class: 'invite-list' }, ...pending.map(pendingRow))
        : h('p', { class: 'invite-empty', text: '没有等待批准的设备。' }))
      membersWrap.replaceChildren(members.length
        ? h('ul', { class: 'invite-list' }, ...members.map(memberRow))
        : h('p', { class: 'invite-empty', text: '组织里还没有成员。' }))
      if (manual) toast('已刷新')
    } catch (e) {
      if (!page.isConnected || unauthorized(e)) return
      pendingWrap.replaceChildren(h('div', { class: 'invite-error', role: 'alert' },
        h('span', { text: '读取失败：' + say(e) }),
        h('button', { class: 'btn', type: 'button', text: '重试', onclick: () => load(false) })))
      membersWrap.replaceChildren()
    } finally {
      loading = false
      refreshBtn.disabled = false
    }
  }

  await load(false)
}
