# Discord 私信设置

项目只允许本人和 Bot 的私信（Direct Message）。交互请求同时检查 Ed25519 公钥签名、私信上下文（非服务器频道）、本人用户 ID、私信频道 ID 和消息映射。服务器频道和其他用户不能查看邮件或执行删除。

通知渠道采用二选一模式：在 `wrangler.jsonc` 的 `vars` 中设置 `"NOTIFICATION_PROVIDER": "discord"` 后，所有摘要通知、告警和定时补偿均走 Discord 私信，无需填写 [Telegram](telegram-setup.md) 配置（已保存的 Telegram Secrets 可保留，方便日后改回 `"telegram"` 切换）。

## 应用、Bot 与共同服务器

Discord 不允许 Bot 向没有任何共同服务器的用户主动发起私信（会返回错误码 `50007`）。因此需要一个只有你本人和 Bot 所在的个人服务器作为共同服务器，实际通知与按钮操作全部走 Bot 私信，不在服务器频道内发送消息。

1. 打开 [Discord 开发者门户](https://discord.com/developers/applications)，点击 **New Application** 创建应用。
2. 在 **General Information（基本信息）** 页面复制 **Application ID** 与 64 位十六进制 **Public Key（公钥）**，公钥保存为 `DISCORD_PUBLIC_KEY`。
3. 打开左侧 **Bot（机器人）** 页面，点击 **Reset Token** 生成并安全保存 `DISCORD_BOT_TOKEN`。
4. 将 Bot 加入你本人的个人服务器（如尚未创建，先在 Discord 客户端新建一个仅自己的服务器），在浏览器访问下方地址（将 `YOUR_APPLICATION_ID` 替换为第 2 步的 Application ID）并选择该服务器授权：
   `https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot&permissions=0`
   确认该服务器的隐私设置中保持开启「允许来自服务器成员的私信」。
5. 授权加入后，可在 **Installation（安装）** 页面将安装链接改为 **None**，并在 **Bot（机器人）** 页面关闭 **Public Bot（公共机器人）**，避免其他人安装你的私人 Bot。
6. 获取本人的正整数 Discord 用户 ID 作为 `DISCORD_USER_ID`：可在 Discord 设置开启「开发者模式」后右键自己头像复制用户 ID，或通过下方命令直接从应用所有者信息读取。
7. 使用 `pnpm exec wrangler secret put` 保存 `DISCORD_BOT_TOKEN`、`DISCORD_USER_ID` 和 `DISCORD_PUBLIC_KEY`。本地运行时另行填写 `.dev.vars`。

以下命令仅用于首次设置读取应用所有者的用户 ID。先将 `DISCORD_BOT_TOKEN` 填入私有 `.dev.vars`，命令不会输出 token：

```bash
node --env-file=.dev.vars --input-type=module <<'JS'
try {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error();
  const r = await fetch('https://discord.com/api/v10/applications/@me', {
    headers: { authorization: `Bot ${token}` }
  });
  if (!r.ok) throw new Error();
  const data = await r.json();
  console.log('应用所有者 DISCORD_USER_ID：', data.owner?.id);
} catch { console.error('读取失败，请检查 DISCORD_BOT_TOKEN。'); process.exitCode = 1; }
JS
```

## 配置交互端点 URL

在 `wrangler.jsonc` 的 `vars` 中设置 `"NOTIFICATION_PROVIDER": "discord"`、写入 `DISCORD_PUBLIC_KEY` 并部署 Worker 后，可通过下方命令直接注册交互端点地址（也可在 Discord 开发者门户 **General Information** 页面的 **Interactions Endpoint URL** 手动填写并保存）。Discord 会向该地址发送带 `X-Signature-Ed25519` 和 `X-Signature-Timestamp` 请求头的 `PING` 请求以及无效签名测试请求；Worker 通过 Web Crypto Ed25519 验签通过后即可保存成功：

```bash
node --env-file=.dev.vars --input-type=module <<'JS'
try {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error();
  const r = await fetch('https://discord.com/api/v10/applications/@me', {
    method: 'PATCH',
    headers: {
      authorization: `Bot ${token}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      interactions_endpoint_url: 'https://YOUR_WORKER_HOST/discord/interactions'
    })
  });
  if (!r.ok) throw new Error();
  console.log('Discord 交互端点设置成功');
} catch { console.error('设置失败，请检查 DISCORD_BOT_TOKEN、DISCORD_PUBLIC_KEY 及 Worker 地址。'); process.exitCode = 1; }
JS
```

`NOTIFICATION_PROVIDER` 未设为 `discord` 或未配置 `DISCORD_PUBLIC_KEY` 时，`/discord/interactions` 返回 404；签名缺失或校验失败返回 401。

## 修改 Bot 头像或名称后

Worker 只通过 HTTP 调用 Discord，不连接 Gateway，所以 Bot 在 Discord 中一直显示离线，私信和按钮不受影响。也因为 Bot 从不上线，在开发者门户修改头像或名称后，Discord 客户端刚启动时可能仍显示旧资料（例如默认头像），点开 Bot 资料才临时刷新，重启客户端后又恢复旧资料。

修改后让 Bot 登录 Gateway 上线 30 秒即可刷新。下方命令需要 Node.js 22 或更高版本，从私有 `.dev.vars` 读取 `DISCORD_BOT_TOKEN`，不会输出 token：

```bash
node --env-file=.dev.vars --input-type=module <<'JS'
const token = process.env.DISCORD_BOT_TOKEN;
if (!token) {
  console.error('缺少 DISCORD_BOT_TOKEN');
  process.exit(1);
}
const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
ws.addEventListener('message', ({ data }) => {
  const { op, t } = JSON.parse(data);
  if (op === 10) {
    ws.send(JSON.stringify({
      op: 2,
      d: {
        token,
        intents: 0,
        properties: { os: process.platform, browser: 'synopsis', device: 'synopsis' },
        presence: { status: 'online', since: null, activities: [], afk: false }
      }
    }));
  } else if (t === 'READY') {
    console.log('Bot 已上线，30 秒后断开');
    setTimeout(() => ws.close(1000), 30_000);
  }
});
ws.addEventListener('close', ({ code }) => {
  console.log(code === 1000 ? '已断开，资料已刷新' : `连接被关闭（${code}），请检查 DISCORD_BOT_TOKEN`);
});
JS
```

上线期间私信列表中的 Bot 会显示新头像和在线标志，断开后新头像保留。2026-12-04 在 macOS Discord 桌面端（app-0.0.425）实测：Bot 设置头像后从未上线时，每次重启客户端私信列表都显示默认头像；按上述方式上线一次后，下线和再次重启客户端均显示新头像。

## 按钮行为

摘要和告警使用普通消息正文（上限 2000 字符）发送，使桌面端和移动端系统通知横幅直接显示摘要与验证码；查看原文时切换为 Embed 描述视图（上限 4096 字符），完整邮件请在备份邮箱中查看。

- 查看原文：在摘要消息上点「原文」，当前消息即时更新为邮件头与可读正文视图；长邮件会截断，完整原件看 Gmail。
- 返回摘要：出现在原文视图上。点击后按钮变为「⏳ 摘要生成中…」，Worker 在后台用当前 AI 配置重新生成摘要，完成后把当前 Discord 消息换成摘要，不更新 KV 缓存；可能产生额外 API 费用。重新生成依赖尚未过期的正文缓存和消息映射。后台任务在响应后最多运行 30 秒，AI 请求超时重试时可能被中止，消息停在原文视图，按钮一直显示「⏳ 摘要生成中…」，再点一次即可。
- 删邮件+消息：仅在 Gmail 主备份成功或来自 [Gmail 直收](gmail-direct-setup.md) 时出现。点击后先删除 Discord 消息，再在后台将 Gmail 中对应的邮件移入垃圾箱。后台移入垃圾箱失败时，Bot 另发一条带「🗑 重试删除」按钮的提示，也可以到 Gmail 手动删除；Discord 消息删除失败时当场处理 Gmail 并另发私信告知结果，保留映射供重试。走 Cloudflare Email Sending 兜底时没有这个按钮。缓存有效期 7 天。

Bot 私信属于 Discord 云端消息；摘要、正文预览和验证码会进入 Discord。详见 [隐私说明](privacy.md)。
