# 运维

## 常用命令

```bash
pnpm typecheck
pnpm dev
pnpm verify:config
pnpm run deploy
```

本项目使用 `pnpm`。安装或更新依赖前先确认 `pnpm-lock.yaml`，不要混用 npm/yarn/bun lockfile。

依赖版本由 lockfile 固定，`pnpm-workspace.yaml` 仅允许 esbuild、workerd 安装脚本。新增依赖时检查来源和所需构建脚本。

`pnpm verify:config` 只检查、不写文件。`pnpm run deploy` 先做同样的通知渠道与摘要配置检查：校验 `NOTIFICATION_PROVIDER`（`telegram` 或 `discord`），OpenRouter 模式查询公开模型列表确认模型存在，配置了固定供应商时再确认这些供应商提供对应模型，通用模式检查模型、地址和额外 JSON 参数，Gemini 检查模型和地址。随后类型检查并部署，不修改 `wrangler.jsonc`。

## 自动部署

自动部署默认关闭。需要本机提交后自动部署时执行：

```bash
pnpm hooks:enable
```

该命令只修改当前仓库的本地 Git 设置。启用后 pre-commit 使用 `pnpm check:public --staged` 检查实际暂存内容，并对工作区执行类型检查，post-commit 部署；私人配置不加入提交。已有其他 Git hooks 时，需要合并设置。

`pnpm hooks:disable` 关闭提交后部署。临时跳过用 `SKIP_DEPLOY=1 git commit ...`，`--no-verify` 不跳过 post-commit。提交成功而部署失败时，修复后手动执行 `pnpm run deploy`。

发布前使用 `pnpm check:public --ref <提交>` 检查准备发布的快照，CI 也检查提交快照。工作区预检查使用不带参数的 `pnpm check:public`。

## 更新部署与回滚

1. 更新前记录当前 Worker 版本 ID，备份本机 `wrangler.jsonc`；本地运行所需的 `.dev.vars` 另行安全保存。
2. 更新代码并执行 `pnpm install --frozen-lockfile`。继续使用原部署时，保留 Cloudflare 账号、Worker 名称、KV ID、Secrets、发件绑定和 webhook 地址。
3. 执行 `pnpm typecheck` 和 `pnpm build`，确认通过后执行 `pnpm run deploy`；部署命令会先检查摘要配置。
4. 访问 `/health` 确认 HTTP 入口有响应，再通过实际收信确认 Gmail 原件与附件、所选渠道的摘要和按钮行为；启用 Gmail 直收时，另发一封直收测试邮件确认推送和通知。`/health` 不能验证 KV、发信绑定或外部账号，真实兜底效果也不能由本地模拟代替。

无 Message-ID 的邮件使用 `v2raw:` 处理编号，包含实际 SMTP 收发地址。此前版本的 `v1raw:` 状态不能用于新的编号；升级期间仍在重试的无 Message-ID 邮件可能再备份一次。已有 Message-ID 的邮件继续使用原来的 `v1:` 编号。

切换 `NOTIFICATION_PROVIDER` 后，首次通知和 Cron 只处理新渠道的 `*_done` 状态：切换前旧渠道还没发出的通知不再补发，也不会发出最终失败告警，需要时在 `processing:*` 状态中按旧渠道的 `*_done=false` 排查；切换后被重投的旧邮件会在新渠道再通知一次。旧渠道已发出的消息按钮不再执行操作：Telegram 按钮提示已切换为 Discord，Discord 交互入口返回 404。

需要回退时执行：

```bash
pnpm exec wrangler rollback <目标版本ID>
```

同时按目标版本恢复本机配置。Worker 回滚不会回滚 KV 数据；缓存和消息映射仍按各自期限保存。为同一个 Worker 保留一个明确的部署来源，避免不同目录的自动部署相互覆盖。

## 本地开发

启动 Worker：

```bash
pnpm dev
```

健康检查：

```bash
curl http://localhost:8787/health
```

修改代码后执行：

```bash
pnpm typecheck
git diff --check
```

文档改动至少跑：

```bash
git diff --check
```

## 实际运行观察规则

通过实际邮件和脱敏状态观察运行结果：

- 不记录 raw MIME、正文、HTML、附件内容、完整 provider response、截图里的 secret 或完整 KV 值。
- 只记录时间、事件名、provider 类别、安全 response id、状态字段名、布尔值、计数和脱敏原因码。
- 生产中的破坏性故障注入需要用户明确授权，并准备回滚方式。

## 告警语义

| 信号 | 含义 | 响应 |
|------|------|------|
| `Gmail 备份异常（已兜底）` | Gmail 主备份失败，但 Cloudflare Email Sending 已接受带原件附件的发送请求 | 检查 Gmail auth/API，同时确认兜底邮件实际投递结果 |
| `backup_state_save_failed` 日志 | 供应商已确认成功时，KV 保存失败不会触发另一家备份；通知阶段会再次保存成功结果。全部供应商失败时也可能出现此日志 | 对照同一处理 ID 的 `*_backup_done` / `*_backup_failed` 日志判断实际备份结果，检查 KV 是否持续异常 |
| `兜底邮件被转回本 Worker` | 本项目发出的兜底邮件又进入本 Worker，兜底备份没有存到独立邮箱；本次只写 Gmail，不再发送兜底邮件。告警写明 Gmail 是否写入，写入失败时已拒收这封副本 | 将 `BACKUP_EMAIL_TO` 改为不会转回本域名的外部邮箱，并验证为 Email Routing 目标地址；Gmail 写入失败时同时检查 Gmail 授权和 API |
| `邮件备份彻底失败，Cloudflare 将重试投递` | Gmail 和 Cloudflare Email Sending 全失败 | 最高优先级，检查两条备份链和 Email Routing retry |
| `Gmail 授权失效` | refresh token 或 Gmail API 授权异常 | 重新授权并更新 Cloudflare Secret，不记录 secret 值 |
| `summary_placeholder` | AI 摘要失败，但通知渠道发送了占位通知 | 先确认原件备份，再看通知文案中的 sanitized reason/detail、`processing:<id>.summary_error` 和 `summary_error_detail` |
| `summary_skipped_large_email` / `summary_parse_failed` | 大邮件跳过解析或解析失败，未调用 AI；“返回摘要”也沿用这条说明 | 到备份邮箱查看原件与附件 |
| `telegram_timeout` / `discord_timeout` | Telegram 或 Discord 请求及响应正文读取超时，已取消本次请求 | 查看对应渠道通知状态，等待 Cron 补偿；服务端已经接受但未返回结果时仍可能重复发送 |
| `discord_cannot_dm_user` | Discord 返回 HTTP 403（错误码 `50007`），Bot 无法向 `DISCORD_USER_ID` 发起私信 | 确认 Bot 已加入与本人共处的个人服务器、服务器隐私设置允许成员私信且未屏蔽该 Bot |
| `discord_config_invalid` / `discord_http_401` | Discord Bot 配置缺失、用户 ID 格式非法或 Bot token 无效 | 检查 `DISCORD_BOT_TOKEN` 和 `DISCORD_USER_ID`；不要在日志里回显 token |
| `telegram_compensation_state_failed` | 单封邮件的状态读取或补偿异常，本轮继续处理其他邮件 | 对照处理 ID 排查 KV 状态和后续补偿结果 |
| `openai_config_invalid` / `openrouter_config_invalid` / `gemini_config_invalid` | 当前摘要模式的配置缺失或无效，未发起摘要请求 | 检查对应的模型、密钥和基础地址；通用模式还需检查 `OPENAI_EXTRA_BODY` |
| `AI 摘要已切换备用模型` | OpenRouter 主模型出现可切换错误后，备用模型生成摘要成功，通知流程发送模型切换告警；告警中的“原因”是主模型的失败原因 | 按原因排查：`openrouter_output_truncated` 先在 OpenRouter 日志中查看该次调用的思考 token 是否占满输出上限；HTTP 状态或路由类原因检查主模型和 ZDR/非 ZDR 路由状态；配置了 `OPENROUTER_PROVIDERS` 时，`openrouter_zdr_route_unavailable` 在未开启 ZDR 时也会出现，表示列出的供应商都不提供主模型，运行 `pnpm verify:config` 确认后调整供应商列表或主模型 |
| `openrouter_http_403` | OpenRouter 拒绝摘要请求；如果 `summary_privacy_downgraded=true`，表示 ZDR 降级后仍失败 | 检查 API key 权限、模型访问权限、余额/额度、OpenRouter provider 路由；短暂抖动可通过 `返回摘要` 重新生成 |
| `openrouter_http_429` / `openrouter_http_5xx` | OpenRouter 按当前模型和 ZDR 配置执行重试后仍失败，请求次数见 [配置说明](configuration-and-secrets.md#openrouter-专用模式) | 看 OpenRouter 状态、模型供应商状态和是否持续限流；短暂抖动通常会在摘要重试或 `返回摘要` 时恢复 |
| `gemini_http_401` / `gemini_http_403` | Gemini 拒绝摘要请求 | 检查 `GEMINI_API_KEY`、模型名和 API 权限；不要在日志里回显 key |
| `gemini_http_429` / `gemini_http_5xx` | Gemini 在代码级最多 3 次尝试后仍失败 | 看 Gemini API 状态和是否持续限流；短暂抖动通常会在摘要重试或 `返回摘要` 时恢复 |
| `openai_timeout` / `openrouter_timeout` / `gemini_timeout` | 单次请求超过 12 秒，包括响应正文迟迟未完成 | 检查供应商及代理响应时间；客户端按现有重试规则处理，失败提示可通过「返回摘要」重新生成 |
| `openai_blocked` / `openrouter_blocked` / `gemini_blocked` | 供应商拒绝生成摘要；当前摘要调用立即结束，原件备份不受影响 | 通知消息显示拒绝生成提示，可通过「原文」查看邮件正文；OpenRouter 不因此切换备用模型或放宽 ZDR 限制 |
| `Gmail 直收监听续期失败（账号 N）` | Cron 为账号 N 调用 Gmail `users.watch` 前后失败，按账号每天最多告警一次；该账号现有监听到期前仍会推送，到期后只能由每天台北时间 12:00 的同步读取直收邮件，其他账号不受影响 | 按告警原因检查告警中列出的该账号 refresh token 授权、标签变量是否设置并与 Gmail 标签名称一致（`gmail_direct_label_not_found`、缺少变量时的配置错误）、Pub/Sub 主题是否存在并授权 `gmail-api-push@system.gserviceaccount.com` 发布 |
| `Gmail 直收同步位置已过期（账号 N）` | 账号 N 的 `history.list` 返回 404，同步位置已从当前位置重置 | 在该 Gmail 中查看此前未通知的直收邮件；同步位置每天随 Cron 更新，出现时检查每日同步是否连续多日失败 |
| `gmail_direct_sync_failed` / `gmail_direct_message_failed` 日志 | 直收同步或单封邮件处理失败，同步位置未前进；日志中的 `account` 为账号编号 | 下一次推送或下一个台北时间 12:00 的 Cron 同步会重新拉取；持续出现时检查该账号的 Gmail 授权、KV 和日志中的原因码 |
| `Gmail 邮件移入垃圾箱失败` | 「删邮件+消息」已删除当前渠道通知消息，但后台将 Gmail 邮件移入垃圾箱失败；同时记录 `gmail_trash_failed` 日志 | 点提示中的「🗑 重试删除」，或到 Gmail 手动删除；持续出现时按原因检查对应账号的 Gmail 授权和 API 状态 |
| `gmail_trash_alert_failed` / `gmail_trash_alert_mapping_failed` 日志 | 上述提示发送失败，或提示已发出但映射写入失败，点重试会显示操作不可用或已过期 | 按 `gmail_trash_failed` 日志中的账号编号和 Gmail 消息 ID 到 Gmail 手动删除 |
| `telegram_callback_answer_failed` 日志 | 回调应答失败，这次点击没有执行，消息和映射保留。`telegram_http_400` 通常表示点击已过期，例如 Telegram 断连恢复后才送达的积压点击 | 重新点按钮；持续出现时检查 `getWebhookInfo` 的 `last_synchronization_error_date`、Telegram 状态和 Bot token |
| `telegram_delete_notice_failed` / `discord_delete_notice_failed` 日志 | 消息删不掉时，告知 Gmail 处理结果的提示发送失败 | 对照同一时间的 `gmail_trash_failed` 日志，或到 Gmail 确认邮件状态 |
| `discord_interaction_edit_failed` 日志 | Discord「返回摘要」后台编辑交互原始消息失败 | 重新点击「返回摘要」，并检查 Discord 状态或摘要供应商耗时是否超过交互有效窗口 |
| `gmail_direct_push_unmatched` 日志 | 推送体无法解析，或其中的邮箱地址与所有账号监听记录的地址都不一致，推送入口返回 404 | 刚部署或刚添加账号时，等待下一轮 Cron 建立监听后由 Pub/Sub 重投；持续出现时检查该邮箱是否已停用直收、对应 refresh token 是否仍在、续期是否失败 |

## Cron 和补偿

Cron 默认每 5 分钟触发。`runScheduledMaintenance()` 会：

- 用 `cron:lock` 降低重复执行概率；KV 标记不提供严格互斥。
- 每个获得锁的 tick 都按当前 `NOTIFICATION_PROVIDER` 跑摘要与告警补偿。
- 启用 Gmail 直收时按账号编号逐个检查监听状态；剩余有效期不足 6 天、尚未建立、缺少邮箱地址或主题、标签配置变化时调用 `users.watch` 续期，正常情况每个账号每天一次。续期失败时每 5 分钟重试，告警按账号每天最多一次。
- 启用 Gmail 直收时，计划时间为 UTC 04:00（台北时间 12:00）的那一轮逐个账号同步一次直收邮件，更新同步位置并重试此前失败的邮件，与续期结果无关；这一轮因锁被占用而跳过时当天不再补跑。
- 每轮结束释放锁；补偿异常时记录日志并释放锁。

`NOTIFICATION_RETRY_LIMIT` 设置 Cron 判断是否继续补偿的尝试次数上限，默认 3。各类任务的计数范围不同：

| 任务 | 计数范围 | 达到上限且仍未完成时 |
|---|---|---|
| 邮件摘要通知 | 入站通知与后续 Cron 处理按当前渠道计入 `telegram_attempts` 或 `discord_attempts`，每次处理记录一次，包括成功或映射修复；默认首次失败记为 1，后续最多再补偿 2 次 | 后续 Cron 尝试发送最终失败告警 |
| Gmail 兜底、全部备份失败告警 | 入站告警和 Cron 补偿共用各自的 `*_alert_attempts` | 尝试发送最终失败告警 |
| Gmail 授权失效告警 | `gmail:auth_alert.attempts` 记录 Cron 尝试次数 | 停止 Cron 补偿 |

邮件摘要通知只处理 `backup_done=true` 且当前渠道 `telegram_done=false`（或 `discord_done=false`）的状态。占位通知成功送达后也会标记完成；用户可通过“返回摘要”再次生成。备份告警按各自的完成状态补偿。

消息已发送但映射或完成状态写入失败时，保留消息编号（Discord 同时保留私信频道编号）供后续修复，修复不重发消息。单封邮件异常不阻断其他邮件的扫描。全部备份失败告警还要求备份当前未完成；后续重试备份成功时停止补发该告警，包括对应的最终失败告警。

最终失败告警发送成功后写入有效期 7 天的去重记录；发送或记录失败时，后续 Cron 可能再次尝试。入站处理中的备份告警尝试上限固定为 3，`NOTIFICATION_RETRY_LIMIT` 控制 Cron 阶段。

## 生产问题排查顺序

1. 先确认原件是否到达 Gmail 或 fallback provider。
2. 再看 `processing:<id>` 的 `backup_done`、`backup_provider`、`backup_error_chain`。
3. 按当前 `NOTIFICATION_PROVIDER` 看 `telegram_done` 或 `discord_done` 是否为 `true`；如果为 `false`，检查对应的 `*_stage`、`*_attempts`、`*_next_retry_at` 和 `*_error`。
4. 看是否有 `fallback_alert_done=false`、`critical_backup_alert_done=false` 或 `gmail:auth_alert.done=false` 等待 Cron。
5. 如果 Worker 没有收到邮件，在 Cloudflare 控制台检查 Email Routing 活动记录与路由规则。
6. Gmail 直收邮件没有通知时，先确认邮件带有过滤器标签，再看该账号监听记录的到期时间和邮箱地址（账号 1 为 `gmail-direct:watch`，其他为 `gmail-direct:<编号>:watch`）、带 `account` 字段的 `gmail_direct_*` 日志和 Pub/Sub 订阅的推送状态；该邮件的状态位于 `processing:gmail:<Gmail 消息 ID>`（账号 1）或 `processing:gmail:<编号>:<Gmail 消息 ID>`。

## 相关文档

验证方法和可靠性边界见 [设计说明](design-decisions.md)，数据去向见 [隐私说明](../privacy.md)。实际 Worker/KV/代理配置保存在被忽略的本机文件，Secrets 在 Cloudflare。应用日志只记录安全错误类型、原因码和状态，不输出完整错误消息或邮件地址/主题。
