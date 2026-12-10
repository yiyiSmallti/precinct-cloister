// 接入 Agent: the member picks the agent they use and copies one prompt; the agent registers the remote MCP itself
// and stops where only the member may act (the browser sign-in, starting a resident process). Everything the
// prompt says comes from this instance: the MCP address, the member's own ID and the receiver archive's digest.
const HOSTS = {
  claude: {
    label: 'Claude Code',
    commands: (url) => [`claude mcp add --transport http --scope user cloister ${url}`],
    steps: (url) => [
      `运行 \`claude mcp add --transport http --scope user cloister ${url}\` 注册服务器。先用 \`claude mcp get cloister\` 查一下：已有同名且地址相同就跳过；地址不同先告诉我，不要直接覆盖。`,
      '请我在 Claude Code 里输入 `/mcp`，选中 cloister 完成浏览器登录。如果列表里还没有 cloister，请我退出后重新打开 Claude Code 再试。'
    ]
  },
  codex: {
    label: 'Codex',
    commands: (url) => [`codex mcp add cloister --url ${url}`, 'codex mcp login cloister'],
    steps: (url) => [
      `运行 \`codex mcp add cloister --url ${url}\` 注册服务器。先用 \`codex mcp list\` 查一下：已有同名且地址相同就跳过；地址不同先告诉我，不要直接覆盖。`,
      '运行 `codex mcp login cloister`，它会打开浏览器，等我登录完成。新加的工具要在新会话里才看得到：如果本会话调不到 `whoami`，请我新开一个 Codex 会话，再把下面第 3 步发给它。'
    ]
  },
  other: {
    label: '其他 MCP 客户端',
    commands: (url) => [JSON.stringify({ mcpServers: { cloister: { type: 'http', url } } }, null, 2)],
    steps: (url) => [
      `在你的 MCP 配置里加一个 Streamable HTTP 服务器，名称 \`cloister\`，地址 \`${url}\`，认证用 OAuth（客户端会从这个地址自动发现授权服务器，不需要填 token）。改配置前先告诉我要改哪个文件。`,
      '触发这个服务器的 OAuth 登录，打开浏览器后等我登录完成；如果需要重启客户端才能加载，请直接告诉我。'
    ]
  }
}

function connectPrompt(host, url, me) {
  const who = me.display_name ? `${me.display_name}（${me.user_id}）` : me.user_id
  const steps = [
    ...HOSTS[host].steps(url),
    `登录后调用 \`whoami\`，确认成员 ID 是 \`${me.user_id}\`；不一致就停下告诉我。再调用 \`cloister_projects\` 列出我能看到的项目和我在每个项目里的角色。`,
    '用几句话告诉我接入结果，以及之后可以让你做什么（看项目看板、发布和评论 Issue、改派、查发布版本、操作关联的 Git 仓库）。'
  ]
  return [
    `请帮我把你接入「连廊」项目协作平台，它是一个远程 MCP 服务器。`,
    '',
    `- MCP 地址：${url}`,
    `- 我的连廊成员：${who}`,
    '',
    '按顺序做：',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    '规则：',
    '- 浏览器登录页要我核对客户端和回调地址，并确认授权给哪个连廊成员，这一步只能由我来点。不要替我填写账号、密码或验证码。',
    '- 接入后，你调用的写操作（新建项目或 Issue、评论、改派、关闭、添加成员、Git 操作）都会以我的身份执行并留下审计记录。每次执行前先跟我确认。'
  ].join('\n')
}

function receiverPrompt(host, receiver, url, me) {
  const bind = {
    codex: '按 `agent-inbox/README.md` 的「安装和登录」「接到 Codex 专用对话」两节操作：运行 `./install.sh`，用 `node inbox.mjs login --profile my-inbox` 登录，再用 `bind-codex` 新建一个专用对话来接收派单。',
    claude: '先运行 `./agent-inbox/install.sh` 和 `./agent-channels/install.sh`，用 `node ./agent-inbox/inbox.mjs login --profile my-claude` 登录，然后按 `agent-channels/README.md` 用 `bind-stdio` 绑定 `agent-channels/claude.mjs`，最后用 `agent-channels/run-claude.sh` 启动。',
    other: '按 `agent-inbox/README.md` 的「其他 Agent 的 stdio 适配器」一节，用 `bind-stdio` 绑定一个适配器。适配器协议见同一节；Pi 可以直接用 `agent-channels/pi-extension.mjs`。'
  }[host]
  return [
    '请帮我在这台电脑上安装「连廊」收件端。装好后，派给我的任务会自动送进一个专用对话，问我要不要开始。',
    '',
    `1. 使用已登录的连廊 MCP（${url}），调用 \`whoami\` 确认成员 ID 是 \`${me.user_id}\`。如果工具还不可用，请先按上方「连接连廊 MCP」的提示词完成连接。`,
    '2. 调用 `cloister_receiver_download_link`，参数 `sha256` 使用下面的完整摘要。',
    `   ${receiver.sha256}`,
    `   在本机创建临时目录，确认返回的 url 与连廊 MCP 同源且使用 HTTPS。下载到该目录的 \`${receiver.filename}\`，只在这次请求的 \`Authorization: Bearer <download_token>\` 请求头里使用返回的 download_token，禁止自动跳转。下载后计算 SHA-256，完全匹配上述摘要后才能解压。若提示安装包已更新，请让我刷新接入页再复制提示词。`,
    '3. 先确认是否已有收件端和绑定。将已校验的新包解压到一个新的安装目录，保持 `agent-inbox/` 与 `agent-channels/` 并排，保留原安装目录。',
    '4. 已绑定的收件端如果已经支持自动更新，沿用原启动命令即可。v0.1.0 或 v0.1.1 的收件端需要接入一次：等旧收件进程可以停止时，从新解压目录执行 `node ./agent-inbox/adopt.mjs "/原安装根目录" --profile 原名称`。曾用 --state-dir 的，传入同一绝对路径。之后沿用原启动命令。',
    `5. 仅首次接入时：${bind}`,
    '',
    '规则：',
    '- 需要 Node.js 24 或更高版本和 npm。macOS 需要 Xcode Command Line Tools，Windows 暂不支持。缺什么先告诉我，不要自己去装系统级依赖。',
    '- `login` 会打开浏览器，要我登录并确认。不要替我填写账号、密码或验证码。',
    '- 常驻进程（`codex app-server`、`inbox.mjs run`、`run-claude.sh`）要在终端里一直运行。告诉我在哪个终端运行什么命令，不要在后台悄悄启动。',
    '- 派单到了以后，是否开始由我在看板的确认页上决定。你不能代替我确认。'
  ].join('\n')
}

/** Copies text, falling back to a selected textarea where the async clipboard is refused. */
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = Object.assign(document.createElement('textarea'), { value: text, readOnly: true })
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  }
}

let host = localStorage.getItem('cloister.agentHost') in HOSTS ? localStorage.getItem('cloister.agentHost') : 'claude'

const when = (at) => {
  if (!at) return ''
  const d = new Date(at)
  return isNaN(d) ? at : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const BINDING_LABELS = { proof: '独立收件端', device: '设备收件端', session: '会话收件端' }

export async function showAgents(main, { h, api, icon, me, toast, unauthorized }) {
  const page = h('section', { class: 'page agents', 'aria-labelledby': 'agents-title' })
  main.replaceChildren(page)
  const canInstallReceiver = me.receiver_agent_install && me.mcp_url
  let sameOriginMcp = false
  try { sameOriginMcp = Boolean(me.mcp_url && new URL(me.mcp_url).origin === location.origin) } catch {}

  let receiver = null
  let bound = { receivers: [], devices: [], grants: [], error: null, loading: true }

  const loadBound = async () => {
    bound = { ...bound, loading: true, error: null }
    try {
      const [agentsData, grantsData] = await Promise.all([
        api('GET', '/v1/project/web/agents'),
        sameOriginMcp ? api('GET', '/cloister-mcp/oauth/grants').catch(() => null) : Promise.resolve(null)
      ])
      bound = {
        receivers: agentsData?.receivers ?? [],
        devices: agentsData?.devices ?? [],
        grants: grantsData?.grants ?? [],
        error: null,
        loading: false
      }
    } catch (e) {
      if (unauthorized(e)) return false
      bound = { receivers: [], devices: [], grants: [], error: e.message, loading: false }
    }
    return true
  }

  const [okBound] = await Promise.all([
    loadBound(),
    canInstallReceiver
      ? api('GET', '/v1/project/receivers/installation').then((d) => { receiver = d }, (e) => {
          if (unauthorized(e)) return
          receiver = { error: e.message }
        })
      : Promise.resolve()
  ])
  if (!okBound || !page.isConnected) return

  const revokeGrant = async (grant) => {
    try {
      await api('POST', '/cloister-mcp/oauth/revoke-grant', { grant_id: grant.id })
      toast('已撤销 ' + grant.client_name + ' 的授权')
      if (await loadBound() && page.isConnected) draw()
    } catch (e) {
      if (!unauthorized(e)) toast(e.message, 'danger')
    }
  }

  const revokeReceiver = async (r) => {
    try {
      await api('DELETE', '/v1/project/web/agents/receivers/' + encodeURIComponent(r.id))
      toast('已移除收件端')
      if (await loadBound() && page.isConnected) draw()
    } catch (e) {
      if (!unauthorized(e)) toast(e.message, 'danger')
    }
  }

  const boundPanel = () => {
    const total = bound.grants.length + bound.receivers.length + bound.devices.length
    const refreshBtn = h('button', {
      class: 'btn',
      onclick: async () => {
        if (await loadBound() && page.isConnected) {
          draw()
          toast('已刷新')
        }
      },
      text: '刷新'
    })
    const items = [
      ...bound.grants.map((g) => h('li', { class: 'bound-item' },
        h('div', { class: 'bound-main' },
          h('div', { class: 'bound-title' },
            h('b', { text: g.client_name || 'Local MCP client' }),
            h('span', { class: 'chip', tone: 'done', text: 'MCP 客户端' })),
          h('small', { text: '授权有效期至 ' + when(g.expires_at) })),
        h('button', { class: 'btn', onclick: () => revokeGrant(g), text: '撤销授权' }))),
      ...bound.receivers.map((r) => h('li', { class: 'bound-item' },
        h('div', { class: 'bound-main' },
          h('div', { class: 'bound-title' },
            h('b', { text: r.label || (r.kind ? r.kind + ' 收件端' : '收件端 ' + r.id.slice(0, 8)) }),
            h('span', { class: 'chip', tone: r.online ? 'done' : undefined, text: r.online ? '在线' : '离线' }),
            h('span', { class: 'chip', text: BINDING_LABELS[r.binding_type] ?? '收件端' })),
          h('small', {
            text: [
              'ID ' + r.id.slice(0, 8),
              r.last_seen_at && ('最近活跃 ' + when(r.last_seen_at)),
              r.active_offers > 0 && (r.active_offers + ' 个进行中任务')
            ].filter(Boolean).join(' · ')
          })),
        h('button', { class: 'btn', onclick: () => revokeReceiver(r), text: '移除' }))),
      ...bound.devices.map((d) => h('li', { class: 'bound-item' },
        h('div', { class: 'bound-main' },
          h('div', { class: 'bound-title' },
            h('b', { text: d.name || d.device_id }),
            h('span', {
              class: 'chip',
              tone: d.state === 'pending' ? 'waiting' : (d.online ? 'done' : undefined),
              text: d.state === 'pending' ? '待审批' : (d.online ? '在线' : '已接入设备')
            })),
          h('small', {
            text: [
              d.platform,
              d.client_version && ('v' + d.client_version),
              d.last_seen_at ? ('最近在线 ' + when(d.last_seen_at)) : (d.registered_at && ('接入于 ' + when(d.registered_at)))
            ].filter(Boolean).join(' · ')
          }))))
    ]
    return h('section', { class: 'panel', 'aria-labelledby': 'bound-agents-title' },
      h('div', { class: 'panel-head' },
        h('h2', { id: 'bound-agents-title' }, '我已绑定的 Agent', total > 0 && h('span', { class: 'chip', text: String(total) })),
        refreshBtn),
      bound.error
        ? h('div', { class: 'alert', text: '读取已绑定 Agent 失败：' + bound.error })
        : items.length
          ? h('ul', { class: 'bound-list' }, items)
          : h('p', { class: 'help', text: '当前还没有已绑定的 Agent。按下方步骤接入 MCP 客户端或安装自动收件端后，会自动显示在这里。' }))
  }

  const promptBlock = (title, text, note) => {
    const button = h('button', { class: 'btn primary', onclick: async () => {
      if (await copy(text)) {
        button.textContent = '已复制'
        button.dataset.done = ''
        setTimeout(() => { button.textContent = '复制提示词'; delete button.dataset.done }, 2200)
        toast('已复制，粘贴给你的 Agent 即可')
      } else toast('浏览器不允许复制，请手动选中文本', 'danger')
    }, text: '复制提示词' })
    return h('div', { class: 'prompt' },
      h('div', { class: 'prompt-head' }, h('b', { text: title }), note && h('span', { text: note }), h('div', { class: 'grow' }), button),
      h('pre', { tabindex: '0', 'aria-label': title, text }))
  }
  const commandBlock = (lines) => h('details', { class: 'commands' },
    h('summary', { text: '只想自己敲命令？' }),
    h('pre', { text: lines.join('\n') }),
    h('div', { class: 'row end' }, h('button', { class: 'btn', onclick: async () => ((await copy(lines.join('\n'))) ? toast('命令已复制') : toast('浏览器不允许复制，请手动选中文本', 'danger')), text: '复制命令' })))

  const draw = () => {
    const url = me.mcp_url
    const tabs = h('div', { class: 'seg host-tabs', role: 'tablist', 'aria-label': '你用的 Agent' },
      Object.entries(HOSTS).map(([key, value]) => h('button', { role: 'tab', 'aria-selected': key === host ? 'true' : 'false', 'aria-pressed': key === host ? 'true' : 'false',
        onclick: () => { host = key; localStorage.setItem('cloister.agentHost', key); draw() }, text: value.label })))
    page.replaceChildren(
      h('header', { class: 'page-head' },
        h('h1', { id: 'agents-title', text: '接入 Agent' }),
        h('p', { text: '查看你已绑定的 Agent 与收件端，或复制一段提示词发给新的 Agent，它会自己连上连廊。' })),
      boundPanel(),
      h('ol', { class: 'flow' },
        [['选择你用的 Agent', '下面三种任选'], ['复制提示词发给它', '它会注册连廊 MCP'], ['在浏览器里确认登录', '以你的成员身份授权'], ['开始使用', '在对话里看板、派活、评审']]
          .map(([t, s], i) => h('li', {}, h('span', { class: 'num', text: String(i + 1) }), h('div', {}, h('b', { text: t }), h('small', { text: s }))))),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', { text: '连接连廊 MCP' }), tabs),
        url
          ? [promptBlock('发给 ' + HOSTS[host].label + ' 的提示词', connectPrompt(host, url, me), '包含你的成员 ID，只发给自己的 Agent'),
              commandBlock(HOSTS[host].commands(url)),
              h('dl', { class: 'facts' },
                h('dt', { text: 'MCP 地址' }), h('dd', {}, h('code', { text: url })),
                h('dt', { text: '传输' }), h('dd', { text: 'Streamable HTTP，OAuth 登录（与看板同一套登录）' }),
                h('dt', { text: '权限' }), h('dd', { text: '和你在看板上的权限一致。退出对应看板会话、离开组织或成员访问被撤销后，Agent 的授权会同时失效。' }))]
          : h('div', { class: 'alert', text: '这个连廊实例还没有提供远程 MCP 地址，请联系管理员配置 CLOISTER_MCP_PUBLIC_URL。' })),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', { text: '接上以后能做什么' })),
        h('ul', { class: 'abilities' },
          [['board', '项目与任务', '新建项目、查看看板、发布 Issue、评论、改派、关闭。'],
            ['list', '项目成员', '项目负责人可以添加或移除组织里的成员。'],
            ['flag', '发布记录', '按项目查看已绑定仓库的正式版和预发布版。'],
            ['code', '关联 Git 仓库', '在仓库权限和分支保护允许的范围内操作代码。']]
            .map(([mark, t, s]) => h('li', {}, h('span', { class: 'ab-icon' }, icon(mark)), h('div', {}, h('b', { text: t }), h('span', { text: s })))))),
      canInstallReceiver && h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, '自动接收派单', h('span', { class: 'chip', text: '可选' }))),
        h('p', { class: 'help', text: '只连 MCP 时，Agent 要你开口才会去看任务。想让派给你的 Issue 自动送进一个对话，再装一个桌面收件端。派单到了以后，仍然由你在确认页上决定是否开始。' }),
        receiver?.sha256
          ? promptBlock('安装收件端的提示词', receiverPrompt(host, receiver, url, me), '复制给已接入的 Agent，由它下载和校验')
          : h('div', { class: 'alert', text: receiver?.error ? '收件端信息读取失败：' + receiver.error : '收件端安装包暂未发布。' })))
  }
  draw()
}
