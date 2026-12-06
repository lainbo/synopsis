# 隐私与使用限制

## 邮件数据去向

| 服务 | 接收的数据与用途 |
|---|---|
| Cloudflare Email Routing / Workers | 完整原始邮件，在 Worker 内解析和处理 |
| Gmail | 原始 MIME 和附件，保存在 OAuth 授权的账号 1；启用直收通知时，Worker 读取每个直收账号中带过滤器标签的直收邮件 |
| Google Cloud Pub/Sub | 启用直收通知时转发各直收账号的 Gmail 变化通知，内容为 Gmail 地址和 `historyId`，不含邮件内容；推送地址包含 `GMAIL_DIRECT_PUSH_SECRET` |
| Cloudflare Email Sending | 兜底时发送邮件及 `original.eml` 原始附件到 `BACKUP_EMAIL_TO` |
| 所选 AI 服务及自定义代理 | 可读正文、收发件信息、主题和日期等摘要输入；可能包含验证码和其他敏感信息 |
| Telegram（`NOTIFICATION_PROVIDER=telegram` 时） | 摘要、验证码、告警；点击原文按钮后会显示可读正文及邮件头信息 |
| Discord（`NOTIFICATION_PROVIDER=discord` 时） | 私信摘要、验证码、告警；点击原文按钮后会显示可读正文及邮件头信息 |
| Cloudflare KV | 处理状态、邮件元信息、可读正文、摘要、所选通知渠道与 Gmail 消息映射 |

代理能够接触发往它的 API key 和邮件内容。通用模式的额外参数按使用者配置发送；数据保留规则由实际供应商、账号和路由设置决定。OpenRouter 专用模式的 ZDR 重试及提示见 [配置说明](ai-maintenance/configuration-and-secrets.md#openrouter-专用模式)。

## 保存期限与删除

- `processing:<id>`：每次写入后 24 小时过期，包含处理状态及邮件元信息；补偿仍在更新时会续期。
- `email:<uuid>`、`msgmap:<messageId>`、`msgmap:discord:<messageId>`：默认 7 天；更新时可能重新计算 TTL。
- `gmail:auth_alert` 不过期，Gmail 主备份再次成功时删除；补偿最终失败告警和兜底回环告警的去重记录保存 7 天；`gmail-direct:watch_alert` 及其他账号的同名键保存 24 小时；`cron:lock` 默认 240 秒。
- `gmail-direct:watch`、`gmail-direct:cursor` 及其他账号带编号的同名键：启用直收通知时按账号保存监听配置、标签 ID、Gmail 地址和同步位置，不过期；停用后可手动删除。
- Gmail、Telegram 和 Discord 的数据按各自服务及用户操作保留。删除通知消息不会自动删除其他供应商记录。
- “删邮件+消息”只在 Gmail 主备份成功或来自 Gmail 直收时出现，删除当前 Bot 消息并将 Gmail 中的邮件移入垃圾箱。消息删除后清理对应映射，Gmail 处理成功后清理正文缓存；Gmail 处理失败时保留正文缓存，并为失败提示消息另存一份映射供重试；消息删不掉时映射和正文缓存都保留。保留的记录按 7 天期限过期。不会清除处理状态、兜底邮件、日志或 AI 服务端记录。走 Cloudflare Email Sending 兜底时没有这个按钮。

## 日志与配置

应用默认日志保留处理 ID、事件名、阶段、状态码和计数，不输出邮件主题、收发件地址、正文或原始错误消息。OpenRouter/Gemini 的错误详情会脱敏、截断后用于 Telegram 和 KV；正则脱敏无法保证识别供应商返回的所有敏感片段，导出记录前仍需人工检查。

Wrangler 部署输出可能显示本机 vars、绑定 ID 和发件地址，Cloudflare 平台也有自己的日志。分享终端输出前检查；不要上传 `.wrangler`、私有配置或部署备份目录。

`.gitignore` 保护当前文件，不能抹除已经提交的历史。`pnpm check:public` 检查工作区，`--staged` 检查暂存区实际内容，`--ref <提交>` 检查该提交快照；提交前 hook 使用暂存区模式，CI 使用提交快照模式。这些检查覆盖常见凭据格式及私人文件名，仍需人工审查。

## 当前限制

- 面向个人使用：Gmail 主备份写入一个账号，直收通知可监听多个本人授权的 Gmail 账号，Telegram 与 Discord 只支持本人私聊/私信。
- 原始邮件先完整读入内存；`MAX_PARSE_BYTES` 只控制解析。极大邮件仍受 Worker 内存、执行时间和供应商附件限制约束。
- 交给 AI 的摘要输入（发件人、收件人、主题、时间和可读正文）最多保留前 40000 个字符，超出部分省略并附说明，超长邮件的摘要只反映前段内容；提示词中的收件人列表最多保留 1000 个字符；原件备份和原文查看不受影响。成功生成的长摘要在 Telegram（4096 字符）和 Discord（摘要正文 2000 字符、原文 Embed 4096 字符）发送和编辑时裁剪，预留截断说明及完整隐私提示；KV 中保存完整摘要。
- 单次摘要请求有超时，整个备份链和通知链仍受平台时间限制。Cron 恢复依赖已成功写入 KV 的状态与缓存。
- KV 最终一致，状态合并和 Cron 标记不提供严格互斥；并发时可能丢失更新或产生重复处理/通知。当前实现不提供严格的“恰好一次”保证。
- 邮件到达 Worker 前的拒收或路由问题，需要在 Cloudflare 控制台排查。
- Gmail 直收通知的限制见 [Gmail 直收通知](gmail-direct-setup.md#限制)。
- `/health` 只说明 HTTP 入口正在响应，不能验证 KV、发信绑定或外部账号。

维护要求与故障处理见 [维护指南](ai-maintenance/maintenance-guide.md) 和 [运维文档](ai-maintenance/operations.md)。
