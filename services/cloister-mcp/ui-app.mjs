import { z } from 'zod';

export const CLOISTER_APP_URI = 'ui://cloister/board.html';
export const CLOISTER_APP_MIME = 'text/html;profile=mcp-app';

export const CLOISTER_INLINE_META = {
  ui: { resourceUri: CLOISTER_APP_URI },
  'ui/resourceUri': CLOISTER_APP_URI
};

export const CLOISTER_PANE_META = {
  ui: { resourceUri: CLOISTER_APP_URI },
  'ui/resourceUri': CLOISTER_APP_URI,
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: '连廊看板' },
      { type: 'global', title: '连廊看板' }
    ]
  }
};

export function boardAppHtml(publicOrigin) {
  const safeOrigin = JSON.stringify(String(publicOrigin || ''));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>连廊看板</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: var(--color-background-primary, #ffffff);
    --bg-2: var(--color-background-secondary, #f6f7f9);
    --bg-3: var(--color-background-tertiary, #eceff3);
    --fg: var(--color-text-primary, #17191c);
    --fg-2: var(--color-text-secondary, #525866);
    --fg-3: var(--color-text-tertiary, #7a8191);
    --bd: var(--color-border-primary, #d8dde6);
    --bd-2: var(--color-border-secondary, #e6e9f0);
    --accent: var(--color-text-info, #2563eb);
    --accent-bg: var(--color-background-info, rgba(37, 99, 235, 0.1));
    --ok: var(--color-text-success, #15803d);
    --ok-bg: var(--color-background-success, rgba(21, 128, 61, 0.12));
    --warn: var(--color-text-warning, #b45309);
    --warn-bg: var(--color-background-warning, rgba(180, 83, 9, 0.12));
    --err: var(--color-text-danger, #b91c1c);
    --err-bg: var(--color-background-danger, rgba(185, 28, 28, 0.12));
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: var(--font); font-size: 13px; line-height: 1.5; }
  .shell { display: flex; flex-direction: column; min-height: 100vh; }
  .topbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--bd-2); background: var(--bg-2); }
  .brand { font-weight: 600; font-size: 14px; margin-right: 4px; }
  .pill { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: var(--bg-3); color: var(--fg-2); }
  select, input, textarea, button { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--bd); border-radius: 6px; padding: 5px 8px; }
  select { max-width: 240px; }
  button { cursor: pointer; background: var(--bg); }
  button:hover { background: var(--bg-3); }
  button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  button.primary:hover { opacity: 0.92; }
  button:disabled { opacity: 0.55; cursor: default; }
  .spacer { flex: 1; }
  .filters { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--bd-2); }
  .tab { border: 1px solid var(--bd-2); background: transparent; color: var(--fg-2); padding: 3px 9px; border-radius: 999px; font-size: 12px; }
  .tab.active { background: var(--accent-bg); color: var(--accent); border-color: transparent; font-weight: 600; }
  .main { display: grid; grid-template-columns: minmax(260px, 1fr) minmax(300px, 1.35fr); flex: 1; min-height: 360px; }
  @media (max-width: 720px) { .main { grid-template-columns: 1fr; } }
  .list { border-right: 1px solid var(--bd-2); overflow: auto; }
  .item { padding: 10px 12px; border-bottom: 1px solid var(--bd-2); cursor: pointer; }
  .item:hover { background: var(--bg-2); }
  .item.selected { background: var(--accent-bg); }
  .item-title { font-weight: 600; margin-bottom: 4px; word-break: break-word; }
  .meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 11px; color: var(--fg-2); }
  .badge { font-size: 11px; padding: 1px 6px; border-radius: 4px; font-weight: 500; }
  .st-pending, .st-awaiting, .st-assigned { background: var(--warn-bg); color: var(--warn); }
  .st-running, .st-review { background: var(--accent-bg); color: var(--accent); }
  .st-completed { background: var(--ok-bg); color: var(--ok); }
  .st-blocked, .st-closed { background: var(--err-bg); color: var(--err); }
  .detail { padding: 12px 14px; overflow: auto; display: flex; flex-direction: column; gap: 12px; }
  .empty { padding: 24px 14px; color: var(--fg-3); text-align: center; }
  .body-box { white-space: pre-wrap; word-break: break-word; background: var(--bg-2); padding: 10px; border-radius: 6px; border: 1px solid var(--bd-2); }
  .section-title { font-size: 12px; font-weight: 600; color: var(--fg-2); margin: 0 0 6px; }
  .events { display: flex; flex-direction: column; gap: 6px; }
  .ev { font-size: 12px; padding: 6px 8px; border-radius: 6px; background: var(--bg-2); }
  .ev-head { display: flex; justify-content: space-between; gap: 8px; color: var(--fg-2); font-size: 11px; }
  .form-row { display: flex; gap: 6px; }
  .form-row textarea { flex: 1; min-height: 60px; resize: vertical; }
  .modal-wrap { padding: 12px; border-bottom: 1px solid var(--bd); background: var(--bg-2); display: none; flex-direction: column; gap: 8px; }
  .modal-wrap.open { display: flex; }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; }
  .status-bar { font-size: 11px; color: var(--fg-2); padding: 6px 12px; border-top: 1px solid var(--bd-2); background: var(--bg-2); }
  .error { color: var(--err); }
</style>
</head>
<body>
<div class="shell" id="app">
  <div class="topbar">
    <span class="brand">连廊看板</span>
    <span class="pill" id="memberBadge">连接中…</span>
    <select id="projectSelect" aria-label="选择项目"></select>
    <button id="refreshBtn" type="button">刷新</button>
    <button id="newTaskBtn" type="button" class="primary">新建任务</button>
    <span class="spacer"></span>
    <button id="openWebBtn" type="button" style="display:none">打开网页看板</button>
  </div>

  <div class="modal-wrap" id="createPanel">
    <div class="section-title">发布新任务</div>
    <input id="taskTitle" placeholder="任务标题（必填）" maxlength="300">
    <textarea id="taskBody" placeholder="任务说明与验收标准" rows="3"></textarea>
    <div class="grid2">
      <select id="taskKind">
        <option value="answer">answer（答复）</option>
        <option value="file">file（文件）</option>
        <option value="code">code（代码）</option>
      </select>
      <select id="taskAssignee"></select>
      <select id="taskRepo"><option value="">无需关联仓库</option></select>
    </div>
    <div class="form-row">
      <button id="submitTaskBtn" type="button" class="primary">发布</button>
      <button id="cancelTaskBtn" type="button">取消</button>
    </div>
  </div>

  <div class="filters" id="filterBar"></div>

  <div class="main">
    <div class="list" id="issueList"><div class="empty">正在加载连廊数据…</div></div>
    <div class="detail" id="issueDetail"><div class="empty">选择左侧任务查看详情</div></div>
  </div>

  <div class="status-bar" id="statusBar">就绪</div>
</div>
<script>
(() => {
  const DEFAULT_ORIGIN = ${safeOrigin};
  const STATE_LABELS = {
    proposed: '提议', pending: '待分派', awaiting: '待确认', assigned: '已分派',
    running: '进行中', waiting: '等待中', review: '待评审', blocked: '已阻塞',
    completed: '已完成', closed: '已关闭'
  };
  const FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'open', label: '待处理', match: s => ['proposed','pending','awaiting','assigned'].includes(s) },
    { id: 'active', label: '进行中', match: s => ['running','waiting','blocked'].includes(s) },
    { id: 'review', label: '待评审', match: s => s === 'review' },
    { id: 'done', label: '已完成', match: s => ['completed','closed'].includes(s) }
  ];

  const state = {
    publicOrigin: DEFAULT_ORIGIN,
    member: null,
    projects: [],
    selectedProjectId: null,
    board: null,
    filter: 'all',
    selectedIssueId: null,
    hostCapabilities: {},
    busy: false
  };

  let nextId = 1;
  const pending = new Map();

  function post(msg) {
    window.parent.postMessage(msg, '*');
  }
  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      post({ jsonrpc: '2.0', id, method, params });
    });
  }
  function notify(method, params) {
    post({ jsonrpc: '2.0', method, params });
  }
  function applyHostContext(ctx) {
    if (!ctx) return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.style.colorScheme = ctx.theme;
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        if (typeof v === 'string') document.documentElement.style.setProperty(k, v);
      }
    }
  }
  function parseToolResult(res) {
    if (!res) return null;
    if (res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
    const text = Array.isArray(res.content) ? res.content.find(c => c && c.type === 'text')?.text : null;
    if (!text) return null;
    try { return JSON.parse(text); } catch { return { text }; }
  }
  async function callTool(name, args = {}) {
    const res = await rpc('tools/call', { name, arguments: args });
    if (res && res.isError) {
      const msg = Array.isArray(res.content) ? res.content.map(c => c.text || '').join(' ') : '工具调用失败';
      throw new Error(msg || '工具调用失败');
    }
    return parseToolResult(res);
  }

  function setStatus(text, isError = false) {
    const el = document.getElementById('statusBar');
    el.textContent = text;
    el.className = isError ? 'status-bar error' : 'status-bar';
  }
  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }
  function ingestPayload(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data)) {
      state.projects = data;
      if (!state.selectedProjectId && data.length) state.selectedProjectId = data[0].id;
      render();
      if (state.selectedProjectId && !state.board) void loadBoard(state.selectedProjectId);
      return;
    }
    if (data.public_origin) state.publicOrigin = data.public_origin;
    if (data.member) state.member = data.member;
    if (Array.isArray(data.projects)) {
      state.projects = data.projects;
      if (!state.selectedProjectId && data.projects.length) {
        state.selectedProjectId = data.selected_project_id || data.projects[0].id;
      }
    }
    if (data.selected_project_id) state.selectedProjectId = data.selected_project_id;
    if (data.board && typeof data.board === 'object') {
      state.board = data.board;
      if (data.board.project?.id) state.selectedProjectId = data.board.project.id;
    } else if (data.project && Array.isArray(data.issues)) {
      state.board = data;
      state.selectedProjectId = data.project.id;
    }
    render();
  }

  async function loadBoard(projectId) {
    if (!projectId) return;
    state.selectedProjectId = projectId;
    setStatus('正在加载项目看板…');
    try {
      const board = await callTool('cloister_board', { project_id: projectId });
      state.board = board;
      state.selectedIssueId = board?.issues?.[0]?.id || null;
      render();
      setStatus('已加载 ' + (board?.issues?.length ?? 0) + ' 个任务');
    } catch (err) {
      setStatus(err.message || '加载看板失败', true);
    }
  }

  async function refreshAll() {
    setStatus('正在刷新…');
    try {
      const projects = await callTool('cloister_projects', {});
      if (Array.isArray(projects)) state.projects = projects;
      const target = state.selectedProjectId || state.projects[0]?.id;
      if (target) await loadBoard(target);
      else { render(); setStatus('当前没有参与的项目'); }
    } catch (err) {
      setStatus(err.message || '刷新失败', true);
    }
  }

  function render() {
    const memberEl = document.getElementById('memberBadge');
    memberEl.textContent = state.member ? (state.member.display_name || state.member.member || state.member.user_id) : '已连接';

    const openWebBtn = document.getElementById('openWebBtn');
    openWebBtn.style.display = state.hostCapabilities?.openLinks && state.publicOrigin ? '' : 'none';

    const sel = document.getElementById('projectSelect');
    sel.innerHTML = state.projects.length
      ? state.projects.map(p => '<option value="' + esc(p.id) + '"' + (p.id === state.selectedProjectId ? ' selected' : '') + '>' + esc(p.name) + ' (' + esc(p.role || 'member') + ')</option>').join('')
      : '<option value="">无可用项目</option>';

    const members = state.board?.members || [];
    const assigneeSel = document.getElementById('taskAssignee');
    assigneeSel.innerHTML = members.length
      ? members.map(m => '<option value="' + esc(m.user_id) + '">' + esc(m.display_name || m.user_id) + '</option>').join('')
      : '<option value="' + esc(state.member?.user_id || '') + '">' + esc(state.member?.display_name || state.member?.user_id || '本人') + '</option>';

    const repos = state.board?.repos || [];
    const repoSel = document.getElementById('taskRepo');
    repoSel.innerHTML = '<option value="">无需关联仓库</option>' +
      repos.map(r => '<option value="' + esc(r.repo_full_name || r.full_name || r.name) + '">' + esc(r.repo_full_name || r.full_name || r.name) + '</option>').join('');

    const filterBar = document.getElementById('filterBar');
    const allIssues = state.board?.issues || [];
    filterBar.innerHTML = FILTERS.map(f => {
      const count = f.match ? allIssues.filter(i => f.match(i.state)).length : allIssues.length;
      return '<button type="button" class="tab' + (state.filter === f.id ? ' active' : '') + '" data-filter="' + f.id + '">' + esc(f.label) + ' (' + count + ')</button>';
    }).join('');
    filterBar.querySelectorAll('button').forEach(btn => {
      btn.onclick = () => { state.filter = btn.dataset.filter; render(); };
    });

    const activeFilter = FILTERS.find(f => f.id === state.filter);
    const filtered = activeFilter?.match ? allIssues.filter(i => activeFilter.match(i.state)) : allIssues;
    if (filtered.length && !filtered.some(i => i.id === state.selectedIssueId)) {
      state.selectedIssueId = filtered[0].id;
    }

    const listEl = document.getElementById('issueList');
    if (!filtered.length) {
      listEl.innerHTML = '<div class="empty">当前筛选下暂无任务</div>';
    } else {
      listEl.innerHTML = filtered.map(i => {
        const st = STATE_LABELS[i.state] || i.state;
        return '<div class="item' + (i.id === state.selectedIssueId ? ' selected' : '') + '" data-id="' + esc(i.id) + '">' +
          '<div class="item-title">' + esc(i.title) + '</div>' +
          '<div class="meta">' +
            '<span class="badge st-' + esc(i.state) + '">' + esc(st) + '</span>' +
            '<span>' + esc(i.kind) + '</span>' +
            '<span>受理: ' + esc(i.assignee) + '</span>' +
          '</div></div>';
      }).join('');
      listEl.querySelectorAll('.item').forEach(el => {
        el.onclick = () => { state.selectedIssueId = el.dataset.id; render(); };
      });
    }

    const detailEl = document.getElementById('issueDetail');
    const issue = allIssues.find(i => i.id === state.selectedIssueId);
    if (!issue) {
      detailEl.innerHTML = '<div class="empty">选择左侧任务查看详情</div>';
      return;
    }
    const events = (state.board?.events || []).filter(e => e.issue_id === issue.id).slice(-12);
    const canAttach = Boolean(state.hostCapabilities?.updateModelContext);
    const canOpen = Boolean(state.hostCapabilities?.openLinks && state.publicOrigin);
    detailEl.innerHTML =
      '<div>' +
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">' +
          '<strong style="font-size:15px">' + esc(issue.title) + '</strong>' +
          '<span class="badge st-' + esc(issue.state) + '">' + esc(STATE_LABELS[issue.state] || issue.state) + '</span>' +
        '</div>' +
        '<div class="meta">' +
          '<span>ID: ' + esc(issue.id.slice(0, 8)) + '</span>' +
          '<span>类型: ' + esc(issue.kind) + '</span>' +
          '<span>创建: ' + esc(issue.creator) + '</span>' +
          '<span>受理: ' + esc(issue.assignee) + '</span>' +
          (issue.repo ? '<span>仓库: ' + esc(issue.repo) + '</span>' : '') +
        '</div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        (canAttach ? '<button type="button" id="attachCtxBtn">附加到对话上下文</button>' : '') +
        (canOpen ? '<button type="button" id="openIssueWebBtn">在浏览器打开</button>' : '') +
      '</div>' +
      '<div><div class="section-title">任务说明</div><div class="body-box">' + esc(issue.body || '（未填写）') + '</div></div>' +
      '<div><div class="section-title">添加评论</div>' +
        '<div class="form-row"><textarea id="commentInput" placeholder="输入评论内容…"></textarea><button type="button" id="sendCommentBtn" class="primary">发送</button></div>' +
      '</div>' +
      '<div><div class="section-title">最近记录 (' + events.length + ')</div>' +
        '<div class="events">' + (events.length ? events.map(e => {
          const text = e.detail?.text || e.detail?.summary || e.detail?.reason || '';
          return '<div class="ev"><div class="ev-head"><span>' + esc(e.event) + ' · ' + esc(e.actor) + '</span><span>' + esc((e.created_at || '').slice(0, 19).replace('T', ' ')) + '</span></div>' +
            (text ? '<div style="margin-top:4px;white-space:pre-wrap">' + esc(text) + '</div>' : '') + '</div>';
        }).join('') : '<div class="meta">暂无时间线记录</div>') + '</div>' +
      '</div>';

    const attachBtn = document.getElementById('attachCtxBtn');
    if (attachBtn) {
      attachBtn.onclick = async () => {
        try {
          await rpc('ui/update-model-context', {
            content: [{
              type: 'text',
              text: 'Cloister Issue ' + issue.id + ' (project ' + state.selectedProjectId + '): ' + issue.title + '\\nState: ' + issue.state + '\\nAssignee: ' + issue.assignee + '\\n\\n' + (issue.body || ''),
              _meta: { 'com.google.antigravity/ui': { label: '连廊任务: ' + issue.title.slice(0, 24) } }
            }]
          });
          setStatus('已将当前任务附加到下一条消息上下文');
        } catch (err) {
          setStatus(err.message || '附加失败', true);
        }
      };
    }
    const openIssueBtn = document.getElementById('openIssueWebBtn');
    if (openIssueBtn) {
      openIssueBtn.onclick = () => {
        const url = state.publicOrigin + '/board/#/p/' + encodeURIComponent(state.selectedProjectId) + '/i/' + encodeURIComponent(issue.id);
        rpc('ui/open-link', { url }).catch(() => {});
      };
    }
    const sendBtn = document.getElementById('sendCommentBtn');
    if (sendBtn) {
      sendBtn.onclick = async () => {
        const input = document.getElementById('commentInput');
        const text = (input.value || '').trim();
        if (!text) return;
        sendBtn.disabled = true;
        setStatus('正在发送评论…');
        try {
          await callTool('cloister_issue_comment', { project_id: state.selectedProjectId, issue_id: issue.id, text });
          input.value = '';
          await loadBoard(state.selectedProjectId);
          state.selectedIssueId = issue.id;
          render();
          setStatus('评论已发送');
        } catch (err) {
          setStatus(err.message || '发送评论失败', true);
        } finally {
          sendBtn.disabled = false;
        }
      };
    }
  }

  document.getElementById('projectSelect').onchange = e => loadBoard(e.target.value);
  document.getElementById('refreshBtn').onclick = () => refreshAll();
  document.getElementById('openWebBtn').onclick = () => {
    const url = state.publicOrigin + '/board/' + (state.selectedProjectId ? '#/p/' + encodeURIComponent(state.selectedProjectId) : '');
    rpc('ui/open-link', { url }).catch(() => {});
  };
  document.getElementById('newTaskBtn').onclick = () => document.getElementById('createPanel').classList.toggle('open');
  document.getElementById('cancelTaskBtn').onclick = () => document.getElementById('createPanel').classList.remove('open');
  document.getElementById('submitTaskBtn').onclick = async () => {
    const title = document.getElementById('taskTitle').value.trim();
    const body = document.getElementById('taskBody').value;
    const kind = document.getElementById('taskKind').value;
    const assignee = document.getElementById('taskAssignee').value;
    const repo = document.getElementById('taskRepo').value || undefined;
    if (!title || !state.selectedProjectId) { setStatus('请填写任务标题并选择项目', true); return; }
    setStatus('正在发布任务…');
    try {
      await callTool('cloister_publish_task', { project_id: state.selectedProjectId, title, body, kind, assignee, ...(repo ? { repo } : {}) });
      document.getElementById('taskTitle').value = '';
      document.getElementById('taskBody').value = '';
      document.getElementById('createPanel').classList.remove('open');
      await loadBoard(state.selectedProjectId);
      setStatus('任务已发布');
    } catch (err) {
      setStatus(err.message || '发布失败', true);
    }
  };

  window.addEventListener('message', event => {
    const msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message || 'RPC error'));
        else waiter.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'ping' && msg.id !== undefined) {
      post({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params);
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      ingestPayload(parseToolResult(msg.params));
      setStatus('已同步连廊数据');
      return;
    }
    if (msg.method === 'ui/notifications/tool-input') {
      setStatus('正在读取连廊数据…');
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      const h = Math.min(800, Math.max(260, document.documentElement.scrollHeight));
      notify('ui/notifications/size-changed', { height: h });
    });
    ro.observe(document.documentElement);
  }

  rpc('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'cloister-board', version: '1.0.0' },
    appCapabilities: {}
  }).then(init => {
    state.hostCapabilities = init?.hostCapabilities || {};
    applyHostContext(init?.hostContext);
    notify('ui/notifications/initialized', {});
    render();
  }).catch(() => {
    render();
  });
})();
</script>
</body>
</html>`;
}

export function registerCloisterApp(server, ctx, publicOrigin) {
  const { project: call, member } = ctx;
  server.registerResource(
    'cloister-board-app',
    CLOISTER_APP_URI,
    {
      title: '连廊看板',
      description: '连廊项目、任务看板与交互式评论/派单视图',
      mimeType: CLOISTER_APP_MIME,
      _meta: { ui: { prefersBorder: false } }
    },
    async () => ({
      contents: [{
        uri: CLOISTER_APP_URI,
        mimeType: CLOISTER_APP_MIME,
        text: boardAppHtml(publicOrigin),
        _meta: { ui: { prefersBorder: false } }
      }]
    })
  );

  server.registerTool(
    'cloister_app',
    {
      title: '连廊看板',
      description: '打开交互式连廊看板视图，浏览项目、筛选任务、查看时间线、发表评论或发布新任务。所有参数均可选。',
      inputSchema: {
        project_id: z.string().uuid().optional()
      },
      _meta: CLOISTER_PANE_META
    },
    async (args = {}) => {
      try {
        const me = await call('GET', '/v1/project/web/me');
        const projects = (await call('GET', '/v1/projects')).projects ?? [];
        const selectedProjectId = args.project_id || projects[0]?.id || null;
        const board = selectedProjectId ? await call('GET', '/v1/projects/' + selectedProjectId + '/board') : null;
        const payload = {
          view: 'cloister_board',
          public_origin: publicOrigin,
          member: { member: me.user_id ?? member, user_id: me.user_id ?? member, display_name: me.display_name ?? member },
          projects,
          selected_project_id: selectedProjectId,
          board
        };
        const summary = board
          ? `已打开连廊项目「${board.project?.name || selectedProjectId}」，共 ${board.issues?.length ?? 0} 个任务。`
          : `已打开连廊看板，当前参与 ${projects.length} 个项目。`;
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: payload
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: error?.message || '无法加载连廊看板，请确认连廊登录状态。' }]
        };
      }
    }
  );
}
