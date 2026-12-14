import {createHash} from 'node:crypto';

// The stylesheet is identical for all clients and members. Only these bytes
// are authorized by the page's CSP; callback and identity data stay in HTML.
const styles = `
:root {
  color-scheme: light dark;
  --canvas: #f3f4f8; --paper: #fff; --ink: #191c27; --muted: #536073;
  --line: #dfe2eb; --accent: #4955c8; --accent-hover: #3744b1;
  --tint: #f2f3fd; --tint-line: #dfe2fa; --symbol: #e0e4fb;
  --hover: #f3f4f8; --shadow: 0 10px 34px -20px rgb(26 32 65 / 29%);
  font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --canvas: #12151c; --paper: #1c202a; --ink: #f0f1f8; --muted: #b2bacb;
    --line: #343a4a; --accent: #a6aeff; --accent-hover: #c0c5ff;
    --tint: #252a3f; --tint-line: #393f5a; --symbol: #343c63;
    --hover: #292e3b; --shadow: none;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--canvas); color: var(--ink); }
main {
  width: min(100% - 36px, 568px); margin: 0 auto; padding: clamp(20px, 6vh, 72px) 0;
  overflow-wrap: anywhere;
}
.brand { display: flex; align-items: center; gap: 9px; margin: 0 0 16px 2px; font-size: 17px; font-weight: 700; }
.brand-mark { width: 28px; height: 28px; border-radius: 8px; background: var(--ink); display: grid; place-items: center; }
.brand-mark::before { content: ""; width: 14px; height: 12px; border-radius: 7px 7px 2px 2px; background: var(--paper); box-shadow: inset 0 -4px var(--ink), inset 0 -6px var(--paper); }
.card { background: var(--paper); border: 1px solid var(--line); border-radius: 16px; box-shadow: var(--shadow); }
.content { padding: 26px 30px 0; }
h1 { font-size: clamp(23px, 3.4vw, 29px); line-height: 1.25; letter-spacing: -.025em; margin: 0; }
.intro { margin: 8px 0 20px; color: var(--muted); font-size: 14px; }
.intro strong, .intro code { color: var(--ink); }
dl, dd, p { margin: 0; }
.client {
  display: flex; align-items: flex-start; gap: 14px; padding: 16px;
  background: var(--tint); border: 1px solid var(--tint-line); border-radius: 10px;
}
.link-mark { width: 39px; height: 39px; flex: none; display: grid; place-content: center; position: relative; background: var(--symbol); color: var(--accent); border-radius: 10px; }
.link-mark::before, .link-mark::after {
  content: ""; position: absolute; width: 10px; height: 5px;
  border: 2px solid currentColor; border-radius: 6px; transform: rotate(-43deg);
}
.link-mark::before { top: 13px; left: 17px; }
.link-mark::after { top: 19px; left: 10px; }
.client dl { min-width: 0; }
.client dt { color: var(--muted); font-size: 12px; }
.client dd { font-size: 19px; font-weight: 650; line-height: 1.35; }
.client .origin { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; padding-top: 6px; }
code, .origin dd, .details dd { font-family: ui-monospace, "SFMono-Regular", Consolas, monospace; }
.client .origin dd { font-size: 12px; font-weight: 400; color: var(--ink); }
.scope { margin: 20px 0 16px; }
.scope h2 { margin: 0 0 5px; display: flex; align-items: center; gap: 8px; font-size: 15px; }
.scope h2 code { font-size: 11px; font-weight: 500; padding: 0 6px; border: 1px solid var(--line); border-radius: 4px; color: var(--muted); }
.scope p { font-size: 14px; color: var(--muted); }
details { border-top: 1px solid var(--line); }
summary { display: flex; align-items: center; gap: 9px; min-height: 44px; width: fit-content; cursor: pointer; font-size: 13px; font-weight: 600; }
summary::-webkit-details-marker { display: none; }
summary::before { content: ""; width: 7px; height: 7px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: rotate(-45deg); }
details[open] summary::before { transform: translateY(-2px) rotate(45deg); }
summary:hover { color: var(--accent); }
.details { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; padding: 0 0 16px 16px; font-size: 12px; }
.details dt { color: var(--muted); }
.actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 10px; border-top: 1px solid var(--line); padding: 16px 30px; }
button { min-height: 42px; padding: 8px 18px; border: 1px solid var(--line); border-radius: 7px; background: var(--paper); color: var(--ink); cursor: pointer; font-family: inherit; font-size: 14px; font-weight: 600; line-height: 1.45; }
button:hover { background: var(--hover); }
.primary { background: var(--accent); border-color: var(--accent); color: var(--paper); }
.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
@media (max-width: 480px) {
  main { width: calc(100% - 24px); padding: 18px 0; }
  .brand { margin-bottom: 12px; }
  .content { padding: 21px 17px 0; }
  .actions { padding: 14px 17px; }
  .primary { flex: 1; }
  .details { grid-template-columns: minmax(0, 1fr); gap: 3px; }
  .details dd + dt { margin-top: 6px; }
}
`;
const styleDigest = createHash('sha256').update(styles).digest('base64');

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
}

export function sendConsentPage(res, data, {resource, action, confirmedMember = false}) {
  const callback = new URL(data.redirect);
  const source = callback.origin === 'null' ? callback.protocol : callback.origin;
  const title = confirmedMember ? '确认连廊成员身份' : '授权连廊 MCP 客户端';
  let intro = '请核对客户端和回调地址。继续后将登录连廊看板，确认成员身份。';
  if (confirmedMember) {
    const account = `<code>${escapeHtml(data.member)}</code>`;
    const identity = data.display && data.display!==data.member
      ? `<strong>${escapeHtml(data.display)}</strong>（${account}）` : `<strong>${account}</strong>`;
    intro = `将使用连廊成员 ${identity} 完成授权。`;
  }
  // Same-origin forms retain their Origin header; external callbacks receive no referrer.
  res.set('Referrer-Policy', 'same-origin');
  res.set('Content-Security-Policy', `default-src 'none'; img-src 'self'; style-src 'sha256-${styleDigest}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${source}`);
  return res.type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/board/favicon.svg">
<title>${title}</title><style>${styles}</style></head><body>
<main><header class="brand"><span class="brand-mark" aria-hidden="true"></span>连廊</header>
<section class="card" aria-labelledby="consent-title"><div class="content">
<h1 id="consent-title">${title}</h1><p class="intro">${intro}</p>
<div class="client"><span class="link-mark" aria-hidden="true"></span><dl>
<div><dt>客户端自报名称</dt><dd>${escapeHtml(data.name)}</dd></div>
<div class="origin"><dt>回调来源</dt><dd>${escapeHtml(source)}</dd></div></dl></div>
<section class="scope"><h2>授权范围 <code>mcp</code></h2>
<p>以该成员的现有权限调用连廊原生工具，包括访问项目和派工。<br>授权最迟在本次看板会话到期时结束。</p></section>
<details><summary>连接详情</summary><dl class="details">
<dt>客户端 ID</dt><dd>${escapeHtml(data.client)}</dd>
<dt>完整回调 URI</dt><dd>${escapeHtml(data.redirect)}</dd>
<dt>资源</dt><dd>${escapeHtml(resource)}</dd>
</dl></details></div>
<form class="actions" method="post" action="${escapeHtml(action)}"><input type="hidden" name="csrf" value="${escapeHtml(data.csrf)}">
<button type="submit" name="decision" value="deny">拒绝</button>
<button type="submit" class="primary" name="decision" value="allow">${confirmedMember ? '确认并授权' : '同意并使用连廊看板登录'}</button>
</form></section></main></body></html>`);
}
