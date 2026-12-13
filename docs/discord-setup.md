# Discord 私信设置

项目只允许本人和 Bot 的私信（Direct Message）。交互请求同时检查 Ed25519 公钥签名、私信上下文（非服务器频道）和本人用户 ID。服务器频道和其他用户不能查看邮件或执行删除。

通知渠道采用二选一模式：在 `cloudflare.config.ts` 的 `env` 中设置 `NOTIFICATION_PROVIDER: bindings.text("discord")` 后，所有摘要和告警都发到 Discord 私信，无需填写 [Telegram](telegram-setup.md) 配置。从 Telegram 切换过来时保留 Telegram Secrets，旧消息上的按钮照常可用，也方便日后切换回去。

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
7. 使用 `pnpm exec cf workers secrets update 变量名 --type secret_text` 保存 `DISCORD_BOT_TOKEN`、`DISCORD_USER_ID` 和 `DISCORD_PUBLIC_KEY`。本地运行时另行填写 `.dev.vars`。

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

写入 `DISCORD_PUBLIC_KEY` 并部署 Worker 后，可通过下方命令直接注册交互端点地址（也可在 Discord 开发者门户 **General Information** 页面的 **Interactions Endpoint URL** 手动填写并保存）。Discord 会向该地址发送带 `X-Signature-Ed25519` 和 `X-Signature-Timestamp` 请求头的 `PING` 请求以及无效签名测试请求；Worker 通过 Web Crypto Ed25519 验签通过后即可保存成功：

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

未配置 `DISCORD_PUBLIC_KEY` 时，`/discord/interactions` 返回 404；签名缺失或校验失败返回 401。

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

摘要、告警和原文都显示在 Embed 卡片中（上限 4096 字符），与机器人名字区分开，完整邮件请在备份邮箱中查看。Discord 设置中关闭了链接预览时，卡片可能不显示。

- 原文：从 Gmail 读取这封邮件，当前消息换成邮件头与可读正文；长邮件会截断，完整原件看 Gmail。
- 返回摘要：出现在原文视图上，重新读取邮件并用当前 AI 配置再生成一次摘要，可以用来刷新不满意的摘要；可能产生额外 API 费用。点击后按钮变为不可点击的「⏳ 摘要生成中…」，完成后当前消息换成新摘要。生成失败时消息显示原因，点「原文」后可以再试。
- 删邮件+消息：先将 Gmail 中的这封邮件移入垃圾箱，成功后删除当前消息。Gmail 操作失败时消息和按钮都保留，并收到一条只有本人可见的提示，可以直接再点一次。

按钮本身带有 Gmail 中的邮件编号，不会过期，原件还在 Gmail 中就能使用。点击「原文」或「删邮件+消息」后，按钮在等待 Gmail 期间显示 Discord 自带的加载效果。走 Cloudflare Email Sending 兜底的邮件不在 Gmail 中，消息不带按钮。

Bot 私信属于 Discord 云端消息；摘要、正文预览和验证码会进入 Discord。详见 [隐私说明](privacy.md)。
