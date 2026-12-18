# 接企业微信

企业微信有两种接法，可以只用一种，也可以一起用：

| 接法 | 能做什么 | 前提 |
| --- | --- | --- |
| 自建应用 | 成员用企微扫码加入组织、扫码登录网页看板；在企微里和自己的日常 bot 对话 | 一个企微信任的域名（备案主体与企业相同或有关联），服务器出口 IP 固定 |
| 智能机器人 | 在企微里和自己的日常 bot 对话 | 不需要域名和公网回调；机器人必须由企业超级管理员创建 |

只接智能机器人时没有扫码加入，组织管理员给成员发邀请码加入。两种一起用时：自建应用只管扫码加入和看板登录（不填它的「接收消息」两项），对话走智能机器人。bothost 同一时间只接一种对话通道，两种对话通道的变量都填会启动失败。

下面的地址都以入口地址为准，即 `.env` 里的 `CLOISTER_PUBLIC_URL`，例如 `https://cloister.example.com`。部署见[单机部署](../deploy/compose/README.md)。

## 要填的变量

都写在 `deploy/compose/.env`，每个只填一次，compose 交给需要它的服务。

| 变量 | 在企微管理后台哪里找 | 哪些服务用 |
| --- | --- | --- |
| `WECOM_CORP_ID` | 我的企业 → 企业信息 → 企业 ID | access、bothost、project |
| `WECOM_AGENT_ID` | 应用管理 → 自建应用 → AgentId | access、bothost |
| `WECOM_SECRET` | 同一应用 → Secret（在企微客户端里查看） | access、bothost |
| `WECOM_CALLBACK_TOKEN` | 同一应用 → 接收消息 → 设置 API 接收 → Token | bothost |
| `WECOM_CALLBACK_AES_KEY` | 同上 → EncodingAESKey | bothost |
| `WECOM_BOT_ID` | 智能机器人 → API 配置 → BotID | bothost |
| `WECOM_BOT_SECRET` | 同上 → 连接方式「使用长连接」的 Secret | bothost |
| `WECOM_BOT_NAME` | 应用或机器人在群里显示的名字（群消息里 @ 它时用来识别） | bothost、project |

## 自建应用

在企业微信管理后台按顺序做：

1. **建应用**：应用管理 → 自建 → 创建应用。可见范围选要加入组织的成员或部门（不在可见范围里的成员用不了这个应用扫码登录）。记下 AgentId 和 Secret，连同企业 ID 填进 `.env`。
2. **可信域名**（企微内打开网页时用）：应用详情 → 网页授权及 JS-SDK → 设置可信域名，填入口地址的域名（不带 `https://` 和路径）。企微会要求下载一个 `WW_verify_….txt` 校验文件：放到 `deploy/compose/wecom-verify/` 目录下，入口会在网站根路径提供它，然后点校验。
3. **网页授权回调**（扫码登录用）：应用详情 → 企业微信授权登录 → Web 网页 → 设置授权回调域，填同一个域名。用到的回调地址是：
   - `<入口>/v1/access/wecom/callback`：成员在客户端扫码加入组织
   - `<入口>/v1/access/web/callback`：成员扫码登录网页看板
   - `<入口>/v1/access/web/wecom/bind/callback`：看板里把账号绑定到企微
4. **可信 IP**：应用详情 → 企业可信 IP，填服务器访问外网时的出口 IP。不填的话，服务端调企微接口（换取成员身份、发消息）会被企微拒绝。
5. **接收消息**（要在企微里和日常 bot 对话时才做）：应用详情 → 接收消息 → 设置 API 接收：
   - URL 填 `<入口>/v1/wecom/callback`
   - Token、EncodingAESKey 点「随机获取」，分别填进 `.env` 的 `WECOM_CALLBACK_TOKEN`、`WECOM_CALLBACK_AES_KEY`
   - **先**让服务用这两个值跑起来（`docker compose up -d`），**再**点保存：企微保存时会请求这个 URL 校验，服务没起来或值不一致就保存失败。
6. 重启服务：`docker compose up -d`。

检查：

- 成员在客户端加入组织时选企微扫码，扫完能回到客户端。
- 打开 `<入口>/board/`，能用企微扫码登录。
- 在企微里给这个应用发一句话，能收到日常 bot 的回复（成员要先加入组织）。

## 智能机器人

> **机器人必须由企业超级管理员创建。** 不是超级管理员建的机器人，企微回调里给的成员 userid 是加密过的，服务端对不上是哪位成员，消息会对不上人。

1. 用企业超级管理员账号，在管理后台 → 智能机器人 → 创建机器人，选 API 模式。
2. API 配置 → 连接方式选「使用长连接」。记下 BotID 和 Secret，填进 `.env` 的 `WECOM_BOT_ID`、`WECOM_BOT_SECRET`。
3. 不要同时填 `WECOM_CALLBACK_TOKEN`、`WECOM_CALLBACK_AES_KEY`。
4. 重启服务：`docker compose up -d`。bothost 主动连企微的长连接，不需要回调地址、备案域名和公网 IP。

注意：

- 一个机器人同时只能有一条长连接。不要把同一个机器人配给两套部署，否则两边会互相抢连接。
- 企微的说明是成员要先给机器人发过消息，机器人才能主动推送给他。

## 没有企微时试用

`docker compose --profile fake-wecom up -d` 起一个假企微，`.env.example` 末尾的注释写了要填的值。只用于试用，不能接真实成员。

更多行为细节（重试、熔断、按钮卡片、群消息）见 [bothost 说明](../services/bothost/README.md#企微通道)，扫码加入和邀请码见 [access 说明](../services/access/README.md#设计要点)。
