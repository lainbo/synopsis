# 配置、绑定与 Secrets

## 填写顺序

| 分组 | 必须填写的内容 | 可以先不填的内容 |
|---|---|---|
| 基础必填 | Gmail 的 3 项授权信息、`MAIL_KV` 和 `MAIL_QUEUE` 绑定 | — |
| 通知二选一 | 所选渠道的 3 项密钥；`NOTIFICATION_PROVIDER` 默认 `telegram`，选 `discord` 需显式指定 | 另一通知渠道的全部变量 |
| AI 三选一 | 所选模式的模型和 API key；`SUMMARY_PROVIDER` 默认 `openai`，其他模式需显式指定 | 另外两家的全部变量；使用官方接口时的 Base URL |
| 邮件兜底 | 使用 Cloudflare Email Sending 兜底时，补齐收发件地址和 `EMAIL` 绑定 | 暂不使用兜底时可省略；正式收信建议配置 |
| Gmail 直收通知 | 启用时同时填写主题、标签和推送 token；每增加一个账号，补一组带编号的 refresh token 和标签 | 不需要直收通知时全部省略 |
| 共用可选项 | 无 | 提示词、Gmail 用户标识、解析大小等均有默认行为 |

例如选 Gemini，只需在基础配置之外设置 `SUMMARY_PROVIDER=gemini`、`GEMINI_MODEL` 和 `GEMINI_API_KEY`。`GEMINI_BASE_URL` 默认使用 Google 官方地址，OpenAI 和 OpenRouter 的配置均可省略。

## 文件分工

- `cloudflare.config.example.ts`：公开模板，AI 模式按供应商分组，可选参数和发信兜底绑定以注释提供。
- `cloudflare.config.ts`：本机私有配置，被 Git 忽略；保存 Worker 名称和触发器，`env` 保存 KV、队列和发信绑定，以及模式、模型、基础地址和可选参数。普通变量写成 `变量名: bindings.text("值")`。不要在其中填写 API key。
- `vite.config.ts`：构建配置。`pnpm build` 使用 `example` 模式，按公开模板构建；`cf dev` 和 `cf deploy` 使用本机私有配置。
- `.dev.vars.example`：公开的本地密钥模板；复制为被忽略的 `.dev.vars` 后，填写基础必填组，只取消所选 AI 密钥及所需兜底配置的注释。
- Cloudflare Secrets：生产密钥，使用 `pnpm exec cf workers secrets update 名称 --type secret_text` 交互写入。

下文的账号信息、API key、webhook 密钥和兜底邮箱地址，本地放 `.dev.vars`，生产用 Secret 保存。其他变量和绑定放在 `cloudflare.config.ts` 的 `env` 中。`.dev.vars` 不会自动成为生产 Secrets。

维护中可按任务需要读取、使用真实配置；日志、文档、提交和回复只保留脱敏结果。不要把凭据放进 URL、命令行参数或公开示例。私有配置需自行安全备份。

## 基础必填与通知二选一

**新通知只发往一个渠道。** `NOTIFICATION_PROVIDER` 在 `cloudflare.config.ts` 的 `env` 中取 `telegram`（默认）或 `discord`，摘要和告警都发往该渠道；部署前检查也会校验该值。切换后，旧渠道的密钥仍在时，旧消息上的按钮照常可用。Gmail 原件备份的 3 项始终必填，通知密钥只需准备所选渠道的 3 项：

| 变量 | 适用范围 | 填写内容 |
|---|---|---|
| `GMAIL_CLIENT_ID` | 始终必填 | 自己的 Google OAuth 客户端 ID |
| `GMAIL_CLIENT_SECRET` | 始终必填 | 同一个 OAuth 客户端的密钥 |
| `GMAIL_REFRESH_TOKEN` | 始终必填 | Gmail 授权账号的 refresh token |
| `TG_BOT_TOKEN` | `NOTIFICATION_PROVIDER=telegram` | Telegram Bot 密钥 |
| `TG_CHAT_ID` | `NOTIFICATION_PROVIDER=telegram` | 本人私聊 ID，必须是正整数字符串；不支持群组，先向 Bot 发送 `/start` |
| `TG_WEBHOOK_SECRET` | `NOTIFICATION_PROVIDER=telegram` | 自行生成随机字符串，使用字母、数字、下划线或短横线；注册 webhook 时将同一个值作为 `secret_token` |
| `DISCORD_BOT_TOKEN` | `NOTIFICATION_PROVIDER=discord` | Discord 开发者门户生成的 Bot 密钥 |
| `DISCORD_USER_ID` | `NOTIFICATION_PROVIDER=discord` | 本人的正整数 Discord 用户 ID；Bot 须与本人共处至少一个个人服务器以发起私信 |
| `DISCORD_PUBLIC_KEY` | `NOTIFICATION_PROVIDER=discord` | Discord 应用的 64 位十六进制 Ed25519 公钥；未设置时 `/discord/interactions` 返回 404 |

`MAIL_KV` 也是必填绑定，在 `cloudflare.config.ts` 中用 `bindings.kv` 填写 namespace ID，`pnpm dev` 使用本地模拟的 KV。它保存重投去重记录和 Gmail 直收的监听状态，不保存邮件内容。

`MAIL_QUEUE` 同为必填绑定，用 `pnpm exec cf queues create --queue-name synopsis-mail` 创建队列，再按 `cloudflare.config.example.ts` 同时配置 `env` 中的 `MAIL_QUEUE` 和 `triggers` 中的 `triggers.queue`。缺少 `MAIL_QUEUE` 时收到的邮件无法入队，缺少 `triggers.queue` 时摘要不会发出，部署前检查会拦下这两种情况。`maxBatchSize` 为 1，一封邮件的失败不影响其他邮件；`maxRetries` 为 100，是 Queues 允许的最大值。

Gmail 授权过程见 [Gmail 设置](../gmail-oauth-setup.md)，Bot 设置分别见 [Telegram 设置](../telegram-setup.md) 和 [Discord 设置](../discord-setup.md)。

## 三种摘要模式

**只配置其中一种。** `SUMMARY_PROVIDER` 取 `openai`（默认）、`openrouter` 或 `gemini`。代码按该变量选择实现，接口域名不会改变模式。模型没有默认值，必须填写；API key 只需准备当前模式对应的一项。

| `SUMMARY_PROVIDER` | 必填模型（`env`） | 必填密钥（本地 `.dev.vars` / 生产 Secret） | 可选地址变量及默认值 |
|---|---|---|---|
| `openai` | `OPENAI_MODEL` | `OPENAI_API_KEY` | `OPENAI_BASE_URL=https://api.openai.com/v1` |
| `openrouter` | `OPENROUTER_MODEL` | `OPENROUTER_API_KEY` | `OPENROUTER_BASE_URL=https://openrouter.ai/api/v1` |
| `gemini` | `GEMINI_MODEL` | `GEMINI_API_KEY` | `GEMINI_BASE_URL=https://generativelanguage.googleapis.com/v1beta` |

基础地址可省略或留空，使用上表中的官方默认值。使用其他 OpenAI 兼容服务或代理时，需填写对应服务的基础地址。地址必须使用 HTTPS，不包含账号密码、查询参数或 fragment；末尾 `/` 会自动去掉。填写基础路径即可，不要填完整方法路径。代理也能看到请求内容和密钥，应由使用者自行选择可信服务。

缺少当前模式的模型或密钥，或填写的基础地址不合法时，三种模式都返回对应的 `*_config_invalid`，不发起摘要请求；占位通知提示检查对应的模型、密钥和基础地址，原件备份不受影响。

### 通用 OpenAI 兼容模式

最少在 `env` 中配置以下内容，并写入 `OPENAI_API_KEY`：

```ts
SUMMARY_PROVIDER: bindings.text("openai"),
OPENAI_MODEL: bindings.text("YOUR_MODEL_ID"),
```

`OPENAI_BASE_URL` 可省略，默认使用 OpenAI 官方地址。认证使用 `OPENAI_API_KEY` Bearer，请求路径追加 `/chat/completions`。

请求固定发送 `reasoning_effort=low`。该参数只对推理模型有效，不接受该参数的模型可能返回 400。

`OPENAI_EXTRA_BODY` 可省略，默认不传其他扩展参数。填写时使用 JSON 对象字符串，例如 `bindings.text('{"max_completion_tokens":1024}')`。不能覆盖程序管理的 `model`、`messages` 和 `stream`；使用单条 user 消息和非流式请求。`temperature`、token 上限等可选参数由使用者按模型的接口文档填写。

例如通过通用模式访问 OpenRouter，允许填写：

```ts
SUMMARY_PROVIDER: bindings.text("openai"),
OPENAI_BASE_URL: bindings.text("https://openrouter.ai/api/v1"),
OPENAI_MODEL: bindings.text("YOUR_OPENROUTER_MODEL_ID"),
OPENAI_EXTRA_BODY: bindings.text('{"provider":{"zdr":true}}'),
```

此时密钥使用 `OPENAI_API_KEY`。请求始终使用 `OPENAI_MODEL` 指定的模型，额外参数原样发送，重试沿用相同的 ZDR 设置。配置检查校验模型名、基础地址和额外 JSON 参数。

缺少模型或密钥，或填写的基础地址、`OPENAI_EXTRA_BODY` 不合法时返回配置错误。`OPENAI_EXTRA_BODY` 可留空。响应读取 `choices[0].message.content`；空内容、格式异常、输出截断均视为失败。HTTP 错误只报告状态码，防止供应商错误正文泄露输入内容。

`finish_reason=content_filter` 或非空 `message.refusal` 视为供应商拒绝生成，返回 `openai_blocked` 并结束本次摘要调用；响应中的残留文字不作为成功摘要。

超时、网络错误、408/409/425/429、5xx 和无效摘要最多尝试 3 次；单次超时 12 秒，覆盖正文读取；`Retry-After` 最多等待 2 秒。参考 [Chat Completions](https://developers.openai.com/api/reference/typescript/resources/chat/subresources/completions/methods/create)。

### OpenRouter 专用模式

最少在 `env` 中配置以下内容，并写入 `OPENROUTER_API_KEY`：

```ts
SUMMARY_PROVIDER: bindings.text("openrouter"),
OPENROUTER_MODEL: bindings.text("YOUR_OPENROUTER_MODEL_ID"),
```

以下均为可选项：

| 变量 | 不填写时的行为 |
|---|---|
| `OPENROUTER_BASE_URL` | 使用 `https://openrouter.ai/api/v1` |
| `OPENROUTER_PROVIDERS` | 主模型由 OpenRouter 自动选择供应商 |
| `OPENROUTER_FALLBACK_MODEL` | 只使用主模型，不切换备用模型 |
| `OPENROUTER_FALLBACK_PROVIDERS` | 备用模型由 OpenRouter 自动选择供应商 |
| `OPENROUTER_ZDR` | 请求不携带 `provider` 参数；设为 `true` 或 `1` 时开启下述隐私路由行为 |

认证使用 `OPENROUTER_API_KEY` Bearer，请求路径追加 `/chat/completions`。缺少模型或密钥，或填写的基础地址不合法时返回配置错误。每次请求发送单个 `model`、`max_tokens=2048`、`temperature=0.2` 和 `reasoning: { effort: "low", exclude: true }`。不支持 reasoning 的模型由 OpenRouter 忽略该参数。

配置备用模型后，主模型遇到网络、超时、403/408/409/425/429、5xx、路由不可用、无效响应、空摘要或截断等可切换错误时，下一次请求切备用模型。普通的 401/402 状态错误直接结束请求。首次通知的摘要由备用模型生成时，另发一条模型切换告警，列出主模型、实际响应的备用模型和主模型的失败原因，例如 `openrouter_output_truncated`。

`OPENROUTER_PROVIDERS` 和 `OPENROUTER_FALLBACK_PROVIDERS` 分别为主模型和备用模型填写逗号分隔的 OpenRouter 供应商标识，例如 `baseten/fast,fireworks/us`。配置后，对应模型的请求携带 `provider: { order: [...], allow_fallbacks: false }`：OpenRouter 按列出的顺序选择供应商，前一家不可用时换下一家，不会转到列表以外的供应商；列出的供应商都不可用时，本次请求失败。未配置的一方仍由 OpenRouter 自动选择供应商。标识取自模型页供应商端点的 tag：带变体的写法（如 `fireworks/us`）只匹配该端点，只写供应商名（如 `fireworks`）会匹配该供应商的全部端点，包括 spot 等变体。固定供应商应搭配不带 `~` 的固定版本模型 ID，别名切换到新版本后，列出的供应商不一定提供新版本。

`finish_reason=content_filter` 或非空 `message.refusal` 返回 `openrouter_blocked`，结束本次摘要调用，不重试、切换备用模型或放宽 ZDR 限制；响应中的残留文字不作为成功摘要。

`OPENROUTER_ZDR=true` 或 `1` 时请求携带 `provider: { zdr: true }`，优先要求供应商不保留请求数据；放宽限制后的重试不再携带 `zdr`，配置了固定供应商时，对应模型放宽后仍只走列出的供应商。路由不可用指 OpenRouter 返回 HTTP 404，且错误正文提示 ZDR 或没有可用端点，例如开启 ZDR 后列出的供应商都不满足要求；限流等其他状态的错误按各自的 HTTP 状态处理，429 照常重试。主模型遇到 ZDR 路由不可用或 403 时，先切换到已配置的备用模型；未配置备用模型时，在主模型上放宽 ZDR 限制。备用模型遇到相同的路由错误时，在备用模型上放宽限制。通知消息会显示隐私路由提示，首次通知和“返回摘要”都适用。账号级限制仍可能继续强制 ZDR，实际数据保留规则取决于最终路由。详见 [OpenRouter 路由设置](https://openrouter.ai/docs/guides/routing/provider-selection)。

同一模型、同一 ZDR 设置下，每轮最多尝试 3 次，包含首次请求。配置备用模型时，主模型在首次可切换错误后结束该轮；备用模型和 ZDR 降级分别开始新一轮。ZDR 路由不可用或 403 会立即结束当前 ZDR 轮次，其他瞬时错误按该轮上限重试。整个摘要调用可能达到以下请求次数：

| ZDR 设置 | 单个模型 | 配置备用模型 |
|---|---|---|
| 关闭 | 最多 3 次 | 最多 4 次 |
| 开启且触发 ZDR 降级 | 最多 6 次 | 最多 7 次 |

这些是请求次数上限，实际次数取决于错误序列。单次超时 12 秒，覆盖响应头和正文读取；`Retry-After` 最多等待 2 秒。整个调用还受 Worker 执行时间限制。

`pnpm verify:config` 和 `pnpm run deploy` 会查询公开模型列表，主模型或备用模型不存在时停止，不写文件。配置 `OPENROUTER_PROVIDERS` 或 `OPENROUTER_FALLBACK_PROVIDERS` 时，还会查询对应模型的公开供应商端点列表，有供应商当前不提供该模型，或配置 `OPENROUTER_FALLBACK_PROVIDERS` 但未配置与主模型不同的备用模型时同样停止。模型列表默认访问官方地址，可用本机环境变量 `OPENROUTER_MODELS_URL` 覆盖。错误详情会脱敏、截断后显示在通知消息中。

### Gemini 原生模式

最少在 `env` 中配置以下内容，并写入 `GEMINI_API_KEY`：

```ts
SUMMARY_PROVIDER: bindings.text("gemini"),
GEMINI_MODEL: bindings.text("YOUR_GEMINI_MODEL_ID"),
```

`GEMINI_BASE_URL` 可省略，默认使用 `https://generativelanguage.googleapis.com/v1beta`；仅使用代理等自定义入口时需要填写。无需配置 OpenAI 或 OpenRouter 的模型、密钥和基础地址。

认证使用 `x-goog-api-key` 请求头，请求路径追加 `/models/{model}:generateContent`。请求发送 `contents[].parts[].text`、`generationConfig.maxOutputTokens=2048` 和 `thinkingConfig.thinkingLevel=low`，`GEMINI_MODEL` 需使用支持 `thinkingLevel` 的模型。响应跳过 `thought: true` 的内容，`MAX_TOKENS` 视为截断失败。

提示词被拦截，或响应包含 `SAFETY`、`RECITATION` 等已识别的拒绝原因时，返回 `gemini_blocked` 并结束本次摘要调用；响应中的残留文字不作为成功摘要。

该模式使用 Gemini 配置；缺少模型或密钥，或填写的基础地址不合法时返回配置错误。瞬时错误最多尝试 3 次，单次超时 12 秒包含正文读取，`Retry-After` 最多 2 秒。部署时检查模型名和基础地址，模型的实际可用性需要真实调用确认。

## 邮件兜底：按需配置

Gmail 主备份成功时不会读取这些配置；Gmail 失败后尝试 Cloudflare Email Sending。正式收信建议配置，减少 Gmail 授权失效或接口故障造成的备份失败。

| 必填项 | 配置位置与要求 |
|---|---|
| `BACKUP_EMAIL_TO` | 本地 `.dev.vars` / 生产 Secret；能独立收信，避免再次路由回本 Worker |
| `CF_EMAIL_FROM` | 本地 `.dev.vars` / 生产 Secret；已验证的 Cloudflare 发件地址 |
| `EMAIL` 绑定 | 取消 `cloudflare.config.ts` 中 `EMAIL` 的注释；`allowedSenderAddresses` 包含 `CF_EMAIL_FROM` 使用的地址 |

这些变量和绑定没有默认值。未配置兜底时，Gmail 写入失败就会通过所选通知渠道告警并报错，由发件方重投；此时原件备份完全依赖 Gmail。发信账号设置见 [Gmail 与兜底设置](../gmail-oauth-setup.md)。

## Gmail 直收通知：可选

直接发到 Gmail 的邮件也生成摘要并通知所选渠道，可以同时监听多个 Gmail 账号。未设置 `GMAIL_DIRECT_TOPIC` 时功能关闭，`/gmail/push` 和 `/gmail/watch` 返回 404，定时任务不做任何事。

| 变量 | 配置位置 | 填写内容 |
|---|---|---|
| `GMAIL_DIRECT_TOPIC` | `cloudflare.config.ts` 的 `env` | Pub/Sub 主题全名，格式 `projects/YOUR_GCP_PROJECT_ID/topics/YOUR_TOPIC`；所有账号共用 |
| `GMAIL_DIRECT_LABEL` | `cloudflare.config.ts` 的 `env` | 账号 1 的 Gmail 过滤器为直收邮件添加的标签名称；嵌套标签写完整路径 |
| `GMAIL_DIRECT_PUSH_SECRET` | 本地 `.dev.vars` / 生产 Secret | 自行生成的随机字符串，与 Pub/Sub 推送地址中的 `token` 参数一致，手动建立监听也使用它；所有账号共用 |
| `GMAIL_REFRESH_TOKEN_<编号>` | 本地 `.dev.vars` / 生产 Secret | 第 2 个起的直收账号的 refresh token，编号从 2 开始，例如 `GMAIL_REFRESH_TOKEN_2`；使用与账号 1 相同的 OAuth 客户端取得 |
| `GMAIL_DIRECT_LABEL_<编号>` | `cloudflare.config.ts` 的 `env` | 对应编号账号的过滤器标签名称，例如 `GMAIL_DIRECT_LABEL_2` |

账号 1 是 Gmail 主备份写入的账号，使用 `GMAIL_REFRESH_TOKEN` 和 `GMAIL_DIRECT_LABEL`。设置 `GMAIL_DIRECT_TOPIC` 后，Worker 把账号 1 和每个已设置的 `GMAIL_REFRESH_TOKEN_<编号>` 都视为直收账号，按编号从小到大逐个续期监听。每个账号的标签变量为必填；缺少时只有该账号的监听续期失败并告警，其他账号不受影响。修改主题或某个账号的标签后，[手动建立一次监听](../gmail-direct-setup.md#建立监听)，或等到每天台北时间 12:00 的定时任务。

编号与邮箱一一对应，监听记录、同步位置、去重记录和消息按钮都带编号。停用某个账号时保留其他账号的编号；换成另一个邮箱时使用新编号。Gmail 过滤器、Pub/Sub 主题授权、推送订阅和添加账号的步骤见 [Gmail 直收通知](../gmail-direct-setup.md)。这些值属于个人账号信息，只写在本机私有配置和 Secrets 中。

## 共用配置

**以下全部可选，一般无需填写。** 需要调整时加入 `cloudflare.config.ts` 的 `env`。

| 变量 | 省略时的默认值或行为 | 用途 |
|---|---|---|
| `GMAIL_USER_ID` | `me` | 原始 MIME 写入 OAuth 授权账号；Gmail 直收账号 1 也读取该账号，第 2 个起的账号固定使用 `me` |
| `SUMMARY_PROMPT` | 内置中文摘要提示词 | 自定义模板支持 `{{MAIL_TO}}`、`{{EMAIL_TEXT}}`，没放正文占位符时自动追加正文 |
| `MAX_PARSE_BYTES` | `10485760`（10 MiB） | 只限制 MIME 解析，不限制原始邮件备份；从 Gmail 读取邮件时，`sizeEstimate` 超过该值就不下载原件，通知说明邮件较大，不生成摘要 |
| `ENVIRONMENT` | `development`；示例设为 `production` | 仅为健康检查环境标识 |
