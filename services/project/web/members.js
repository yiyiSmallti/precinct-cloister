// The 邀请成员 page, for directory administrators: invite a member by account and name, then pick up the single-use
// invite code (access's pickup page, on this origin) and hand it to them. Lists my invites; open ones can be revoked.
// Texts from the server only ever go in as text.
const STATE = { open: '待使用', used: '已加入', revoked: '已撤销', expired: '已过期' }
const DEVICE = { pending: '设备待审批', approved: '设备已批准', rejected: '设备已拒绝', revoked: '设备已撤销' }

export async function showMembers(main, { h, api, toast, unauthorized }) {
  const page = h('section', { class: 'release-catalog members', 'aria-label': '邀请成员' })
  const note = (s) => h('p', { class: 'release-note', text: s })
  const field = (label, control, help) => h('label', { class: 'field' }, label, control, help && h('small', { text: help }))
  const result = h('div', { class: 'invite-result', 'aria-live': 'polite' })
  const list = h('div', { class: 'invite-list' })
  const form = h('form', { class: 'invite-form release-project', onsubmit: (e) => { e.preventDefault(); create() } },
    h('h2', { text: '新邀请' }),
    field('账号', h('input', { type: 'text', name: 'org_user_id', required: true, maxlength: 64, pattern: '[A-Za-z0-9_.@\\-]+', autocomplete: 'off', placeholder: '比如：zhangsan' }),
      '成员在组织里的账号（字母、数字与 _.@-），加入后不能改'),
    field('名字', h('input', { type: 'text', name: 'display_name', required: true, maxlength: 64, placeholder: '比如：张三' })),
    field('部门', h('input', { type: 'text', name: 'department', maxlength: 64, placeholder: '可不填' })),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', type: 'submit', text: '创建邀请' })))
  page.append(h('div', { class: 'release-heading' }, h('h1', { text: '邀请成员' })),
    note('邀请只能用一次：创建后点「领取邀请码」得到邀请码和加入链接，私下交给本人。成员用它让第一台 Alcove 加入；之后的设备由已加入的设备担保加入，不需要新的邀请。'),
    form, result, h('h2', { class: 'invite-list-title', text: '我发出的邀请' }), list)
  main.replaceChildren(page)

  const value = (key) => (form.elements[key]?.value ?? '').trim()
  let busy = false
  async function create() {
    if (busy) return
    busy = true
    try {
      const body = { org_user_id: value('org_user_id'), display_name: value('display_name') }
      if (value('department')) body.department = value('department')
      const inv = await api('POST', '/v1/project/web/directory/invites', body)
      form.reset()
      result.replaceChildren(h('div', { class: 'release-project' },
        h('p', { text: `已为 ${inv.display_name}（${inv.org_user_id}）创建邀请。` }),
        inv.pickup_url
          ? h('p', {}, h('a', { class: 'btn primary', href: inv.pickup_url, target: '_blank', rel: 'noopener noreferrer', text: '领取邀请码' }),
            h('span', { class: 'help', text: ' 在新页面领取，只能领取一次；关闭后无法再看到邀请码。' }))
          : note('邀请已创建。')))
      toast('邀请已创建')
      await load()
    } catch (e) {
      if (!unauthorized(e)) toast(e.message, 'danger')
    } finally {
      busy = false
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
    return h('article', { class: 'release-project invite-row' },
      h('div', { class: 'invite-who' }, h('b', { text: inv.display_name }), h('span', { class: 'help', text: ' ' + inv.org_user_id + (inv.department ? ' · ' + inv.department : '') })),
      h('div', { class: 'invite-meta' },
        h('span', { class: 'chip', 'data-state': inv.state, text: STATE[inv.state] ?? inv.state }),
        inv.state === 'open' && h('span', { class: 'chip', text: inv.pickup_state === 'claimed' ? '已领取' : '未领取' }),
        inv.device_state && h('span', { class: 'chip', text: DEVICE[inv.device_state] ?? inv.device_state }),
        h('span', { class: 'help', text: (Number.isNaN(+at) ? '' : at.toLocaleString('zh-CN') + ' 创建') + (inv.state === 'open' && !Number.isNaN(+exp) ? '，' + exp.toLocaleDateString('zh-CN') + ' 过期' : '') })),
      h('div', { class: 'invite-actions' },
        inv.pickup_url && h('a', { class: 'btn', href: inv.pickup_url, target: '_blank', rel: 'noopener noreferrer', text: '领取邀请码' }),
        inv.state === 'open' && h('button', { class: 'btn', type: 'button', text: '撤销', onclick: () => revoke(inv) })))
  }

  async function load() {
    let data
    try {
      data = await api('GET', '/v1/project/web/directory/invites?limit=100')
    } catch (e) {
      if (!page.isConnected || unauthorized(e)) return
      list.replaceChildren(note('读取失败：' + e.message), h('button', { class: 'btn', text: '重试', onclick: load }))
      return
    }
    if (!page.isConnected) return
    list.replaceChildren(...(data.invites.length ? data.invites.map(row) : [note('还没有发出邀请。')]))
  }
  list.append(note('正在读取…'))
  await load()
}
