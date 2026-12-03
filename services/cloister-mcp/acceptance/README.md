# Cloister 原生 MCP 公网验收

仅在收到上线通知后执行生产验收。需要 Node.js 24、Python 3，以及当前 Mac 已有的三个登录钥匙串条目。账号、密钥值和浏览器会话无需写入配置文件。

```sh
npm ci --ignore-scripts
npm run check
python3 -B probe.py --ssh-config /path/to/authorized/ssh-config
npm run accept -- --live
```

若只需要核对已登录成员的工具和 QA 会话撤销，可运行 `npm run accept -- --live --member-only`。该模式只建立一条独立的 QA 看板会话。

`probe.py` 在真实授权之前发送无凭据标记，经 SSH 检查 Nginx 和相关容器日志。它只输出路径、HTTP 状态和日志检查结果。SDK 脚本默认只显示用法，只有显式 `--live` 才接触生产。

## 验收条件

1. 匿名 `initialize` 返回带资源元数据的 HTTP 401，资源精确为 `https://xjrckj.com:18081/cloister-mcp`，签发者为 `/cloister-mcp/oauth`。以 MCP TypeScript SDK 自动发现、公共客户端注册、PKCE S256 和回环回调运行标准授权码流程。
2. 在真实 Cloister 确认页核对客户端名称、回调、资源和 `mcp` 范围。独立运行一次主动拒绝，确认流程在访问看板登录和 Gitea 之前结束。另起一轮接受初次确认。由看板登录入口跳到 Gitea 时，核对 Gitea 使用已部署的看板回调和 `read:user`。以已纳入 Gitea、但未配置看板映射的普通账号 `cloister-agent` 登录，要求看板拒绝建立成员会话，并经固定 `/cloister-mcp/oauth/denied` 回到原客户端。客户端须收到对应请求的 `access_denied`，没有授权码或访问凭据，之后初始化仍为 401。停在看板错误页会判为回跳验收失败。
3. 使用独立浏览 Cookie jar 以 `rc001` 完整登录，通过实际看板会话和最终成员确认，再让 SDK 换票。看板会话须有效，`whoami` 须返回 Cloister 成员 `rc001`。`cloister_projects` 必须包含当前看板会话可见、实际绑定 `rc001/gxqt-fdyworkbench` 的项目。`cloister_versions` 按该绑定的数值 `upstream_id` 请求第 1 页，和看板该仓的实际标签列表核对。两个真实接口均返回空页时，结果记录为实测零项。
4. 使用同一 SDK 会话调用 `cloister_directory_members`，仅确认分页成员 ID 中包含 `rc001`。以辅导员项目实际 ID 和 `rc001/gxqt-fdyworkbench` 调用 `cloister_git_repo_info`，对照仓库名、上游 ID 和可读权限。输出不列出成员名单或仓库返回体。
5. 通过旧 Gitea MCP 的既有 PAT 路径取得有效的旧 bearer，先在原资源验证。再分别用原始 PAT、旧 bearer 尝试初始化 Cloister，最后以 Cloister bearer 尝试初始化旧 Gitea MCP，均应返回 401 且无 MCP 会话头。

6. 注销本次独立 QA Cookie jar 中的看板会话。注销前验证同一 bearer 可初始化 MCP，注销返回 204 后验证看板和该 bearer 均返回 401。

脚本从服务实际返回的网页中解析跳转和提交控件，使用仅进程内存的 Cookie jar，回调只绑定本机 `127.0.0.1`。账号密码、PAT、会话和回调查询只在内存传递。脚本只调用只读工具，不创建临时账号、项目、Issue 或发布版本，正常登录和客户端注册按线上协议处理。
