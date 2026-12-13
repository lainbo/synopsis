# Telegram 私聊设置

项目只允许本人和 Bot 的私聊。回调同时检查 webhook secret、`chat.type=private`、目标 chat ID 和点击者 ID。群聊、频道和其他用户不能查看邮件或执行删除。

通知渠道采用二选一模式：`NOTIFICATION_PROVIDER` 默认为 `telegram`；如改为 `discord`，摘要与告警将切换至 [Discord 私信](discord-setup.md)，保留 Telegram Secrets 时旧消息上的按钮照常可用。

## Bot 与本人 ID

1. 在 Telegram 的官方 BotFather 创建 Bot，安全保存 token。
2. 使用自己的账号打开 Bot 私聊，发送 `/start`。Bot 无法主动向从未联系过它的用户发起私聊。
3. 首次设置且尚未注册 webhook 时，可通过 Bot API `getUpdates` 读取这条 `/start` 的 `message.chat.id`。只保留这一正整数，作为 `TG_CHAT_ID`；本人私聊下它应与 `message.from.id` 相同。已经有 webhook 时保留已有 ID，不要为查 ID 删除运行中的 webhook。
4. 随机生成 `TG_WEBHOOK_SECRET`，使用字母、数字、`_`、`-`，并写入同名 Cloudflare Secret。
5. 使用 `pnpm exec cf workers secrets update 变量名 --type secret_text` 保存 `TG_BOT_TOKEN` 和 `TG_CHAT_ID`。本地运行时另行填写 `.dev.vars`。

以下命令仅用于自己的首次设置。先将 Bot token 填入私有 `.dev.vars`，命令不会输出 token 或完整更新：

```bash
node --env-file=.dev.vars --input-type=module <<'JS'
try {
  const token = process.env.TG_BOT_TOKEN;
  if (!token) throw new Error();
  const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
  const data = await r.json();
  if (!data.ok) throw new Error();
  const ids = [...new Set(data.result.filter(x => x.message?.chat?.type === 'private')
    .map(x => x.message.chat.id))];
  console.log('请识别你刚发送 /start 的私聊 ID：', ids);
} catch { console.error('读取失败，请检查 Bot token 以及是否已有 webhook。'); process.exitCode = 1; }
JS
```

## 注册 webhook

部署 Worker 后，将下面占位域名替换成实际 HTTPS 地址。`.dev.vars` 中的 `TG_WEBHOOK_SECRET` 必须与生产 Secret 一致。此命令会把当前 Bot 的 webhook 改到该地址，不会删除待处理更新。

```bash
node --env-file=.dev.vars --input-type=module <<'JS'
try {
  const token = process.env.TG_BOT_TOKEN;
  const secret = process.env.TG_WEBHOOK_SECRET;
  if (!token || !secret) throw new Error();
  const r = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://YOUR_WORKER_HOST/telegram/webhook',
      secret_token: secret,
      allowed_updates: ['callback_query']
    })
  });
  const data = await r.json();
  if (!data.ok) throw new Error();
  console.log('webhook 设置成功');
} catch { console.error('设置失败，请检查私有配置及 Worker 地址。'); process.exitCode = 1; }
JS
```

Telegram 会携带 `X-Telegram-Bot-Api-Secret-Token` 请求头。缺少或不匹配返回 401。详见 [Bot API setWebhook](https://core.telegram.org/bots/api#setwebhook)。

## 按钮行为

长摘要在发送或编辑时会裁剪，保留截断说明及完整隐私路由提示。原文查看也会截断长正文，完整邮件请在备份邮箱中查看。

- 原文：从 Gmail 读取这封邮件，当前消息换成可读正文；长邮件会截断，完整原件看 Gmail。
- 返回摘要：出现在原文视图上，重新读取邮件并用当前 AI 配置再生成一次摘要，可以用来刷新不满意的摘要；可能产生额外 API 费用。点击后提示「正在重新生成摘要…」，按钮变为不可点击的「⏳ 摘要生成中…」，完成后当前消息换成新摘要；生成失败时消息显示原因，点「原文」后可以再试。
- 删邮件+消息（蓝色按钮）：先将 Gmail 中的这封邮件移入垃圾箱，成功后删除当前消息。点击后按钮变为红色、不可点击的「🗑️删除中…」。Gmail 操作失败时消息保留、按钮恢复，Bot 另发一条消息说明原因，可以直接再点一次。消息超过 Telegram 的 48 小时删除期限时，改写为「邮件已移入 Gmail 垃圾箱」，需要手动删除。
- 点击过期：Telegram 没能及时把点击送达时（例如服务端短暂断连），这次点击不再执行，消息保持原样，重新点一次即可。

按钮本身带有 Gmail 中的邮件编号，不会过期，原件还在 Gmail 中就能使用。走 Cloudflare Email Sending 兜底的邮件不在 Gmail 中，消息不带按钮。

Bot 私聊属于 Telegram 云端聊天；正文预览和验证码会进入 Telegram。详见 [隐私说明](privacy.md)。
