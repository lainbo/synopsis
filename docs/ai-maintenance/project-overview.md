# 项目全貌

## 项目目标

Synopsis 为个人域名邮件提供 Gmail 原件备份，并通过 Telegram 私聊或 Discord 私信（由 `NOTIFICATION_PROVIDER` 二选一）推送中文摘要。邮件先尝试写入 Gmail，失败后尝试 Cloudflare Email Sending 兜底；AI 摘要或 IM 通知失败不得影响已经完成的备份。

直接发到 Gmail 的邮件可选择通过 Gmail 过滤器标签和 Pub/Sub 推送接入，原件已在 Gmail 中，只生成摘要并推送到所选通知渠道。

项目支持两种通知渠道、三种摘要模式、本人 Bot 私聊/私信和可选的本机自动部署。仓库提供示例配置，账号信息由部署者自行填写，生产密钥保存在 Cloudflare Secrets。

## 技术栈

| 组件 | 用途 |
|---|---|
| TypeScript、Cloudflare Workers | 邮件处理与 HTTP、定时任务入口 |
| Cloudflare Email Routing | 接收域名邮件并交给 Worker |
| Cloudflare KV | 处理状态、可读正文、消息映射与告警去重记录 |
| Gmail API | `users.messages.insert` 保存原始 MIME，`trash` 将备份副本或直收邮件移入垃圾箱；直收通知使用 `users.watch`、`history.list` 和 `messages.get` |
| Google Cloud Pub/Sub | 可选，把 Gmail 直收邮件的变化推送到 Worker |
| Cloudflare Email Sending | 发送带 `original.eml` 的兜底邮件 |
| Telegram Bot API | `NOTIFICATION_PROVIDER=telegram`（默认）时的摘要、正文查看、邮件操作和告警 |
| Discord Bot API 与 HTTP Interactions | `NOTIFICATION_PROVIDER=discord` 时的私信摘要、正文查看、邮件操作和告警（Web Crypto Ed25519 验签） |
| OpenAI 兼容接口、OpenRouter、Gemini | 按 `SUMMARY_PROVIDER` 选择一种服务生成摘要 |
| Hono | HTTP 路由 |
| postal-mime、html-to-text | 解析 MIME，将 HTML 转换成可读正文 |

入口与调用关系见 [架构文档](architecture.md)，设计原因和可靠性边界见 [设计说明](design-decisions.md)。

## 使用范围

当前面向个人使用：Gmail 主备份写入一个授权账号，Gmail 直收通知可监听多个授权账号，通知渠道在本人 Telegram 私聊与本人 Discord 私信中二选一。原文在 Bot 中以内联消息显示，完整排版与附件保存在备份邮箱。正文缓存和消息映射默认保存 7 天。

通知在后台即时尝试，Cron 扫描 KV 状态对当前所选通知渠道进行补偿。恢复能力受已保存状态和缓存限制，KV 不提供严格互斥或“恰好一次”保证。

详细限制见 [隐私与使用限制](../privacy.md)。
