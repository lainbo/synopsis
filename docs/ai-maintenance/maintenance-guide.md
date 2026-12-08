# 维护指南

行为以代码和 `pnpm test:e2e` 为准。本文只记录代码和测试表达不了的约束与原因，设计依据和实测记录见 [设计说明](design-decisions.md)。

## 修改可靠性逻辑前

先读相关代码和 [设计说明](design-decisions.md)，从实现、复现结果或脱敏日志中取得证据；代码和设计说明解释不了的特殊行为，再查对应文件的 Git 历史。

重点核对：

- `handlers/email.ts` 和 `mail-backup.ts` 的备份顺序、抛错条件和去重：收信请求抛错会让发件方重投，只能在原件没有保存或摘要任务没有入队时抛错。
- `jobs/consumer.ts` 和 `mail-notification.ts` 的重试：任务抛错会从头执行，已经生成的摘要必须先交给 `notify` 任务。
- `channels/` 中各渠道的本人私聊/私信校验，以及先移入垃圾箱再删除消息的顺序。

## 并发限制

KV 最终一致，队列至少投递一次，都不能提供严格的唯一性或互斥保证。去重记录先读后写，同一封邮件并发到达时可能都读不到记录；任务也可能重复执行。

## 接入新的通知渠道

在 `src/channels/` 下新建目录，实现 `channel.ts` 中的接口，再加入 `registry.ts`，公共流程不需要改动。每个渠道用平台自己的能力处理时限、去重和按钮进度，不迁就其他平台的限制。同步 `src/types.ts`、`scripts/verify-summary-config.mjs` 中的渠道名称和配置文档。

## 测试尚未覆盖的约束

- Gmail 直收不得引入自我调度的定时器或按推送触发的写操作；监听续期只在每天的定时任务和手动的 `/gmail/watch` 中进行。

## 外部限制

Cloudflare Email Sending 整封邮件上限为 25 MiB，包含正文和附件，按附件原始字节计算，见 [Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/) 和 [实测记录](design-decisions.md#原件保存与去重)。Workers Free 计划只能发给账号中的已验证目标地址，发给已验证目标地址在任何计划下都不计入发送额度，因此 `BACKUP_EMAIL_TO` 应验证为 Email Routing 目标地址。入站 Email Routing 上限同为 25 MiB，原件重新封装成附件后的兜底邮件仍须满足发送大小限制。

## 新增外部 API 调用

1. 必须 try/catch 或返回结构化失败 reason。
2. reason 应脱敏，适合日志和通知渠道告警；摘要失败文案统一走 `summary-error-text.ts`。
3. 失败不能泄露 token、完整 response、邮件正文或 raw MIME。
4. 调用在非核心链路时，不得影响 Gmail/fallback 备份。
5. 新增或改变第三方 API 用法时，先确认项目实际版本，再查对应官方文档。

## Telegram 与 Discord 交互

- Telegram callback 先调用 `answerCallbackQuery` 再执行操作：回调不带点击时间，应答结果是判断点击是否过期的唯一依据。应答失败时记录 `telegram_callback_answer_failed`，不执行操作并返回 200；返回 500 会让 Telegram 按退避重试，同一用户的回调共用投递队列，后续点击会被堵住。应答之后无法再显示 callback 通知，后续失败只能记日志或另发消息。
- Discord HTTP 交互须在 3 秒内响应：2 秒内没有结果就先应答，再在 `ctx.waitUntil()` 后台完成，后台任务在响应后最多运行 30 秒。需要等待 AI 的操作交给队列。
- 涉及告警文案的改动同步 [运维文档](operations.md#告警语义)。

## AI 摘要

`summary-prompt.ts` 是用户可见的输出契约，改动时同步相关文档，并在实际邮件摘要中观察结果。
