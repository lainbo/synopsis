# Synopsis

Cloudflare Workers 上的个人域名邮件中枢：原件先写入 Gmail，失败时用 Cloudflare Email Sending 兜底；摘要和告警经队列按 `NOTIFICATION_PROVIDER` 发到本人的 Telegram 或 Discord。

## 改动要求

- 原件备份优先：AI 摘要、通知、去重记录和告警失败，不能阻断、撤销或重复已经完成的备份。
- 提交前运行 `pnpm check:repo`、`pnpm typecheck` 和 `pnpm test:e2e`。改动备份、重试、去重或访问控制时，在 `scripts/e2e.mjs` 加一个能复现该行为的场景。
- KV 最终一致、队列至少投递一次，两者都不能用来保证唯一性或互斥。
- 新增配置项时同步 `src/types.ts`、`cloudflare.config.example.ts` 或 `.dev.vars.example`，以及面向部署者的配置文档。

## 不要做

- 不要部署或改动 Cloudflare 上的资源（`pnpm run deploy`、`cf deploy`、`cf workers secrets`、`cf workers deployments create`）。本机可能开启了提交后自动部署（`git config synopsis.autoDeploy`），提交前先确认。
- 真实配置只在被 Git 忽略的 `cloudflare.config.ts`、`.dev.vars` 和 Cloudflare Secrets 中。代码、文档、日志和回复里不写凭据、邮件正文、原始 MIME 或完整的供应商响应。

## 参考文档

可靠性约束和设计原因见 `docs/ai-maintenance/maintenance-guide.md` 和 `docs/ai-maintenance/design-decisions.md`。
