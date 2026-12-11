// Alcove invite link generator for directory administrators: mints one-time invite codes and
// alcove://plugin/@precinct/cloister/join links, lists recent invites, and revokes open ones.
const INVITE_STATES = {
  open: ['待使用', 'running'],
  used: ['已使用', 'done'],
  revoked: ['已撤销'],
  expired: ['已过期', 'waiting']
}

const formatTime = (at) => {
  const d = new Date(at)
  return Number.isNaN(+d) ? at : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

async function copyText(text, label, toast) {
  try {
    await navigator.clipboard.writeText(text)
    toast(label + '已复制')
  } catch {
    toast('复制失败，请手动选中复制', 'danger')
  }
}

export async function showInvites(main, { h, api, toast, unauthorized, me }) {
  const page = h('section', { class: 'release-catalog', 'aria-label': '邀请加入 Alcove' })
  if (!me?.can_manage_invites) {
    page.append(
      h('div', { class: 'release-heading' }, h('h1', { text: '邀请加入 Alcove' })),
      h('p', { class: 'release-note', text: '只有组织或目录管理员可以生成 Alcove 邀请链接。' })
    )
    main.replaceChildren(page)
    return
  }

  const createdBox = h('div', { hidden: true })
  const listBox = h('div', { class: 'release-projects' })

  const form = h('form', {
    class: 'release-project',
    style: { padding: '16px', display: 'grid', gap: '12px' },
    onsubmit: async (e) => {
      e.preventDefault()
      const org_user_id = (form.elements.org_user_id.value ?? '').trim()
      const display_name = (form.elements.display_name.value ?? '').trim()
      const department = (form.elements.department.value ?? '').trim()
      const expires_in_s = Number(form.elements.expires_in_s.value)
      if (!org_user_id || !display_name) return
      submitBtn.disabled = true
      try {
        const res = await api('POST', '/v1/project/web/invites', {
          org_user_id,
          display_name,
          ...(department ? { department } : {}),
          expires_in_s
        })
        if (!page.isConnected) return
        form.reset()
        renderCreated(res)
        toast('已生成 Alcove 邀请链接')
        await loadList()
      } catch (err) {
        if (!page.isConnected || unauthorized(err)) return
        toast(err.message, 'danger')
      } finally {
        submitBtn.disabled = false
      }
    }
  })

  const field = (label, input) => h('label', { style: { display: 'grid', gap: '4px', fontSize: '13px' } },
    h('span', { style: { fontWeight: '500' }, text: label }), input)
  const submitBtn = h('button', { class: 'btn primary', type: 'submit', text: '生成 Alcove 邀请链接' })

  form.append(
    h('h2', { style: { margin: '0', fontSize: '16px' }, text: '生成一次性邀请链接' }),
    h('p', { class: 'help', style: { margin: '0' }, text: '受邀人在装了 Alcove 的电脑上点开链接，会自动填好连廊地址与邀请码，确认后即可加入。' }),
    h('div', { class: 'two' },
      field('组织成员 ID', h('input', { type: 'text', name: 'org_user_id', required: true, placeholder: '比如：zhangsan' })),
      field('显示名称', h('input', { type: 'text', name: 'display_name', required: true, placeholder: '比如：张三' }))),
    h('div', { class: 'two' },
      field('部门（可选）', h('input', { type: 'text', name: 'department', placeholder: '比如：研发部' })),
      field('有效期', h('select', { name: 'expires_in_s' },
        h('option', { value: String(86400), text: '1 天' }),
        h('option', { value: String(7 * 86400), selected: true, text: '7 天' }),
        h('option', { value: String(30 * 86400), text: '30 天' })))),
    h('div', { class: 'row' }, submitBtn)
  )

  function renderCreated(inv) {
    createdBox.hidden = false
    const rows = [
      h('h2', { style: { margin: '0', fontSize: '15px' }, text: `已为 ${inv.display_name}（${inv.org_user_id}）生成邀请` }),
      h('p', { class: 'help', style: { margin: '0' }, text: '邀请链接和邀请码均只显示这一次，请私下发给本人；离开此页后无法再次查看。' })
    ]
    if (inv.join_link) {
      rows.push(
        h('div', { style: { display: 'grid', gap: '6px' } },
          h('strong', { style: { fontSize: '13px' }, text: 'Alcove 一键加入链接' }),
          h('code', { style: { wordBreak: 'break-all', padding: '8px 10px', borderRadius: '8px', background: 'var(--bg-subtle, rgba(0,0,0,0.04))', fontSize: '12px' }, text: inv.join_link }),
          h('div', { class: 'row', style: { gap: '8px' } },
            h('button', { class: 'btn primary', type: 'button', text: '复制加入链接', onclick: () => copyText(inv.join_link, '加入链接', toast) }),
            h('a', { class: 'btn', href: inv.join_link, text: '在 Alcove 中打开' })))
      )
    }
    if (inv.code) {
      rows.push(
        h('div', { style: { display: 'grid', gap: '6px' } },
          h('strong', { style: { fontSize: '13px' }, text: '一次性邀请码' }),
          h('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } },
            h('code', { style: { padding: '6px 10px', borderRadius: '8px', background: 'var(--bg-subtle, rgba(0,0,0,0.04))', fontSize: '13px', letterSpacing: '0.04em' }, text: inv.code }),
            h('button', { class: 'btn', type: 'button', text: '复制邀请码', onclick: () => copyText(inv.code, '邀请码', toast) })))
      )
    }
    createdBox.replaceChildren(h('article', {
      class: 'release-project',
      style: { padding: '16px', display: 'grid', gap: '12px', borderColor: 'var(--accent, #2563eb)' }
    }, ...rows))
  }

  async function loadList() {
    listBox.replaceChildren(h('p', { class: 'release-note', text: '正在读取邀请记录…' }))
    let invites
    try {
      invites = (await api('GET', '/v1/project/web/invites')).invites ?? []
    } catch (err) {
      if (!page.isConnected || unauthorized(err)) return
      listBox.replaceChildren(h('p', { class: 'release-note', text: '邀请记录读取失败：' + err.message }))
      return
    }
    if (!page.isConnected) return
    if (!invites.length) {
      listBox.replaceChildren(h('p', { class: 'release-note', text: '还没有发出过邀请。' }))
      return
    }
    listBox.replaceChildren(h('article', { class: 'release-project', style: { padding: '16px', display: 'grid', gap: '10px' } },
      h('h2', { style: { margin: '0', fontSize: '16px' }, text: '最近发出的邀请' }),
      h('ul', { class: 'people', style: { display: 'grid', gap: '10px', margin: '0', padding: '0', listStyle: 'none' } },
        invites.map((inv) => {
          const [label, tone] = INVITE_STATES[inv.state] ?? [inv.state]
          const meta = [inv.org_user_id, inv.department, '创建于 ' + formatTime(inv.created_at), '截止 ' + formatTime(inv.expires_at)].filter(Boolean).join(' · ')
          return h('li', { style: { display: 'flex', alignItems: 'center', gap: '10px', justifyContent: 'space-between' } },
            h('div', { class: 'who', style: { minWidth: '0', flex: '1' } },
              h('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } },
                h('b', { text: inv.display_name }),
                h('span', { class: 'chip', tone, text: label })),
              h('span', { style: { fontSize: '12px', opacity: '0.75' }, text: meta })),
            inv.state === 'open' && h('button', {
              class: 'btn quiet danger',
              type: 'button',
              text: '撤销',
              onclick: async () => {
                try {
                  await api('DELETE', '/v1/project/web/invites/' + encodeURIComponent(inv.invite_id))
                  if (!page.isConnected) return
                  toast('邀请已撤销')
                  await loadList()
                } catch (err) {
                  if (!page.isConnected || unauthorized(err)) return
                  toast(err.message, 'danger')
                }
              }
            }))
        }))))
  }

  page.append(
    h('div', { class: 'release-heading' },
      h('h1', { text: '邀请加入 Alcove' }),
      h('button', { class: 'btn', type: 'button', text: '刷新', onclick: () => loadList() })),
    form,
    createdBox,
    listBox
  )
  main.replaceChildren(page)
  await loadList()
}
