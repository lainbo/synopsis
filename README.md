# Synopsis

将域名邮件完整备份到 Gmail，并通过 Telegram 私聊或 Discord 私信（二选一）接收中文摘要。运行在 Cloudflare Workers 上，支持通用 OpenAI 兼容接口、OpenRouter 和 Gemini。

## 功能

- 通过 Gmail API 直接保存原始 MIME，包括邮件头、正文和附件。
- 通知渠道支持 Telegram 私聊或 Discord 私信二选一（由 `NOTIFICATION_PROVIDER` 指定），提供中文摘要、验证码显示和可读正文查看；点「原文」后可再点「返回摘要」重新生成。
- 原件在 Gmail 中时，可在本人 Bot 私聊/私信中将它移入垃圾箱并删除通知消息。
- 可选：直接发到 Gmail 的邮件经 Pub/Sub 推送后，同样生成摘要、通知所选渠道的 Bot，并可将 Gmail 中的这封邮件移入垃圾箱；可同时监听多个 Gmail 账号。
- Gmail 备份失败时，通过 Cloudflare Email Sending 发送带 `original.eml` 附件的兜底邮件。
- AI 或通知渠道失败不影响已经完成的原件备份；没发出的通知留在 Cloudflare Queues 中，自动延迟重试。

项目面向个人使用：Gmail 主备份写入一个账号，直收通知可监听多个 Gmail 账号，Telegram 与 Discord 仅支持本人私聊/私信。邮件正文和摘要不存入 KV，查看原文和重新生成摘要时都从 Gmail 读取。

## 工作方式

```mermaid
flowchart TD
    A[Cloudflare Email Routing 收到域名邮件] --> B[Gmail API 写入原件]
    B -- 失败 --> C[Cloudflare Email Sending 发送带原件的兜底邮件]
    C -- 失败 --> D[告警并报错，由发件方重投]
    B -- 成功 --> Q[(队列)]
    C -- 成功 --> Q

    E[可选：邮件直接发到 Gmail 账号] --> F[Gmail 过滤器加标签，Pub/Sub 推送到 Worker]
    F --> Q

    Q --> G[读取 Gmail 中的邮件，生成 AI 摘要]
    G --> H[发到 Telegram 或 Discord]
    H -- 失败 --> R[成品放回队列，30 秒后重试，间隔逐次加长到 1 小时]
    R --> H
```

Gmail 主备份使用 `users.messages.insert`，写入 OAuth 授权账号。兜底邮件发送到 `BACKUP_EMAIL_TO`，该地址应能独立收信，避免再次路由回本 Worker。兜底服务接受发送请求后记录成功，最终投递仍受收件方策略影响。

设计原因和可靠性边界见 [设计说明](docs/ai-maintenance/design-decisions.md)。

## 部署准备

需要 Node.js 22.23+、24.22+ 或 26.12+，`package.json` 指定版本的 pnpm，以及以下资源：

| 是否需要 | 资源 | 用途 |
|---|---|---|
| 必需 | 接入 Cloudflare 的域名，以及 Email Routing、Workers、KV 和 Queues | 接收邮件、运行程序、避免重复处理、发送和重试通知 |
| 必需 | Gmail 账号及自己的 Google OAuth 客户端 | 保存原始邮件 |
| 二选一 | Telegram Bot 与本人私聊 ID，或 Discord 应用/Bot 与本人用户 ID | 接收摘要、操作邮件，只需申请所选渠道 |
| 三选一 | 通用 OpenAI 兼容服务、OpenRouter 或 Gemini 的密钥和模型 | 生成摘要，只需申请所选服务 |
| 可选兜底 | Cloudflare Email Sending 的已验证发件域名 | Gmail 失败后的兜底发送 |
| 可选 | 关联结算账号的 Google Cloud 项目及 Pub/Sub | Gmail 直收邮件的摘要通知 |

可以先配置 Gmail、一种通知渠道（Telegram 或 Discord）和一种 AI 服务。正式收信建议配置 Cloudflare Email Sending 兜底；未配置时，Gmail 失败会导致本次原件备份失败。

各服务的费用、配额和地区可用性由服务商决定。邮件内容会发送到这些服务，详见 [隐私说明](docs/privacy.md)。

## 安装与配置

配置分为四组，按顺序填写即可：

1. **基础与通知二选一**：Gmail 的 3 项授权信息、所选通知渠道（`NOTIFICATION_PROVIDER` 选 `telegram` 或 `discord`）的 3 项配置，以及 KV 和队列绑定。
2. **AI 三选一**：填写所选供应商的模型和 API key；另外两家无需申请或填写。
3. **邮件兜底**：按需配置 Cloudflare Email Sending，正式收信建议配置。
4. **可选参数**：Base URL、提示词和解析大小等，一般可用默认值。使用其他 OpenAI 兼容服务时，需要填写该服务的 Base URL。

### 安装依赖，创建 KV 和队列

下载项目后，在项目目录执行：

```bash
pnpm install --frozen-lockfile
cp cloudflare.config.example.ts cloudflare.config.ts
cp .dev.vars.example .dev.vars
pnpm exec cf auth login
pnpm exec cf kv namespaces create --title MAIL_KV
pnpm exec cf queues create --queue-name synopsis-mail
```

`cf` 是 Cloudflare 的命令行工具，随项目依赖安装，登录时需要授权 Workers、KV 和 Queues 的编辑权限。编辑本机的 `cloudflare.config.ts`，填写 Worker 名称和 KV ID。队列换用其他名称时，同时修改 `triggers.queue` 和 `MAIL_QUEUE` 两处。`EMAIL` 是 Cloudflare 发信兜底绑定，示例中已注释，需要该兜底时再按下文配置。

真实 `cloudflare.config.ts`、`.dev.vars` 和 `.env*` 被 Git 忽略，需自行安全备份。`.dev.vars` 供本地运行使用，不会自动成为生产 Secrets。

| 配置内容 | 本地开发 | 生产部署 |
|---|---|---|
| 账号信息、API key、webhook 密钥、兜底邮箱地址 | 填写 `.dev.vars` 对应项 | 使用 `pnpm exec cf workers secrets update 变量名 --type secret_text` 交互写入 |
| 通知渠道、AI 模式、模型及可选参数 | `cloudflare.config.ts` 的 `env`，写成 `变量名: bindings.text("值")` | 随 `cloudflare.config.ts` 部署 |
| KV、队列、Cloudflare 发信绑定 | `cloudflare.config.ts` 的 `env` 和 `triggers` | 随 `cloudflare.config.ts` 部署 |

### 1. 基础必填与通知二选一：Gmail + Telegram / Discord

先完成 [Gmail OAuth 设置](docs/gmail-oauth-setup.md)，再在 `cloudflare.config.ts` 的 `env` 中设置 `NOTIFICATION_PROVIDER`（`telegram` 默认，或 `discord`），并按所选渠道完成 [Telegram Bot 设置](docs/telegram-setup.md) 或 [Discord 私信设置](docs/discord-setup.md)（只填所选渠道，另一渠道无需申请）：

| 变量 | 适用范围 | 填什么 |
|---|---|---|
| `GMAIL_CLIENT_ID` | Gmail 必填 | 自己的 Google OAuth 客户端 ID |
| `GMAIL_CLIENT_SECRET` | Gmail 必填 | 同一个 OAuth 客户端的密钥 |
| `GMAIL_REFRESH_TOKEN` | Gmail 必填 | 授权备份 Gmail 账号后取得的 refresh token |
| `TG_BOT_TOKEN` | `NOTIFICATION_PROVIDER=telegram` | BotFather 创建 Bot 后给出的 token |
| `TG_CHAT_ID` | `NOTIFICATION_PROVIDER=telegram` | 本人的正整数私聊 ID；先向 Bot 发送 `/start` |
| `TG_WEBHOOK_SECRET` | `NOTIFICATION_PROVIDER=telegram` | 自行生成的随机字符串，只用字母、数字、下划线或短横线；注册 webhook 时使用同一个值 |
| `DISCORD_BOT_TOKEN` | `NOTIFICATION_PROVIDER=discord` | Discord 开发者门户生成的 Bot token |
| `DISCORD_USER_ID` | `NOTIFICATION_PROVIDER=discord` | 本人的正整数 Discord 用户 ID；Bot 需加入一个与本人共处的个人服务器以发起私信 |
| `DISCORD_PUBLIC_KEY` | `NOTIFICATION_PROVIDER=discord` | Discord 开发者门户 General Information 页的 64 位十六进制公钥 |

Gmail OAuth 应用长期使用时应检查发布状态；External + Testing 下，本项目所需权限的 refresh token 通常在 7 天后过期。

本地开发填写 `.dev.vars` 对应项。生产密钥写入已部署的 Worker，首次部署先按[下文](#部署与验证)执行一次 `pnpm run deploy`。然后写入 Gmail 与所选通知渠道的 3 项密钥，命令会提示输入值：

```bash
pnpm exec cf workers secrets update GMAIL_CLIENT_ID --type secret_text
pnpm exec cf workers secrets update GMAIL_CLIENT_SECRET --type secret_text
pnpm exec cf workers secrets update GMAIL_REFRESH_TOKEN --type secret_text
# 选 Telegram（默认）时写入：
pnpm exec cf workers secrets update TG_BOT_TOKEN --type secret_text
pnpm exec cf workers secrets update TG_CHAT_ID --type secret_text
pnpm exec cf workers secrets update TG_WEBHOOK_SECRET --type secret_text
# 选 Discord（NOTIFICATION_PROVIDER 设为 discord）时改为写入：
# pnpm exec cf workers secrets update DISCORD_BOT_TOKEN --type secret_text
# pnpm exec cf workers secrets update DISCORD_USER_ID --type secret_text
# pnpm exec cf workers secrets update DISCORD_PUBLIC_KEY --type secret_text
```

### 2. AI 三选一：只填写所选供应商

在 `cloudflare.config.ts` 的 `env` 中设置模式和模型，再写入对应密钥。模型名没有默认值，必须替换为所选服务实际可用的模型。

| 选择 | `SUMMARY_PROVIDER` | 该模式必填 | 可选基础地址及默认值 |
|---|---|---|---|
| 通用 OpenAI 兼容接口 | `openai`（默认） | `OPENAI_MODEL`、`OPENAI_API_KEY` | `OPENAI_BASE_URL`：`https://api.openai.com/v1` |
| OpenRouter 专用模式 | `openrouter` | `OPENROUTER_MODEL`、`OPENROUTER_API_KEY` | `OPENROUTER_BASE_URL`：`https://openrouter.ai/api/v1` |
| Gemini 原生接口 | `gemini` | `GEMINI_MODEL`、`GEMINI_API_KEY` | `GEMINI_BASE_URL`：`https://generativelanguage.googleapis.com/v1beta` |

**例如选择 Gemini**，把示例中 OpenAI 的模式和模型两项替换为：

```ts
SUMMARY_PROVIDER: bindings.text("gemini"),
GEMINI_MODEL: bindings.text("YOUR_GEMINI_MODEL_ID"),
```

以上是 `env` 内的配置片段，保留文件中的其他设置。本地取消 `.dev.vars` 中 `GEMINI_API_KEY` 的注释并填入密钥；生产执行：

```bash
pnpm exec cf workers secrets update GEMINI_API_KEY --type secret_text
```

这样就完成 Gemini 摘要配置，`GEMINI_BASE_URL` 可以省略。选择其他模式时，按表替换模式、模型和密钥名即可；两个示例文件也已按供应商分组。

使用官方接口时三种 Base URL 均可省略；使用其他 OpenAI 兼容服务或代理时，填写该模式的 Base URL。地址必须是 HTTPS 基础路径，不要带 `/chat/completions` 或 `:generateContent` 等完整方法路径。供应商扩展参数和 OpenRouter 专用选项见 [详细配置](docs/ai-maintenance/configuration-and-secrets.md#三种摘要模式)。

### 3. 邮件兜底：按需配置

Gmail 主备份成功时不会使用这些配置。正式收信建议配置 Cloudflare Email Sending，减少 Gmail 授权失效或接口故障造成的备份失败。

| 必填项 | 说明 |
|---|---|
| `BACKUP_EMAIL_TO` | 能独立收信、不会路由回本 Worker 的邮箱 |
| `CF_EMAIL_FROM` | 已验证的 Cloudflare 发件地址 |
| `EMAIL` 绑定 | `cloudflare.config.ts` 中名为 `EMAIL` 的 `bindings.sendEmail` 绑定，`allowedSenderAddresses` 包含 `CF_EMAIL_FROM` |

<details>
<summary>展开兜底配置步骤和生产 Secret 命令</summary>

本地在 `.dev.vars` 中取消兜底项的注释并填写。生产先验证发件域名，取消 `cloudflare.config.ts` 中 `EMAIL` 的注释并将 `allowedSenderAddresses` 替换为已验证发件地址，再写入收发件地址：

```bash
pnpm exec cf workers secrets update BACKUP_EMAIL_TO --type secret_text
pnpm exec cf workers secrets update CF_EMAIL_FROM --type secret_text
```

发信账号准备见 [Gmail 与兜底设置](docs/gmail-oauth-setup.md)。未配置时，Gmail 写入失败就会告警并报错，由发件方重投。

</details>

### 4. 可选参数：默认可不填

`SUMMARY_PROMPT` 默认使用内置中文提示词，`MAX_PARSE_BYTES` 默认 10 MiB。需要调整时再加入 `cloudflare.config.ts` 的 `env`，完整默认值见 [共用配置](docs/ai-maintenance/configuration-and-secrets.md#共用配置)。

有些服务只接受 Gmail 地址时，可以开启 Gmail 直收通知：Gmail 过滤器给直收邮件加标签，Pub/Sub 推送到 Worker 后生成摘要。需要设置 `GMAIL_DIRECT_TOPIC`、`GMAIL_DIRECT_LABEL` 和 Secret `GMAIL_DIRECT_PUSH_SECRET`；监听更多 Gmail 账号时，每个账号再补一组带编号的 `GMAIL_REFRESH_TOKEN_2`、`GMAIL_DIRECT_LABEL_2` 等。步骤见 [Gmail 直收通知](docs/gmail-direct-setup.md)。

## 部署与验证

```bash
pnpm typecheck
pnpm build
pnpm run deploy
```

- `verify:config` 可用于部署前单独检查配置，不写文件；检查内容包括队列绑定、通知渠道和摘要配置，OpenRouter 模式会查询公开模型列表，确认模型存在；配置了固定供应商时，还会确认这些供应商提供对应模型。
- `build` 使用示例配置在本地打包，不上传。
- `deploy` 检查本机配置，再做类型检查、构建并部署，不修改 `cloudflare.config.ts`。

部署后完成以下设置：

1. 按所选 `NOTIFICATION_PROVIDER` 完成端点绑定：选 `telegram` 时按 [Telegram 设置](docs/telegram-setup.md#注册-webhook) 注册 `https://<你的 Worker 地址>/telegram/webhook`；选 `discord` 时按 [Discord 设置](docs/discord-setup.md#配置交互端点-url) 注册 `https://<你的 Worker 地址>/discord/interactions`。
2. 在 Cloudflare Email Routing 中，将指定地址或 catch-all 设置为发送到这个 Worker。
3. 访问 `https://<你的 Worker 地址>/health`，确认 HTTP 入口有响应。
4. 发送普通邮件和带附件邮件，确认 Gmail 原件、所选渠道的摘要通知、点「原文」后能查看正文并「返回摘要」，附件能在 Gmail 中查看。

`/health` 只证明程序在响应，不表示 KV、队列、发信绑定或外部账号可用。真实收信才能验证备份和通知渠道。删除按钮会将 Gmail 中对应的邮件移入垃圾箱，请只用测试邮件验证。

## 使用限制

- Telegram 与 Discord 原文显示可读文本，长内容会截断；完整排版和附件在 Gmail 中查看。
- “返回摘要”会重新读取 Gmail 中的邮件，按当前配置再次调用 AI，相当于刷新摘要，可能产生额外费用。
- 原件走兜底的邮件不在 Gmail 中，消息不带按钮。
- 通知重试受队列限制：最多重试 100 次，且不超过队列的保留时间（Workers 免费计划 24 小时，付费计划默认 4 天）。
- 大邮件受 Worker 内存、执行时间和供应商附件限制约束；`MAX_PARSE_BYTES` 只控制解析大小。
- 邮件到达 Worker 前的拒收或路由问题，需要在 Cloudflare 控制台排查。

数据保存期限、删除范围和 AI 服务的数据处理行为见 [隐私说明](docs/privacy.md)。

## 开发与维护

```bash
pnpm dev
pnpm check:public
```

默认手动部署。本机需要提交后自动部署时，可按 [运维文档](docs/ai-maintenance/operations.md#自动部署) 开启 Git hooks。

- [配置、绑定与 Secrets](docs/ai-maintenance/configuration-and-secrets.md)
- [部署更新、回滚和故障排查](docs/ai-maintenance/operations.md)
- [维护指南](docs/ai-maintenance/maintenance-guide.md) / [设计说明](docs/ai-maintenance/design-decisions.md)
- [贡献指南](CONTRIBUTING.md) / [安全问题](SECURITY.md)

GitHub CI 检查提交快照和仓库约定，执行类型检查和端到端测试（含打包），不访问生产账号。项目使用 [MIT 许可证](LICENSE)。
