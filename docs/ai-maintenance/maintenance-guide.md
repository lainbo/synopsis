# 维护指南

行为以代码和 `pnpm test:e2e` 为准。本文只记录代码和测试表达不了的约束与原因，设计依据和实测记录见 [设计说明](design-decisions.md)。

## 修改可靠性逻辑前

备份顺序、状态保存和通知补偿各自承担可靠性要求。先读相关代码和 [设计说明](design-decisions.md)，从实现、复现结果或脱敏日志中取得证据；代码和设计说明解释不了的特殊行为，再查对应文件的 Git 历史。

重点核对：

- `backup-orchestrator.ts` 的供应商顺序、抛错条件和告警记录。
- `startEmailNotification()` 通过 `ctx.waitUntil` 隔离通知，域名邮件和 Gmail 直收共用。
- `telegram-compensation.ts` 的重试上限、按渠道去重的最终失败告警和映射修复。
- `telegram-callback.ts` 与 `discord-interactions.ts` 的本人私聊/私信校验、消息映射归属、删除和 Gmail 移入垃圾箱。

## 并发限制

KV 最终一致，以下操作不能提供严格的唯一性或互斥保证：

- `mergeProcessingState` 使用非原子的读改写；email handler、后台通知和 Cron 并发更新同一个 key 时可能丢失更新或产生重复处理、通知。
- `cron:lock` 使用 get 判空后 put，作用是降低重复执行概率；并发 Cron 仍可能同时通过检查。去重记录和 attempts 上限可以限制重复操作，但不构成严格的“恰好一次”保证。

## 测试尚未覆盖的约束

- 邮件入口以 Cloudflare `message.to`（SMTP `RCPT TO`）作为实际收件地址并写入状态和缓存；摘要、原文查看、Cron 补偿和“返回摘要”都使用保存的 `to`，不回头解析邮件头 `To`。
- Discord 交互除验签外，还须校验私信上下文（无 `guild_id`）、本人 `DISCORD_USER_ID`、私信频道 ID 和 `msgmap:discord:<messageId>` 归属。
- Gmail 直收不得引入自我调度的定时器或按推送触发的写操作；监听续期只在 Cron 中进行，告警按各账号的 `watch_alert` 键每天最多一次；每日同步只在计划时间为 UTC 04:00（台北时间 12:00）的那一轮执行，与续期结果无关。

## 外部限制

Cloudflare Email Sending 整封邮件上限为 25 MiB，包含正文和附件，按附件原始字节计算，见 [Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/) 和 [实测记录](design-decisions.md#原件保存与状态写入)。Workers Free 计划只能发给账号中的已验证目标地址，发给已验证目标地址在任何计划下都不计入发送额度，因此 `BACKUP_EMAIL_TO` 应验证为 Email Routing 目标地址。入站 Email Routing 上限同为 25 MiB，原件重新封装成附件后的兜底邮件仍须满足发送大小限制。

## 新增外部 API 调用

1. 必须 try/catch 或返回结构化失败 reason。
2. reason 应脱敏，适合日志和通知渠道告警；摘要失败文案统一走 `summary-error-text.ts`。
3. 失败不能泄露 token、完整 response、邮件正文或 raw MIME。
4. 调用在非核心链路时，不得影响 Gmail/fallback 备份。
5. 新增或改变第三方 API 用法时，先确认项目实际版本，再查对应官方文档。

## Telegram 与 Discord 交互

- Telegram callback 先调用 `answerCallbackQuery` 再执行操作：回调不带点击时间，应答结果是判断点击是否过期的唯一依据。应答失败时记录 `telegram_callback_answer_failed`，不执行操作并返回 200；返回 500 会让 Telegram 按退避重试，同一用户的回调共用投递队列，后续点击会被堵住。应答之后无法再显示 callback 通知，后续失败只能记日志或另发消息。
- Discord HTTP 交互须在 3 秒内响应：需要外部请求的操作先应答，再在 `ctx.waitUntil()` 后台完成。「返回摘要」用 `UPDATE_MESSAGE`（type 7）把按钮改为禁用的「⏳ 摘要生成中…」，「删邮件+消息」返回 `DEFERRED_UPDATE_MESSAGE`（type 6）。后台任务在响应后最多 30 秒，被中止后按钮会一直禁用，因此「返回摘要」最多等待 25 秒就显示超时说明，摘要写入消息失败时恢复原文和「返回摘要」按钮。
- 涉及告警文案的改动同步 [运维文档](operations.md#告警语义)。

## AI 摘要

`summary-prompt.ts` 是用户可见的输出契约，改动时同步相关文档，并在实际邮件摘要中观察结果。
