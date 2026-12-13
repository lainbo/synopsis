# 运维

## 常用命令

```bash
pnpm typecheck
pnpm dev
pnpm verify:config
pnpm run deploy
```

本项目使用 `pnpm`。安装或更新依赖前先确认 `pnpm-lock.yaml`，不要混用 npm/yarn/bun lockfile。

依赖版本由 lockfile 固定，`pnpm-workspace.yaml` 仅允许 workerd 安装脚本。新增依赖时检查来源和所需构建脚本。

`pnpm verify:config` 只检查、不写文件。`pnpm run deploy` 先做同样的检查：确认 `MAIL_QUEUE` 绑定和同名队列的 `triggers.queue` 都已配置，校验 `NOTIFICATION_PROVIDER`（`telegram` 或 `discord`），OpenRouter 模式查询公开模型列表确认模型存在，配置了固定供应商时再确认这些供应商提供对应模型，通用模式检查模型、地址和额外 JSON 参数，Gemini 检查模型和地址。随后类型检查、构建并部署，不修改 `cloudflare.config.ts`。`cf deploy` 会保留线上已有的 Secrets，也不改动 Email Routing 规则。

## 自动部署

自动部署默认关闭。需要本机提交后自动部署时执行：

```bash
pnpm hooks:enable
```

该命令只修改当前仓库的本地 Git 设置。启用后 pre-commit 检查暂存内容中的凭据和私人配置、仓库约定和类型，post-commit 部署；私人配置不加入提交。已有其他 Git hooks 时，需要合并设置。

`pnpm hooks:disable` 关闭提交后部署。临时跳过用 `SKIP_DEPLOY=1 git commit ...`，`--no-verify` 不跳过 post-commit。提交成功而部署失败时，修复后手动执行 `pnpm run deploy`。

发布前使用 `pnpm check:public --ref <提交>` 检查准备发布的快照，CI 也检查提交快照。工作区预检查使用不带参数的 `pnpm check:public`。

## 更新部署与回滚

1. 更新前记录当前 Worker 版本 ID，备份本机 `cloudflare.config.ts`；本地运行所需的 `.dev.vars` 另行安全保存。
2. 更新代码并执行 `pnpm install --frozen-lockfile`。继续使用原部署时，保留 Cloudflare 账号、Worker 名称、KV ID、队列、Secrets、发件绑定和 webhook 地址。
3. 执行 `pnpm typecheck` 和 `pnpm test:e2e`（含打包），确认通过后执行 `pnpm run deploy`；部署命令会先检查配置。
4. 访问 `/health` 确认 HTTP 入口有响应，再通过实际收信确认 Gmail 原件与附件、所选渠道的摘要和按钮行为；启用 Gmail 直收时，另发一封直收测试邮件确认推送和通知。`/health` 不能验证 KV、队列、发信绑定或外部账号，真实兜底效果也不能由本地模拟代替。

### 从 Wrangler 迁移到 cf

本机已有 `wrangler.jsonc` 时按以下步骤转换，线上的 Worker、KV、队列和 Secrets 继续使用：

1. 在没有未提交改动的工作区生成 `cloudflare.config.ts`：

```bash
pnpm exec cf migrate
```

2. 删除文件中的 `throw` 语句和 `TODO(@cloudflare)` 注释。`preview_id` 的提示无需处理，本地开发使用模拟的 KV。迁移命令可能改动 `pnpm-workspace.yaml`，用 `git restore pnpm-workspace.yaml` 恢复。
3. 执行 `pnpm exec cf auth login`，授权 Workers、KV 和 Queues 的编辑权限。cf 不使用 Wrangler 的登录信息。
4. 执行 `pnpm exec cf deploy --dry-run` 核对绑定，再执行 `pnpm run deploy`。
5. 确认线上正常后删除 `wrangler.jsonc`。

### 升级到使用队列的版本

1. 创建队列：

```bash
pnpm exec cf queues create --queue-name synopsis-mail
```

2. 在本机 `cloudflare.config.ts` 中按 `cloudflare.config.example.ts` 加入 `MAIL_QUEUE` 和 `triggers.queue`，将 `triggers.scheduled` 的定时任务改为 `0 4 * * *`，删除 `CRON_LOCK_TTL_SECONDS` 和 `NOTIFICATION_RETRY_LIMIT`。
3. 按上述步骤部署。

升级后，旧版本发出的消息按钮会提示“操作不可用或已过期”；旧版本尚未补发的通知不再补发，原件仍在备份邮箱中；升级期间仍在被发件方重投的邮件可能再备份一次。KV 中的 `processing:*`、`email:*` 和 `msgmap:*` 不再使用，最多 7 天后过期；没有过期时间的 `gmail:auth_alert` 可以手动删除。

### 切换通知渠道

修改 `NOTIFICATION_PROVIDER` 并部署后，新通知和仍在队列中等待重试的通知都发往新渠道。旧渠道的密钥仍在时，旧消息上的按钮照常可用。

### 回退

```bash
pnpm exec cf workers versions list
pnpm exec cf workers deployments create --strategy percentage --versions '[{"version_id":"<目标版本ID>","percentage":100}]'
```

同时按目标版本恢复本机配置。Worker 回滚不会回滚 KV 数据和队列中的任务。回退到不使用队列的版本时，先用 `pnpm exec cf queues list` 和 `pnpm exec cf queues consumers list --queue-id <队列ID>` 查到消费者 ID，执行 `pnpm exec cf queues consumers delete <消费者ID> --queue-id <队列ID>` 移除消费者，再用该版本的代码和当时的 `wrangler.jsonc` 重新部署，恢复当时的定时任务。为同一个 Worker 保留一个明确的部署来源，避免不同目录的自动部署相互覆盖。

## 本地开发

启动 Worker：

```bash
pnpm dev
```

健康检查：

```bash
curl http://localhost:5173/health
```

## 实际运行观察规则

通过实际邮件和脱敏状态观察运行结果：

- 不记录 raw MIME、正文、HTML、附件内容、完整 provider response、截图里的 secret 或完整 KV 值。
- 只记录时间、事件名、provider 类别、安全 response id、状态字段名、布尔值、计数和脱敏原因码。
- 生产中的破坏性故障注入需要用户明确授权，并准备回滚方式。

## 告警语义

| 信号 | 含义 | 响应 |
|------|------|------|
| 摘要消息附“写入 Gmail 失败（原因），原件已发到备用邮箱” | Gmail 主备份失败，Cloudflare Email Sending 已接受带原件附件的发送请求；消息不带按钮 | 按原因检查 Gmail 授权和 API，同时确认兜底邮件实际投递结果；提示“Gmail 授权已失效”时，重新授权并更新 Cloudflare Secret |
| `mail_receipt_load_failed` / `mail_receipt_save_failed` 日志 | KV 去重记录读写失败，备份和通知照常进行；发件方重投同一封邮件时可能再备份一次 | 检查 KV 是否持续异常 |
| `mail_enqueue_failed` 日志 | 原件已备份，摘要任务没能进入队列；本次报错让发件方重投，重投只补上摘要任务 | 检查 `MAIL_QUEUE` 绑定和队列是否存在 |
| `job_failed` 日志 | 队列任务失败，已安排延迟重试；`type` 为任务类型，`attempts` 为已执行次数 | 按原因检查 Gmail 或通知渠道，恢复后自动完成 |
| `notification_failed` 日志 | 摘要或告警已生成，首次发送失败，成品已放回队列延迟重试 | 检查通知渠道，恢复后自动送达 |
| `兜底邮件被转回本 Worker` | 本项目发出的兜底邮件又进入本 Worker，兜底备份没有存到独立邮箱；本次只写 Gmail，不再发送兜底邮件。告警写明 Gmail 是否写入，写入失败时已拒收这封副本 | 将 `BACKUP_EMAIL_TO` 改为不会转回本域名的外部邮箱，并验证为 Email Routing 目标地址；Gmail 写入失败时同时检查 Gmail 授权和 API |
| `邮件备份彻底失败，Cloudflare 将重试投递` | Gmail 和 Cloudflare Email Sending 全失败，同一封邮件多次重投只告警一次 | 最高优先级，检查两条备份链 |
| 消息显示“AI 摘要失败”或“AI 摘要配置异常” | 没有生成摘要，原件已经备份 | 按消息中的原因处理，恢复后点「原文」再点「返回摘要」重新生成 |
| 消息显示“邮件较大，已跳过 AI 摘要”或“邮件正文解析失败” | 没有请求 AI；“返回摘要”也沿用这条说明 | 到 Gmail 查看原件与附件 |
| `telegram_timeout` / `discord_timeout` | Telegram 或 Discord 请求超时，已取消本次请求 | 由队列自动重试；Telegram 已经接受但未返回结果时可能重复一条，Discord 会合并几分钟内的重复发送 |
| `discord_cannot_dm_user` | Discord 返回 HTTP 403（错误码 `50007`），Bot 无法向 `DISCORD_USER_ID` 发起私信 | 确认 Bot 已加入与本人共处的个人服务器、服务器隐私设置允许成员私信且未屏蔽该 Bot |
| `notification_provider_invalid` | `NOTIFICATION_PROVIDER` 的值无效，通知留在队列中 | 改为 `telegram` 或 `discord` 并重新部署，通知自动补上 |
| `discord_config_invalid` / `discord_http_401` | Discord Bot 配置缺失、用户 ID 格式非法或 Bot token 无效 | 检查 `DISCORD_BOT_TOKEN` 和 `DISCORD_USER_ID`；不要在日志里回显 token |
| `openai_config_invalid` / `openrouter_config_invalid` / `gemini_config_invalid` | 当前摘要模式的配置缺失或无效，未发起摘要请求 | 检查对应的模型、密钥和基础地址；通用模式还需检查 `OPENAI_EXTRA_BODY` |
| `AI 摘要已切换备用模型` | OpenRouter 主模型出现可切换错误后，备用模型生成摘要成功；告警中的“原因”是主模型的失败原因 | 按原因排查：`openrouter_output_truncated` 先在 OpenRouter 日志中查看该次调用的思考 token 是否占满输出上限；HTTP 状态或路由类原因检查主模型和 ZDR/非 ZDR 路由状态；配置了 `OPENROUTER_PROVIDERS` 时，`openrouter_zdr_route_unavailable` 在未开启 ZDR 时也会出现，表示列出的供应商都不提供主模型，运行 `pnpm verify:config` 确认后调整供应商列表或主模型 |
| `openrouter_http_403` | OpenRouter 拒绝摘要请求；消息写有“ZDR 降级后仍失败”时，表示放宽 ZDR 限制后仍被拒绝 | 检查 API key 权限、模型访问权限、余额/额度、OpenRouter provider 路由；短暂抖动可通过 `返回摘要` 重新生成 |
| `openrouter_http_429` / `openrouter_http_5xx` | OpenRouter 按当前模型和 ZDR 配置执行重试后仍失败，请求次数见 [配置说明](configuration-and-secrets.md#openrouter-专用模式) | 看 OpenRouter 状态、模型供应商状态和是否持续限流；短暂抖动通常会在摘要重试或 `返回摘要` 时恢复 |
| `gemini_http_401` / `gemini_http_403` | Gemini 拒绝摘要请求 | 检查 `GEMINI_API_KEY`、模型名和 API 权限；不要在日志里回显 key |
| `gemini_http_429` / `gemini_http_5xx` | Gemini 在代码级最多 3 次尝试后仍失败 | 看 Gemini API 状态和是否持续限流；短暂抖动通常会在摘要重试或 `返回摘要` 时恢复 |
| `openai_timeout` / `openrouter_timeout` / `gemini_timeout` | 单次请求超过 12 秒，包括响应正文迟迟未完成 | 检查供应商及代理响应时间；客户端按现有重试规则处理，失败提示可通过「返回摘要」重新生成 |
| `openai_blocked` / `openrouter_blocked` / `gemini_blocked` | 供应商拒绝生成摘要；当前摘要调用立即结束，原件备份不受影响 | 通知消息显示拒绝生成提示，可通过「原文」查看邮件正文；OpenRouter 不因此切换备用模型或放宽 ZDR 限制 |
| `Gmail 直收监听续期失败（账号 N）` | 每天的定时任务为账号 N 建立监听时失败，次日再试；该账号现有监听到期前仍会推送，到期后只能由每天台北时间 12:00 的同步读取直收邮件，其他账号不受影响 | 按告警原因检查告警中列出的该账号 refresh token 授权、标签变量是否设置并与 Gmail 标签名称一致（`gmail_direct_label_not_found`、缺少变量时的配置错误）、Pub/Sub 主题是否存在并授权 `gmail-api-push@system.gserviceaccount.com` 发布；改好后可以 [手动建立监听](../gmail-direct-setup.md#建立监听) |
| `Gmail 直收同步位置已过期（账号 N）` | 账号 N 的 `history.list` 返回 404，同步位置已从当前位置重置 | 在该 Gmail 中查看此前未通知的直收邮件；同步位置每天更新，出现时检查每日同步是否连续多日失败 |
| `gmail_direct_push_unmatched` 日志 | 推送体无法解析，或其中的邮箱地址与所有账号监听记录的地址都不一致，推送入口返回 404 | 刚部署或刚添加账号时，[手动建立监听](../gmail-direct-setup.md#建立监听)；持续出现时检查该邮箱是否已停用直收、对应 refresh token 是否仍在、续期是否失败 |
| 点按钮后提示“操作失败（原因）” | 原文读取、移入垃圾箱失败，或「返回摘要」换按钮、加入队列失败，消息保留，按钮恢复原样 | 再点一次；持续出现时按原因检查对应账号的 Gmail 授权和 API 状态，或检查 Telegram 状态、在 Cloudflare 控制台查看队列状态 |
| 点按钮后提示“操作不可用或已过期” | 按钮来自不再支持的旧版本消息，或点击者不是本人 | 到 Gmail 中处理该邮件 |
| `telegram_callback_answer_failed` 日志 | 回调应答失败，这次点击没有执行，消息保持原样。`telegram_http_400` 通常表示点击已过期，例如 Telegram 断连恢复后才送达的积压点击 | 重新点按钮；持续出现时检查 `getWebhookInfo` 的 `last_synchronization_error_date`、Telegram 状态和 Bot token |
| `telegram_keyboard_restore_failed` 日志 | 点「返回摘要」或「删邮件+消息」失败后，按钮也没能恢复，可能停在「⏳ 摘要生成中…」或「🗑️删除中…」 | 停在生成中时，这条消息不能再重新生成摘要；停在删除中时，点旁边的「原文」或「返回摘要」可以换回删除按钮。也可以直接到 Gmail 中处理邮件；同时检查 Telegram 和队列状态 |
| `telegram_deleting_keyboard_failed` 日志 | 点「删邮件+消息」后没能换成「🗑️删除中…」，删除照常进行 | 无需处理；持续出现时检查 Telegram 状态 |
| `telegram_delete_failed` / `discord_delete_failed` 日志 | 邮件已移入垃圾箱，消息没能删除。Telegram 改写消息说明结果，Discord 补发只有本人可见的提示 | 手动删除消息 |
| `discord_late_reply_failed` 日志 | 按钮操作超过 2 秒，先行应答后没能把结果写回消息 | 再点一次按钮，并检查 Discord 状态 |

## 队列和定时任务

收信入口把原件写入 Gmail 或兜底后，只向队列加入一个任务就结束。队列中有四种任务：

| 任务 | 内容 |
|---|---|
| `mail` | 读取 Gmail 中的邮件，生成摘要并通知；点「返回摘要」时用它重新生成并改写原消息 |
| `fallback_mail` | 走兜底的邮件，摘要所需的文字随任务携带 |
| `notify` | 发送已经生成好的通知，首次发送失败的摘要和所有告警都走这里 |
| `gmail_sync` | 列出某个直收账号的新增邮件，每封加入一个 `mail` 任务 |

任务失败后等待 30 秒重试，此后每次加倍，最长间隔 1 小时。任务在完成、重试 100 次或超过队列保留时间后删除；Workers 免费计划的保留时间固定为 24 小时，付费计划默认 4 天，可以延长到 14 天。积压和重试情况在 Cloudflare 控制台的 Queues 页面查看。

定时任务每天台北时间 12:00（UTC 04:00）运行一次，只用于 Gmail 直收：逐个账号续期监听，再各加入一个 `gmail_sync` 任务。未启用直收时不做任何事。

## 生产问题排查顺序

1. 先确认原件是否到达 Gmail 或备用邮箱。
2. 在日志中按处理 ID 查看 `gmail_backup_done`、`gmail_backup_failed`、`fallback_backup_done` 和 `fallback_backup_failed`，判断备份结果。
3. 原件已备份但没有通知时，查看 `mail_enqueue_failed`、`job_failed` 和 `notification_failed` 日志，再到 Cloudflare 控制台查看队列积压。`mail_skipped` 表示邮件在垃圾邮件或垃圾箱中，或是本项目的兜底邮件，不需要通知。
4. 如果 Worker 没有收到邮件，在 Cloudflare 控制台检查 Email Routing 活动记录与路由规则。
5. Gmail 直收邮件没有通知时，先确认邮件带有过滤器标签，再看该账号监听记录中的邮箱地址（账号 1 为 `gmail-direct:watch`，其他为 `gmail-direct:<编号>:watch`）、带 `account` 字段的 `gmail_direct_*` 日志和 Pub/Sub 订阅的推送状态。

## 相关文档

验证方法和可靠性边界见 [设计说明](design-decisions.md)，数据去向见 [隐私说明](../privacy.md)。实际 Worker/KV/代理配置保存在被忽略的本机文件，Secrets 在 Cloudflare。应用日志只记录安全错误类型、原因码和状态，不输出完整错误消息或邮件地址/主题。
