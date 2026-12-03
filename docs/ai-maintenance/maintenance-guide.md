# 维护指南

## 修改前先确认任务类型

仓库文件换行符只使用 LF。

| 任务 | 先看 |
|------|------|
| 改邮件接收、解析、幂等 | `src/handlers/email.ts`、`processing-id.ts`、`processing-state.ts`、`mime-parser.ts` |
| 改 Gmail 或备份兜底 | `backup-orchestrator.ts`、`gmail-auth.ts`、`gmail-api.ts`、`gmail-backup.ts`、`cloudflare-email-fallback.ts` |
| 改 Gmail 直收 | `src/handlers/gmail-push.ts`、`gmail-direct.ts`、`config.ts`（账号编号与变量名）、`gmail-auth.ts`、`gmail-api.ts`、`mime-parser.ts`、`notification-orchestrator.ts`、`docs/gmail-direct-setup.md` |
| 改摘要或 Telegram / Discord 通知 | `notification-orchestrator.ts`、`email-summary.ts`、`summary-request.ts`、`openai-summary.ts`、`openrouter-summary.ts`、`gemini-summary.ts`、`telegram.ts`、`discord.ts`、`email-cache.ts` |
| 改 Telegram 或 Discord 按钮 | `telegram-callback.ts`、`discord-interactions.ts`、`telegram.ts`、`discord.ts`、`email-cache.ts`、`gmail-backup.ts` |
| 改 Cron 补偿 | `cron-monitor.ts`、`telegram-compensation.ts`、`processing-state.ts`、`reliability-alerts.ts`、`gmail-direct.ts`（监听续期和每日同步） |
| 改配置 | `src/types.ts`、`config.ts`、`wrangler.example.jsonc`（本机实际配置为被忽略的 `wrangler.jsonc`）、`docs/gmail-oauth-setup.md`、`docs/telegram-setup.md`、`docs/discord-setup.md`、`docs/gmail-direct-setup.md` |

## 不变量清单

修改代码时必须保护这些行为：

- Gmail/fallback 备份链路不能被 Telegram、Discord、摘要供应商、正文缓存、消息映射写入失败阻断。
- `state.backup_done=true` 时，重试不能重复写 Gmail 或 fallback；但未完成的通知和告警仍可由 Cron 按当前 `NOTIFICATION_PROVIDER` 补偿。
- 全部备份 provider 失败时，要记录 `backup_error_chain`，尝试 critical alert，然后抛错触发 Cloudflare retry。
- Gmail 主备份失败但 fallback 成功时，不能抛错触发整封邮件重试；应记录 fallback 状态并发送/补偿告警。
- 识别为本项目兜底邮件转回的入站邮件，只能写 Gmail，不得再次发送兜底邮件，也不写处理状态、不请求 AI；Gmail 失败时抛错拒收。识别条件见 [架构](architecture.md#主流程)。
- 供应商发送的 `try/catch` 只包含发送调用；备份成功后的 KV 保存失败不能触发下一家供应商。成功结果保留在当前处理状态中，后续通知写入会再次保存该结果。
- 处理状态、邮件缓存和消息映射写入通过 `putKvValue` 处理 429：等待 1 秒后重试一次，其他错误直接交给调用方。摘要与通知结果合并写入处理状态。
- Gmail insert 走 `/upload/.../messages?uploadType=multipart`（multipart/related，JSON metadata + `message/rfc822` 原始字节），不把整封原件放进 JSON 的 `raw` 字段，以免体积明显变大。
- Cloudflare Email Sending fallback 必须附带 `original.eml`（原始 MIME）附件；解析被跳过或失败时占位正文不算备份，附件才是。CF binding 附件 `content` 传 `ArrayBuffer`。Cloudflare Email Sending 整封邮件上限为 25 MiB，包含正文和附件，按附件原始字节计算，已验证目标地址和其他收件人相同，见 [Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/) 和 [实测记录](design-decisions.md#原件保存与状态写入)。Workers Free 计划只能发给账号中的已验证目标地址，发给已验证目标地址在任何计划下都不计入发送额度，因此 `BACKUP_EMAIL_TO` 应验证为 Email Routing 目标地址。入站 Email Routing 上限为 25 MiB；原件作为附件重新封装后的兜底邮件仍须满足发送大小限制。
- `handleEmail` 和 Gmail 直收的首次状态写入都通过 `buildNotificationPendingPatch()` 按当前 `NOTIFICATION_PROVIDER` 初始化 `telegram_done: false` 或 `discord_done: false`、缓存 ID 和 `*_next_retry_at`（已完成时除外）。备份完成后先保存正文缓存，再进入 `waitUntil`；Cron 需要正文与缓存 ID 才能恢复摘要。正文准备失败时通知入口再尝试一次，不能使原件备份重试。
- Cron 仅为已完成备份的邮件按当前 `NOTIFICATION_PROVIDER` 补偿摘要通知；缓存没有摘要时重新生成，已有摘要时优先复用，并恢复缓存中的摘要结果。备份失败告警按各自状态补偿。摘要失败占位提示应准确反映备份状态。
- Telegram 或 Discord 失败不在当前 email handler 内循环重试；只记录所选渠道的状态和 `*_next_retry_at`。
- 首次通知和 Cron 补发共用 `notifyEmailSummary`。取得 Telegram 消息编号或 Discord 消息编号与私信频道编号后，映射或完成状态写入失败必须保存该编号，后续只修复映射与状态；邮件重投不得清空已有摘要缓存。
- Cron 遇到单封邮件的状态读取或补偿异常时继续处理其他邮件；`backup_done=true` 时不得补发旧的全部备份失败告警。
- 无 Message-ID 的处理编号必须包含实际 SMTP 收件地址与发件地址，不能仅凭原件哈希合并不同投递。
- Telegram callback 必须校验 `TG_WEBHOOK_SECRET`、私聊类型、本人 chat id 和点击者 id；Discord interactions 必须校验 `DISCORD_PUBLIC_KEY` 的 Ed25519 签名、私信上下文（无 `guild_id`）、本人 `DISCORD_USER_ID`、私信频道 ID 和 `msgmap:discord:<messageId>` 归属。
- Gmail 直收链路只能调用 Gmail 读取接口；推送入口校验 `GMAIL_DIRECT_PUSH_SECRET`，按推送体中的邮箱地址匹配到账号后只同步该账号，等同步结束或满 `PUSH_SYNC_WAIT_MS`（8 秒，须低于订阅 10 秒的确认期限）再返回 200，同步失败也返回 200；匹配不到时返回 404 交给 Pub/Sub 重投。单封邮件失败时不推进同步位置，`history.list` 返回 404 时才从当前位置重置。
- Gmail 直收不得引入自我调度的定时器或按推送触发的写操作；监听续期只在 Cron 中进行，告警按各账号的 `watch_alert` 键每天最多一次；每日同步只在计划时间为 UTC 04:00（台北时间 12:00）的那一轮执行，与续期结果无关。
- 直收账号以编号列表循环处理，不按账号数量写分支。账号 1 的变量名、KV 键和处理编号保持不带编号，改动这些名称会让已部署的单账号配置和状态失效；账号相关的变量名统一通过 `gmailAccountVar()` 生成。Gmail 主备份 `messages.insert` 只写入账号 1。
- Gmail 直收处理状态写入 `gmail_account`，消息映射写入 `gmailAccount`；「删邮件+消息」必须在映射记录的账号中操作，缺少该字段时按账号 1 处理。
- 原文经本人 Telegram 私聊或 Discord 私信按钮内联提供，读取正文或操作 Gmail 前须校验对应渠道的消息映射归属。

## 并发限制

KV 最终一致，以下操作不能提供严格的唯一性或互斥保证：

- `mergeProcessingState` 使用非原子的读改写；email handler、后台通知和 Cron 并发更新同一个 key 时可能丢失更新或产生重复处理、通知。
- `cron:lock` 使用 get 判空后 put，作用是降低重复执行概率；并发 Cron 仍可能同时通过检查。去重记录和 attempts 上限可以限制重复操作，但不构成严格的“恰好一次”保证。

## 修改可靠性逻辑前

备份顺序、状态保存和通知补偿承担具体的可靠性要求。修改前先阅读 [设计说明](design-decisions.md)，并对照当前代码、实际行为或脱敏日志。现有代码和设计说明无法解释特殊行为时，再查阅相关文件的 Git 历史。

建议流程：

1. 用 `rg` 或语义搜索定位相关代码和调用链。
2. 从实现、复现结果或脱敏日志中取得证据。
3. 现有代码和设计说明无法解释特殊行为时，查阅相关文件的 Git 历史。
4. 做最小范围修改。
5. 跑 `pnpm typecheck` 和 `git diff --check`，部署后从实际使用中观察结果。

重点核对：

- `backup-orchestrator.ts` 的 provider 顺序、throw 条件、alert 记录。
- `startEmailNotification()` 通过 `ctx.waitUntil` 执行通知的隔离语义，域名邮件和 Gmail 直收共用。
- `telegram-compensation.ts` 的 retry cap、按接收渠道去重的 final alert、mapping repair。
- `telegram-callback.ts` 与 `discord-interactions.ts` 的本人私聊/私信校验、消息映射归属、删除和 Gmail trash 行为。

## 常见改动建议

### 新增环境变量

1. 更新 `src/types.ts`。
2. 如果必填，用 `getRequiredEnv` 保持缺失配置时的明确失败行为。
3. 如果可选，定义默认值或显式降级行为。
4. 更新 [configuration-and-secrets.md](configuration-and-secrets.md)。
5. 不要在文档里写真实值。

### 新增外部 API 调用

1. 必须 try/catch 或返回结构化失败 reason。
2. reason 应 sanitized，适合日志和通知渠道告警；摘要失败文案统一走 `summary-error-text.ts`。
3. 失败不能泄露 token、完整 response、邮件正文或 raw MIME。
4. 如果调用在非核心链路，不得影响 Gmail/fallback 备份。
5. 新增或改变第三方 API 用法时，先确认项目实际版本，再查对应官方文档或 Context7。

### 修改 Telegram 消息或按钮

1. 按钮通过 `callback_data` 传递 `view_raw`、`back_summary` 或 `trash_gmail`，回调根据消息 ID 查找 KV 映射。
2. Telegram 消息正文统一走 `sendMessage` / `editMessageText` 且带 `parse_mode: "HTML"`：发送层逐行转义 `< > &`，把验证码行的单反引号码值转换成 `<code>` 供 Telegram 一键复制，其余文本原样保留（含 `\n\n` 空行，保证段落间可读）；callback 提示使用 `answerCallbackQuery.text`。
   发送和编辑统一通过 `renderHtmlMessage` 限长：在 HTML 转义前按 UTF-16 长度保守控制到 4096，按字素边界裁剪，预留截断说明和 `PRIVACY_ROUTE_NOTICE`。缓存保留完整摘要，补发时同样限长。
   原文 callback 同样交给发送层限长，不提前按字符串下标截断，以免拆开表情或丢失截断说明。所有 Telegram 请求默认 10 秒超时，严重备份失败告警为 2.5 秒；超时必须取消请求，覆盖响应头及正文读取。
3. `返回摘要` callback 先提示 `正在重新生成摘要…`，再用缓存的可读正文即时请求当前配置的摘要供应商，只更新当前 Telegram 消息，不写回 KV；失败时显示包含脱敏原因的摘要失败提示，备份结果保持有效。
   首次摘要因解析失败或大邮件被跳过时，沿用缓存中的首次通知文字，不请求 AI。
4. 所有 callback 先调用 `answerCallbackQuery` 再执行操作：回调不带点击时间，应答结果是判断点击是否过期的唯一依据。应答失败时记录 `telegram_callback_answer_failed`，不执行操作并返回 200；不要让应答失败变成 500，否则 Telegram 会按退避重试，同一用户的回调共用投递队列，后续点击会被堵住。应答之后无法再显示 callback 通知，后续失败只能记日志或另发消息。涉及告警文案的改动须同步运维文档。
5. 「🗑 删邮件+消息」仅在 Gmail 主备份成功、消息映射含 `gmailMessageId` 时出现。先不带文字应答，不显示通知，再删除 Telegram 消息，消息消失即代表删除成功：
   - 删除成功：立即删除该消息的 `msgmap`，重复送达的回调按已过期处理；Gmail 交给 `ctx.waitUntil()` 在响应后处理。Gmail 查询返回 404 或已有 `TRASH` 标签时视为完成，否则调用 trash，成功后删除正文缓存。失败时由 `sendGmailTrashFailedAlert()` 发送带「🗑 重试删除」按钮的提示，按钮同为 `trash_gmail`；提示消息写入复制原映射的 `msgmap`，正文缓存保留。后台任务只有响应后 30 秒，Gmail 请求没有单独的超时，被中止时不会发出提示。
   - 删除失败，常见于 Bot API 的 48 小时删除限制：当场处理 Gmail，并另发一条消息告知结果：Gmail 失败时提示重试，成功时提示消息删除失败、请重试或手动删除。两种情况都保留 KV。

### 修改 Discord 消息或交互

1. 按钮通过 `custom_id` 传递 `view_raw`、`back_summary` 或 `trash_gmail`，交互根据 `message.id` 查找 `msgmap:discord:<messageId>`。
2. `/discord/interactions` 必须对原始请求体字节与 `X-Signature-Timestamp` 执行 Web Crypto `Ed25519` 验签，不可先反序列化再重新序列化；`PING`（`type=1`）返回 `{"type":1}`。
3. 摘要与告警使用 `content`（上限 2000 字符），保证桌面端与移动端推送横幅直接显示摘要和验证码；「原文」使用 `embeds[0].description`（上限 4096 字符），「返回摘要」重新切回 `content` 并清空 `embeds: []`。Discord 按转义后的字符数校验上限，`renderDiscordMarkdown` 先逐行转义 Markdown 控制字符、用 `<url>` 包裹裸链接防止自动展开预览并保留验证码行的单反引号码值，再按字素边界裁剪并清理末尾悬空的转义反斜杠；所有请求显式带 `allowed_mentions: { parse: [] }`。
4. Discord HTTP 交互须在 3 秒内返回响应：「原文」只读 KV，直接返回 `UPDATE_MESSAGE`（`type=7`）；「返回摘要」（需请求 AI）和「🗑 删邮件+消息」（需调用外部删除接口）立即返回 `DEFERRED_UPDATE_MESSAGE`（`type=6`），在 `ctx.waitUntil()` 后台分别通过 `PATCH /webhooks/{application_id}/{token}/messages/@original` 编辑原消息，或先删除 Discord 消息与 `msgmap:discord` 再将 Gmail 移入垃圾箱。后台任务在响应后最多 30 秒，「返回摘要」遇到 AI 超时重试时可能被中止，消息停在原文视图。

### 修改 AI 摘要

1. `summary-prompt.ts` 是用户可见的输出契约，改动时同步更新相关维护文档，并在实际邮件摘要中观察结果。
   默认和自定义模板统一替换 `{{MAIL_TO}}`、`{{EMAIL_TEXT}}`；自定义模板没有正文占位符时，自动追加收件人和邮件正文。占位符替换使用函数，按字面值插入正文，不把 `$&` 等字符解释为替换指令，也不再次替换邮件内容中的占位符。
2. 邮件要求点击链接验证邮箱或账户、且未提供实际码值时，使用非验证码模板概括需要执行的动作。
3. 验证码模板A依次输出收件人、验证码和摘要。只有实际码值两侧允许使用单反引号 inline code，发送层会转换成 HTML `<code>`（配合 `parse_mode: HTML`），供 Telegram 渲染为可点击复制的等宽文字；“未识别”不要包成 inline code，也不要使用代码块或其他 markdown。
4. 邮件出现退订/取消订阅/Unsubscribe 等同义提示时，摘要可在模板B最后一行追加退订提醒，但仍不输出 URL。
5. 三种模式的请求参数、重试上限和部署检查规则见 [配置说明](configuration-and-secrets.md#三种摘要模式)。OpenRouter 的备用模型切换和 ZDR 降级各自会开始新一轮请求；修改时须核对整个摘要调用的请求次数。
6. 三个客户端的单次 12 秒超时覆盖响应头和响应正文读取；超时取消应返回对应的 `*_timeout`。ZDR 放宽限制后的提示在首次通知、补发与返回摘要中保持一致。
7. 解析失败或超过解析阈值时不请求 AI，分别记录 `summary_parse_failed`、`summary_skipped_large_email`。占位通知须说明原件已备份及完整内容在邮箱查看。可读正文为空时仍请求摘要，输入只含发件人、收件人、主题和时间。

## 提交前检查

公开文件检查脚本支持工作区、`--staged` 暂存区和 `--ref <提交>` 快照。提交前 hook 必须检查暂存区 Git 对象；发布前检查实际导出的提交。不得用工作区读取结果代替暂存区或提交内容。

代码改动推荐：

```bash
pnpm typecheck
git diff --check
```

只改文档至少：

```bash
git diff --check
```
