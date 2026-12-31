// 端到端检查：加载 `pnpm build` 产出的 Worker 包，从 email / fetch / queue / scheduled 入口跑完整流程。
// KV、队列、发信绑定和 Gmail、Telegram、Discord、AI 接口由本脚本模拟，记录每次外部调用并断言可靠性约束。
// 结果写入 dist/e2e-report.json：同一份构建产物重复运行得到相同内容。
import { createHash, webcrypto } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serialize } from "node:v8";

const bundlePath = resolve(process.argv[2] ?? ".cloudflare/output/v1/workers/default/bundle/index.js");
const reportPath = resolve(process.argv[3] ?? "dist/e2e-report.json");
const bundleUrl = pathToFileURL(bundlePath).href;
const QUEUE_MESSAGE_LIMIT = 128000;
const FORGED_PROCESSING_ID = "v1:" + "a".repeat(64);
const BASE_ENV = {
  GMAIL_CLIENT_ID: "client-id",
  GMAIL_CLIENT_SECRET: "client-secret",
  GMAIL_REFRESH_TOKEN: "refresh-token",
  BACKUP_EMAIL_TO: "backup@external.test",
  CF_EMAIL_FROM: "worker@example.test",
  NOTIFICATION_PROVIDER: "telegram",
  TG_BOT_TOKEN: "100:test-token",
  TG_CHAT_ID: "42",
  TG_WEBHOOK_SECRET: "webhook-secret",
  SUMMARY_PROVIDER: "openai",
  OPENAI_MODEL: "test-model",
  OPENAI_API_KEY: "test-key"
};
const DIRECT_ENV = {
  GMAIL_DIRECT_TOPIC: "projects/p/topics/t",
  GMAIL_DIRECT_LABEL: "direct",
  GMAIL_DIRECT_PUSH_SECRET: "push-secret"
};

let instance = 0;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function createKv() {
  const store = new Map();
  const kv = {
    store,
    reads: 0,
    writes: 0,
    fail: undefined,
    async get(key, options) {
      kv.reads += 1;
      const error = kv.fail?.("get", key);
      if (error) throw error;
      const entry = store.get(key);
      if (entry === undefined) return null;
      return (typeof options === "string" ? options : options?.type) === "json"
        ? JSON.parse(entry)
        : entry;
    },
    async put(key, value) {
      kv.writes += 1;
      const error = kv.fail?.("put", key);
      if (error) throw error;
      store.set(key, String(value));
    }
  };
  return kv;
}

// 与 Cloudflare Queues 相同的约定：未确认或要求重试的消息再次投递，attempts 递增；带延迟的消息等 later() 才投递。
function createQueue() {
  const queue = {
    ready: [],
    delayed: [],
    sent: [],
    fail: false,
    async send(body, { contentType = "json", delaySeconds = 0 } = {}) {
      if (queue.fail) throw new Error("queue unavailable");
      const encoded = contentType === "v8" ? serialize(body) : Buffer.from(JSON.stringify(body));
      if (encoded.byteLength > QUEUE_MESSAGE_LIMIT) throw new Error("message too large");
      const message = { body: structuredClone(body), attempts: 1, delaySeconds };
      queue.sent.push(message);
      (delaySeconds > 0 ? queue.delayed : queue.ready).push(message);
    },
    async drain(consume) {
      while (queue.ready.length > 0) {
        const message = queue.ready.shift();
        let retry;
        let acked = false;
        await consume({
          queue: "mail",
          messages: [
            {
              body: structuredClone(message.body),
              attempts: message.attempts,
              ack: () => (acked = true),
              retry: (options = {}) => (retry = options)
            }
          ]
        });
        if (retry || !acked) {
          queue.delayed.push({ ...message, attempts: message.attempts + 1, delaySeconds: retry?.delaySeconds ?? 0 });
        }
      }
    }
  };
  return queue;
}

// 按账号存放原件的 Gmail：insert 写入，messages 接口读取和移入垃圾箱。
function createGmail() {
  const messages = new Map();
  const gmail = {
    messages,
    add: (id, raw, { labelIds = ["INBOX"], headers = [] } = {}) => messages.set(id, { raw, labelIds: [...labelIds], headers }),
    insert(call) {
      const [, raw] = call.text.match(/Content-Type: message\/rfc822\r\n\r\n([\s\S]*)\r\n--gmail_insert_[0-9a-f]+--$/);
      const id = `g${messages.size + 1}`;
      gmail.add(id, new TextEncoder().encode(raw));
      return json({ id, threadId: id });
    },
    api(call) {
      const [, id, action] = call.path.match(/\/messages\/([^/]+)(\/trash)?$/) ?? [];
      const message = messages.get(id);
      if (!message) return json({}, 404);
      if (action) {
        message.labelIds.push("TRASH");
        return json({});
      }
      const format = new URLSearchParams(call.search).get("format");
      if (format === "minimal") return json({ labelIds: message.labelIds });
      if (format === "raw") return json({ raw: Buffer.from(message.raw).toString("base64url") });
      return json({
        labelIds: message.labelIds,
        sizeEstimate: message.raw.byteLength,
        payload: {
          headers: [
            ...message.headers,
            ...parseHeaders(message.raw).map(([name, value]) => ({ name, value }))
          ]
        }
      });
    }
  };
  return gmail;
}

function parseHeaders(raw) {
  return new TextDecoder()
    .decode(raw)
    .split("\r\n\r\n")[0]
    .split("\r\n")
    .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]);
}

function classify(url) {
  if (url.host === "oauth2.googleapis.com") return "gmail.token";
  if (url.host === "gmail.googleapis.com") {
    return url.pathname.startsWith("/upload/") ? "gmail.insert" : "gmail.api";
  }
  if (url.host === "api.telegram.org") return `telegram.${url.pathname.split("/").pop()}`;
  if (url.host === "discord.com") return "discord";
  if (url.host === "api.openai.com" || url.host === "openrouter.ai") return "ai";
  return "unexpected";
}

function createUpstream(routes) {
  const calls = [];
  const gmail = createGmail();
  const defaults = {
    "gmail.token": (call) =>
      json({ access_token: `access:${new URLSearchParams(call.text).get("refresh_token")}`, expires_in: 3600 }),
    "gmail.insert": gmail.insert,
    "gmail.api": gmail.api,
    ai: () =>
      json({ model: "test-model", choices: [{ message: { content: "测试摘要" }, finish_reason: "stop" }] }),
    discord: () => json({ id: "1", channel_id: "2" })
  };

  async function fetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const kind = classify(url);
    const text = new TextDecoder().decode(await request.arrayBuffer());
    const call = {
      kind,
      method: request.method,
      path: url.pathname,
      search: url.search,
      contentType: request.headers.get("content-type") ?? "",
      authorization: request.headers.get("authorization") ?? "",
      text,
      get json() {
        return JSON.parse(text);
      }
    };
    calls.push(call);
    const response = (await routes[kind]?.(call)) ?? defaults[kind]?.(call);
    return response ?? (kind.startsWith("telegram.") ? json({ ok: true, result: true }) : json({}, 599));
  }

  return {
    fetch,
    calls,
    gmail,
    count: (kind) => calls.filter((call) => call.kind === kind).length,
    of: (kind) => calls.filter((call) => call.kind === kind)
  };
}

function createEmailBinding() {
  const sent = [];
  const binding = {
    sent,
    fail: false,
    async send(message) {
      // 与 Cloudflare Email Sending 相同：邮件头的值为空时拒绝整封邮件。
      if (Object.values(message.headers ?? {}).some((value) => !value)) throw new Error("E_HEADER_VALUE_INVALID");
      sent.push(message);
      if (binding.fail) throw new Error("send failed");
      return { messageId: `fallback-${sent.length}` };
    }
  };
  return binding;
}

function buildRaw({
  from = "Sender <sender@sender.test>",
  messageId = "<msg-1@sender.test>",
  to = "me@example.test",
  subject = "Test mail",
  type = "text/plain",
  body = "你好，这是一封测试邮件。验证码 123456。"
} = {}) {
  const lines = [
    ...(from ? [`From: ${from}`] : []),
    `To: ${to}`,
    `Subject: ${subject}`,
    "Date: Mon, 30 Nov 2026 10:00:00 +0800",
    ...(messageId ? [`Message-ID: ${messageId}`] : []),
    "MIME-Version: 1.0",
    `Content-Type: ${type}; charset=utf-8`,
    "",
    body,
    ""
  ];
  return new TextEncoder().encode(lines.join("\r\n"));
}

function buildMessage({ raw = buildRaw(), from = "sender@sender.test", to = "me@example.test", headers = {} } = {}) {
  const parsedHeaders = new Headers(headers);
  for (const [name, value] of parseHeaders(raw)) {
    if (!parsedHeaders.has(name)) parsedHeaders.set(name, value);
  }
  return {
    from,
    to,
    headers: parsedHeaders,
    raw: new Blob([raw]).stream(),
    rawSize: raw.byteLength
  };
}

async function setup({ routes = {}, env: envOverrides = {} } = {}) {
  const worker = (await import(`${bundleUrl}?instance=${++instance}`)).default;
  const kv = createKv();
  const queue = createQueue();
  const upstream = createUpstream(routes);
  const email = createEmailBinding();
  const env = { ...BASE_ENV, MAIL_KV: kv, MAIL_QUEUE: queue, EMAIL: email, ...envOverrides };
  globalThis.fetch = upstream.fetch;

  async function run(invoke) {
    const pending = [];
    const ctx = { waitUntil: (promise) => pending.push(promise), passThroughOnException() {} };
    let error;
    let result;
    try {
      result = await invoke(ctx);
    } catch (caught) {
      error = caught;
    }
    while (pending.length > 0) {
      await Promise.allSettled(pending.splice(0));
    }
    return { error, result };
  }

  const drain = () => queue.drain((batch) => run((ctx) => worker.queue(batch, env, ctx)));

  async function runAndDrain(invoke) {
    const outcome = await run(invoke);
    await drain();
    return outcome;
  }

  return {
    kv,
    queue,
    upstream,
    email,
    env,
    routes,
    deliver: (message = buildMessage()) => runAndDrain((ctx) => worker.email(message, env, ctx)),
    cron: () => runAndDrain((ctx) => worker.scheduled({ scheduledTime: Date.now(), cron: "0 4 * * *" }, env, ctx)),
    request: (path, init) =>
      runAndDrain((ctx) => worker.fetch(new Request(`https://worker.test${path}`, init), env, ctx)),
    // 到达延迟时间，投递等待重试的消息。
    later: async () => {
      queue.ready.push(...queue.delayed.splice(0));
      await drain();
    }
  };
}

async function setupTelegram(options) {
  const t = await setup(options);
  const post = (update, secret = "webhook-secret") =>
    t.request("/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret && { "X-Telegram-Bot-Api-Secret-Token": secret }) },
      body: JSON.stringify(update)
    });

  return {
    ...t,
    post,
    buttons: (call) => call.json.reply_markup?.inline_keyboard[0] ?? [],
    click: (data, { chatId = 42, fromId = 42, type = "private", secret, keyboard } = {}) =>
      post(
        {
          callback_query: {
            id: "cb-1",
            data,
            from: { id: fromId },
            message: { message_id: 1001, chat: { id: chatId, type }, reply_markup: keyboard }
          }
        },
        secret
      )
  };
}

async function setupDiscord({ routes = {}, env = {} } = {}) {
  const keys = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
  const t = await setup({
    routes,
    env: { NOTIFICATION_PROVIDER: "discord", DISCORD_PUBLIC_KEY: publicKey, DISCORD_BOT_TOKEN: "bot", DISCORD_USER_ID: "42", ...env }
  });
  const timestamp = "1700000000";
  const sign = async (body) =>
    Buffer.from(
      await webcrypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(timestamp + body))
    ).toString("hex");
  const interact = (body, signature) =>
    t.request("/discord/interactions", {
      method: "POST",
      headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
      body
    });

  return {
    ...t,
    sign,
    interact,
    sends: () => t.upstream.of("discord").filter((call) => call.method === "POST" && call.path.endsWith("/messages")),
    edits: () => t.upstream.of("discord").filter((call) => call.method === "PATCH"),
    click: async (customId, overrides = {}) => {
      const body = JSON.stringify({
        type: 3,
        application_id: "99",
        token: "interaction-token",
        channel_id: "2",
        user: { id: "42" },
        message: { id: "1" },
        data: { custom_id: customId },
        ...overrides
      });
      const { result } = await interact(body, await sign(body));
      return result.json();
    }
  };
}

function check(results, condition, message) {
  results.push({ ok: Boolean(condition), message });
}

// 把等待时间缩短为千分之一，返回期间用到的全部等待时间。
async function withFastTimers(run) {
  const realSetTimeout = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (callback, ms, ...args) => {
    delays.push(ms);
    return realSetTimeout(callback, ms / 1000, ...args);
  };
  try {
    await run();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  return delays;
}

const DIRECT_MAIL = { labelIds: ["INBOX", "Label_1"], headers: [{ name: "Delivered-To", value: "me@gmail.test" }] };

async function setupDirect(env = {}) {
  const t = await setupTelegram({ env: { ...DIRECT_ENV, ...env } });
  const watch = async (key, emailAddress) => {
    t.kv.store.set(key, JSON.stringify({ labelId: "Label_1", emailAddress, historyId: "100" }));
  };
  await watch("gmail-direct:watch", "me@gmail.test");

  return {
    ...t,
    watch,
    push: (token = "push-secret", emailAddress = "me@gmail.test") =>
      t.request(`/gmail/push?token=${token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: { data: Buffer.from(JSON.stringify({ emailAddress, historyId: 120 })).toString("base64") }
        })
      })
  };
}

const scenarios = {
  "域名邮件：原件写入 Gmail 后由队列发出摘要，按钮自带 Gmail 编号": async (results) => {
    const t = await setupTelegram();
    const raw = buildRaw();
    const { error } = await t.deliver(buildMessage({ raw }));
    const [insert] = t.upstream.of("gmail.insert");
    const [sent] = t.upstream.of("telegram.sendMessage");
    check(results, !error, "邮件处理不抛错");
    check(results, t.upstream.count("gmail.insert") === 1, "Gmail insert 调用一次");
    check(
      results,
      insert?.path === "/upload/gmail/v1/users/me/messages" &&
        new URLSearchParams(insert.search).get("uploadType") === "multipart",
      "Gmail insert 走 /upload 的 multipart 上传"
    );
    check(
      results,
      insert?.contentType.startsWith("multipart/related") &&
        insert.text.includes("message/rfc822") &&
        insert.text.includes(new TextDecoder().decode(raw)),
      "上传体为 multipart/related，原始字节作为 message/rfc822 部分"
    );
    check(results, t.email.sent.length === 0, "Gmail 成功时不发送兜底邮件");
    check(results, t.upstream.count("telegram.sendMessage") === 1 && sent.json.text.includes("测试摘要"), "发送一条摘要");
    check(
      results,
      t.buttons(sent).map((button) => button.callback_data).join() === "raw:1:g1:me@example.test,del:1:g1:me@example.test",
      "按钮自带账号、Gmail 编号和收件地址"
    );
    check(results, t.kv.reads === 1 && t.kv.writes === 1, "KV 只读写各一次");
    check(results, ![...t.kv.store.values()].some((value) => value.includes("测试")), "KV 不保存正文和摘要");
  },

  "收信入口只做备份和入队，摘要与通知失败不影响备份": async (results) => {
    const t = await setupTelegram({
      routes: {
        ai: () => json({ error: { message: "bad request" } }, 400),
        "telegram.sendMessage": () => json({ ok: false }, 500)
      }
    });
    const { error } = await t.deliver();
    check(results, !error, "邮件处理不抛错，Email Routing 不会重投");
    check(results, t.upstream.count("gmail.insert") === 1, "Gmail insert 调用一次");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "通知失败后不立即循环重试");
    check(results, t.queue.delayed[0]?.delaySeconds > 0, "通知放回队列延迟重试");
    check(results, t.queue.delayed[0]?.body.notification.text.includes("原件已完成备份"), "AI 失败时通知说明原件已备份");
  },

  "通知渠道长时间故障：恢复后送达，期间不再读取邮件或请求 AI": async (results) => {
    const routes = { discord: (call) => (call.path.endsWith("/messages") ? json({}, 503) : undefined) };
    const t = await setupDiscord({ routes });
    await t.deliver();
    const gmailReads = t.upstream.count("gmail.api");
    const delays = [];
    for (let round = 0; round < 12; round += 1) {
      delays.push(t.queue.delayed[0]?.delaySeconds);
      await t.later();
    }
    check(results, t.sends().length === 13, "故障期间每次到时间都重试");
    check(results, delays.every((delay, index) => index < 2 || delay >= delays[index - 1]), "重试间隔逐次加长");
    check(results, Math.max(...delays) === 3600, "重试间隔最长 1 小时");
    delete routes.discord;
    await t.later();
    check(results, t.sends().at(-1).json.embeds[0].description.includes("测试摘要"), "恢复后送达摘要");
    check(results, t.queue.delayed.length === 0, "送达后不再重试");
    check(results, t.upstream.count("ai") === 1 && t.upstream.count("gmail.api") === gmailReads, "只读取一次邮件、请求一次 AI");
    check(
      results,
      new Set(t.sends().map((call) => call.json.nonce)).size === 1 &&
        t.sends().every((call) => call.json.enforce_nonce === true && call.json.nonce.length <= 25),
      "每次重试使用同一个 nonce，由 Discord 去重"
    );
  },

  "读取 Gmail 失败：摘要任务延迟重试": async (results) => {
    for (const status of [503, 404]) {
      const routes = { "gmail.api": () => json({}, status) };
      const t = await setupTelegram({ routes });
      await t.deliver();
      check(results, t.upstream.count("ai") === 0 && t.queue.delayed.length === 1, `${status}：不请求 AI，任务留在队列`);
      delete routes["gmail.api"];
      await t.later();
      check(results, t.upstream.count("telegram.sendMessage") === 1, `${status}：恢复后发出摘要`);
    }
  },

  "OpenRouter：主模型失败时由备用模型生成摘要并告警": async (results) => {
    const t = await setupTelegram({
      env: {
        SUMMARY_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "test-key",
        OPENROUTER_MODEL: "primary-model",
        OPENROUTER_FALLBACK_MODEL: "fallback-model",
        OPENROUTER_ZDR: "true"
      },
      routes: {
        ai: ({ json: { model, provider } }) => {
          if (model === "primary-model") return json({}, 500);
          if (provider?.zdr) return json({ error: { message: "No endpoints found" } }, 404);
        }
      }
    });
    await t.deliver();
    const requests = t.upstream.of("ai").map(({ json: { model, provider } }) => `${model}:${Boolean(provider?.zdr)}`);
    const [summary, alert] = t.upstream.of("telegram.sendMessage").map((call) => call.json.text);
    check(results, requests.join() === "primary-model:true,fallback-model:true,fallback-model:false", "主模型只请求一次，备用模型无可用路由时放宽 ZDR");
    check(results, summary.includes("测试摘要") && summary.includes("隐私路由提示"), "摘要附带隐私路由提示");
    check(results, alert?.includes("已切换备用模型") && alert.includes("备用模型: test-model") && alert.includes("原因: openrouter_http_500"), "告警写明实际模型和主模型失败原因");
    check(results, t.upstream.count("telegram.sendMessage") === 2, "只发摘要和告警各一条");
  },

  "已处理的邮件重投时不重复备份或通知": async (results) => {
    const t = await setupTelegram();
    await t.deliver();
    const { error } = await t.deliver();
    check(results, !error, "重投不抛错");
    check(results, t.upstream.count("gmail.insert") === 1, "Gmail insert 只调用一次");
    check(results, t.email.sent.length === 0, "不发送兜底邮件");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "摘要只发送一次");
  },

  "入队失败：抛错让发件方重投，重投只补上摘要任务": async (results) => {
    for (const gmailUp of [true, false]) {
      const label = gmailUp ? "Gmail 备份" : "兜底备份";
      const t = await setupTelegram({ routes: gmailUp ? {} : { "gmail.insert": () => json({}, 500) } });
      t.queue.fail = true;
      const { error } = await t.deliver();
      const inserts = t.upstream.count("gmail.insert");
      check(results, Boolean(error), `${label}：入队失败时抛错`);
      t.queue.fail = false;
      const retried = await t.deliver();
      check(results, !retried.error && t.upstream.count("telegram.sendMessage") === 1, `${label}：重投后发出摘要`);
      check(
        results,
        t.upstream.count("gmail.insert") === inserts && t.email.sent.length === (gmailUp ? 0 : 1),
        `${label}：重投不重复备份`
      );
    }
  },

  "KV 读写失败：照常备份和通知，不触发兜底": async (results) => {
    const t = await setupTelegram();
    t.kv.fail = () => new Error("KV failed: 500 Internal Server Error");
    const { error } = await t.deliver();
    check(results, !error, "邮件处理不抛错");
    check(results, t.upstream.count("gmail.insert") === 1, "原件写入 Gmail");
    check(results, t.email.sent.length === 0, "不发送兜底邮件");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "发出摘要");
  },

  "KV 写入 429：等待后重试一次": async (results) => {
    const t = await setupTelegram();
    let failures = 0;
    t.kv.fail = (operation) =>
      operation === "put" && failures++ === 0 ? new Error("KV PUT failed: 429 Too Many Requests") : undefined;
    const startedAt = Date.now();
    const { error } = await t.deliver();
    check(results, !error, "邮件处理不抛错");
    check(results, Date.now() - startedAt >= 1000, "重试前等待约 1 秒");
    check(results, t.kv.store.size === 1, "记录最终写入");
  },

  "Gmail 失败、兜底成功：附带原件，摘要和提示合成一条消息": async (results) => {
    for (const [reason, route] of [
      ["UNAVAILABLE", { "gmail.insert": () => json({ error: { status: "UNAVAILABLE" } }, 503) }],
      ["invalid_grant", { "gmail.token": () => json({ error: "invalid_grant" }, 400) }]
    ]) {
      const t = await setupTelegram({ routes: route });
      const raw = buildRaw();
      const { error } = await t.deliver(buildMessage({ raw }));
      const [sent] = t.email.sent;
      const attachment = sent?.attachments?.[0];
      const messages = t.upstream.of("telegram.sendMessage");
      const text = messages[0]?.json.text ?? "";
      check(results, !error, `${reason}：兜底成功时不抛错`);
      check(results, t.email.sent.length === 1, `${reason}：发送一封兜底邮件`);
      check(
        results,
        attachment?.filename === "original.eml" &&
          attachment.type === "message/rfc822" &&
          attachment.content instanceof ArrayBuffer &&
          Buffer.from(attachment.content).equals(Buffer.from(raw)),
        `${reason}：兜底邮件附带 original.eml，内容为原始字节的 ArrayBuffer`
      );
      check(results, /^v1:[0-9a-f]{64}$/.test(sent?.headers?.["X-Processing-Id"] ?? ""), `${reason}：兜底邮件带 X-Processing-Id`);
      check(results, messages.length === 1 && text.includes("测试摘要"), `${reason}：只发一条消息，包含摘要`);
      check(results, text.includes(`写入 Gmail 失败（${reason}）`), `${reason}：消息说明写入 Gmail 失败的原因`);
      check(
        results,
        text.includes("重新生成 refresh_token") === (reason === "invalid_grant"),
        `${reason}：只在授权失效时提示重新授权`
      );
      check(results, t.buttons(messages[0]).length === 0, `${reason}：Gmail 中没有原件，不显示按钮`);
    }
  },

  "Gmail 失败、邮件没有发件地址：兜底照常保存原件": async (results) => {
    for (const [label, raw, env] of [
      ["没有 From", buildRaw({ from: "" })],
      ["From 只有名称", buildRaw({ from: "NAS Alert" })],
      ["退信超过解析阈值", buildRaw(), { MAX_PARSE_BYTES: "10" }]
    ]) {
      const t = await setupTelegram({ env, routes: { "gmail.insert": () => json({}, 500) } });
      const { error } = await t.deliver(buildMessage({ raw, from: "" }));
      const [sent] = t.email.sent;
      const text = t.upstream.of("telegram.sendMessage")[0]?.json.text ?? "";
      check(results, !error && t.email.sent.length === 1, `${label}：兜底邮件发送成功`);
      check(results, sent && Buffer.from(sent.attachments[0].content).equals(Buffer.from(raw)), `${label}：附带完整原件`);
      check(results, text.includes("原件已发到备用邮箱"), `${label}：通知说明原件在备用邮箱`);
    }
  },

  "兜底邮件正文很长：摘要任务不超过队列单条上限": async (results) => {
    for (const body of ["邮".repeat(200000), "\u0001\"\n".repeat(100000), "😀".repeat(100000)]) {
      const t = await setupTelegram({ routes: { "gmail.insert": () => json({}, 500) } });
      const { error } = await t.deliver(buildMessage({ raw: buildRaw({ body }) }));
      check(results, !error && t.upstream.count("telegram.sendMessage") === 1, `${body.length} 字的正文可以入队并通知`);
    }
  },

  "HTML 嵌套极深：照常通知和显示原文，兜底不重复": async (results) => {
    // 未闭合的标签会逐行嵌套。
    const raw = buildRaw({ type: "text/html", body: `<p>验证码 123456</p>\r\n${"<font color=red>row<br>\r\n".repeat(20000)}` });
    for (const gmailUp of [true, false]) {
      const label = gmailUp ? "Gmail 备份" : "兜底备份";
      const t = await setupTelegram({ routes: gmailUp ? {} : { "gmail.insert": () => json({}, 500) } });
      const { error } = await t.deliver(buildMessage({ raw }));
      const retried = error && (await t.deliver(buildMessage({ raw })));
      check(results, !error, `${label}：邮件处理不抛错${retried ? `，实际 ${error}` : ""}`);
      check(results, t.email.sent.length === (gmailUp ? 0 : 1), `${label}：兜底邮件实际发送 ${t.email.sent.length} 封`);
      check(results, t.upstream.count("telegram.sendMessage") === 1 && t.queue.delayed.length === 0, `${label}：发出摘要，任务不再重试`);
      check(results, t.upstream.of("ai")[0]?.json.messages[0].content.includes("验证码 123456"), `${label}：正文交给 AI`);
      if (gmailUp) {
        await t.click("raw:1:g1");
        check(results, t.upstream.of("telegram.editMessageText")[0]?.json.text.includes("验证码 123456"), "点「原文」显示正文");
      }
    }
  },

  "全部备份失败：抛错并告警一次，重投成功后恢复正常": async (results) => {
    const routes = { "gmail.insert": () => json({}, 500) };
    const t = await setupTelegram({ routes });
    t.email.fail = true;
    const first = await t.deliver();
    const second = await t.deliver();
    const alerts = t.upstream.of("telegram.sendMessage");
    check(results, Boolean(first.error) && Boolean(second.error), "每次都抛错让 Email Routing 重投");
    check(results, alerts.length === 1 && alerts[0].json.text.includes("邮件备份彻底失败"), "多次重投只告警一次");
    check(results, t.upstream.count("ai") === 0, "备份失败时不请求摘要");
    delete routes["gmail.insert"];
    const { error } = await t.deliver();
    check(results, !error && t.upstream.gmail.messages.size === 1, "重投后原件写入 Gmail");
    check(results, t.upstream.of("telegram.sendMessage").at(-1).json.text.includes("测试摘要"), "重投后发出摘要");
  },

  "兜底邮件转回本 Worker：只写 Gmail，不再兜底、不请求 AI": async (results) => {
    for (const [label, message] of [
      ["带 X-Processing-Id", { headers: { "X-Processing-Id": FORGED_PROCESSING_ID } }],
      ["收件地址等于 BACKUP_EMAIL_TO", { to: "Backup@External.test" }]
    ]) {
      const t = await setupTelegram();
      const { error } = await t.deliver(buildMessage(message));
      await t.deliver(buildMessage(message));
      check(results, !error, `${label}：Gmail 成功时不抛错`);
      check(results, t.upstream.gmail.messages.size === 2, `${label}：每次都写入 Gmail`);
      check(results, t.email.sent.length === 0, `${label}：不发送兜底邮件`);
      check(results, t.upstream.count("ai") === 0, `${label}：不请求 AI`);
      check(results, t.upstream.count("telegram.sendMessage") === 1, `${label}：同一封只告警一次`);
    }
    const failing = await setupTelegram({ routes: { "gmail.insert": () => json({}, 500) } });
    const { error } = await failing.deliver(buildMessage({ headers: { "X-Processing-Id": FORGED_PROCESSING_ID } }));
    check(results, Boolean(error), "回环副本 Gmail 失败时抛错拒收");
    check(results, failing.email.sent.length === 0, "回环副本 Gmail 失败时仍不发送兜底邮件");

    // 生产中副本转回时，KV 里已有原邮件的记录；副本可能是原件唯一的一份，不能丢弃。
    for (const gmailUp of [true, false]) {
      const label = gmailUp ? "真实兜底邮件转回、Gmail 已恢复" : "真实兜底邮件转回、Gmail 仍失败";
      const routes = { "gmail.insert": () => json({}, 500) };
      const t = await setupTelegram({ routes });
      await t.deliver();
      const [fallback] = t.email.sent;
      if (gmailUp) delete routes["gmail.insert"];
      const inserts = t.upstream.count("gmail.insert");
      const { error } = await t.deliver(buildMessage({ from: fallback.from, headers: fallback.headers }));
      check(results, t.upstream.count("gmail.insert") > inserts, `${label}：副本写入 Gmail`);
      check(results, gmailUp ? !error : Boolean(error), `${label}：${gmailUp ? "不抛错" : "抛错拒收"}`);
      check(results, t.email.sent.length === 1, `${label}：不再发送兜底邮件`);
    }
  },

  "无 Message-ID：同一原件投递到不同地址分别备份，同一投递重试不重复": async (results) => {
    const t = await setupTelegram();
    const raw = buildRaw({ messageId: "" });
    await t.deliver(buildMessage({ raw, to: "a@example.test" }));
    await t.deliver(buildMessage({ raw, to: "b@example.test" }));
    await t.deliver(buildMessage({ raw, to: "a@example.test" }));
    check(results, t.upstream.count("gmail.insert") === 2, "两个收件地址各备份一次，重试不重复");
  },

  "收件地址以 SMTP RCPT TO 为准，首次摘要、原文和重新生成都一致": async (results) => {
    const t = await setupTelegram();
    await t.deliver(buildMessage({ raw: buildRaw({ to: "list@other.test" }), to: "alias@example.test" }));
    const buttons = () => t.buttons(t.upstream.of("telegram.editMessageText").at(-1) ?? t.upstream.of("telegram.sendMessage")[0]);
    await t.click(buttons()[0].callback_data);
    const [original] = t.upstream.of("telegram.editMessageText");
    check(results, original.json.text.includes("收件人: alias@example.test"), "原文显示实际收件地址");
    await t.click(buttons()[0].callback_data);
    const prompts = t.upstream.of("ai").map((call) => call.json.messages[0].content);
    check(
      results,
      prompts.length === 2 &&
        prompts.every((prompt) => prompt.includes("alias@example.test") && !prompt.includes("list@other.test")),
      "两次摘要都使用实际收件地址"
    );

    const long = `${"x".repeat(60)}@example.test`;
    const limited = await setupTelegram();
    await limited.deliver(buildMessage({ raw: buildRaw({ to: "list@other.test" }), to: long }));
    const data = limited.buttons(limited.upstream.of("telegram.sendMessage")[0]).map((button) => button.callback_data);
    check(results, data.every((value) => Buffer.byteLength(value) <= 64), "地址过长时 Telegram 按钮仍不超过 64 字节");
    const roomy = await setupDiscord();
    await roomy.deliver(buildMessage({ to: long }));
    const [button] = roomy.sends()[0].json.components[0].components;
    check(results, button.custom_id.endsWith(long) && button.custom_id.length <= 100, "同样的地址在 Discord 按钮中完整保留");
  },

  "Telegram 按钮：原文、返回摘要、删除": async (results) => {
    const t = await setupTelegram();
    await t.deliver();
    const [raw] = t.buttons(t.upstream.of("telegram.sendMessage")[0]);
    const edits = () => t.upstream.of("telegram.editMessageText");
    await t.click(raw.callback_data);
    check(results, edits()[0]?.json.text.includes("这是一封测试邮件"), "点「原文」从 Gmail 读出正文");
    const [back, trash] = t.buttons(edits()[0]);
    check(results, back.text === "返回摘要" && trash.text === "删邮件+消息", "原文视图显示「返回摘要」和「删邮件+消息」");
    await t.click(back.callback_data);
    check(results, t.upstream.count("ai") === 2, "点「返回摘要」重新请求 AI");
    check(results, edits()[1]?.json.text.includes("测试摘要"), "重新生成的摘要写回同一条消息");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "不另发消息");
    await t.click(trash.callback_data);
    const order = t.upstream.calls.map((call) => (call.path.endsWith("/trash") ? "trash" : call.kind));
    check(results, t.upstream.gmail.messages.get("g1").labelIds.includes("TRASH"), "点「删邮件+消息」移入 Gmail 垃圾箱");
    check(
      results,
      order.includes("trash") && order.indexOf("trash") < order.indexOf("telegram.deleteMessage"),
      "移入垃圾箱成功后才删除消息"
    );
    const answered = t.upstream.calls.findIndex((call) => call.kind === "telegram.answerCallbackQuery");
    check(results, answered < t.upstream.calls.findIndex((call) => call.kind === "telegram.editMessageText"), "先应答点击再执行操作");
  },

  "Telegram 按钮失败：消息和按钮保留，并告知原因": async (results) => {
    const routes = {};
    const t = await setupTelegram({ routes });
    await t.deliver();
    routes["gmail.api"] = () => json({ error: { status: "UNAVAILABLE" } }, 503);
    await t.click("del:1:g1");
    check(results, t.upstream.count("telegram.deleteMessage") === 0, "Gmail 失败时不删除消息");
    check(results, t.upstream.of("telegram.sendMessage").at(-1).json.text.includes("操作失败（UNAVAILABLE）"), "告知失败原因");
    delete routes["gmail.api"];
    routes["telegram.deleteMessage"] = () => json({ ok: false }, 400);
    await t.click("del:1:g1");
    const last = t.upstream.of("telegram.editMessageText").at(-1);
    check(results, last?.json.text.includes("已移入 Gmail 垃圾箱") && !last.json.reply_markup, "消息超过删除期限时改写为已删除");
    delete routes["telegram.deleteMessage"];
    routes["telegram.answerCallbackQuery"] = () => json({ ok: false }, 400);
    const edits = t.upstream.count("telegram.editMessageText");
    const { result } = await t.click("raw:1:g1");
    check(results, result.status === 200 && t.upstream.count("telegram.editMessageText") === edits, "点击已过期时不执行操作，返回 200");
  },

  "Telegram「返回摘要」：按钮显示生成中，直到摘要替换原文": async (results) => {
    const routes = {};
    const t = await setupTelegram({ routes });
    await t.deliver();
    const [, sentTrash] = t.buttons(t.upstream.of("telegram.sendMessage")[0]);
    check(results, sentTrash.style === "primary", "「删邮件+消息」显示为蓝色");
    const queuedBefore = t.queue.sent.length;
    let queuedAtPending;
    routes["telegram.editMessageReplyMarkup"] = () => {
      queuedAtPending ??= t.queue.sent.length;
    };
    await t.click("sum:1:g1:me@example.test");
    const [markup] = t.upstream.of("telegram.editMessageReplyMarkup");
    const [pending, trash] = markup ? t.buttons(markup) : [];
    check(
      results,
      pending?.text === "⏳ 摘要生成中…" && pending.disabled && !("callback_data" in pending),
      "点击后按钮改为不可点击的生成中"
    );
    check(results, markup?.json.text === undefined && trash?.callback_data.startsWith("del:"), "只换按钮，删除按钮保留");
    check(results, queuedAtPending === queuedBefore, "先换按钮再加入队列");
    const edit = t.upstream.of("telegram.editMessageText").at(-1);
    const [raw] = edit ? t.buttons(edit) : [];
    check(results, t.upstream.count("ai") === 2 && edit?.json.text.includes("测试摘要"), "重新生成的摘要写回同一条消息");
    check(results, raw?.text === "原文" && raw.callback_data.startsWith("raw:"), "同一次编辑恢复「原文」按钮");

    t.queue.fail = true;
    await t.click("sum:1:g1");
    const [restored] = t.buttons(t.upstream.of("telegram.editMessageReplyMarkup").at(-1));
    check(results, restored.text === "返回摘要" && restored.callback_data.startsWith("sum:"), "加入队列失败时恢复「返回摘要」按钮");
    check(results, t.upstream.of("telegram.sendMessage").at(-1).json.text.includes("操作失败"), "告知操作失败");

    t.queue.fail = false;
    let pendingFails = true;
    routes["telegram.editMessageReplyMarkup"] = () => {
      if (!pendingFails) return undefined;
      pendingFails = false;
      return json({ ok: false }, 500);
    };
    const queued = t.queue.sent.length;
    await t.click("sum:1:g1");
    const [afterTimeout] = t.buttons(t.upstream.of("telegram.editMessageReplyMarkup").at(-1));
    check(
      results,
      t.queue.sent.length === queued && afterTimeout.text === "返回摘要",
      "换按钮失败时不生成摘要，并恢复「返回摘要」按钮"
    );
  },

  "Telegram「删邮件+消息」：按钮显示删除中，失败时恢复": async (results) => {
    const routes = {};
    const t = await setupTelegram({ routes });
    await t.deliver();
    const markups = () => t.upstream.of("telegram.editMessageReplyMarkup");
    const summary = t.upstream.of("telegram.sendMessage")[0].json.reply_markup;

    routes["gmail.api"] = () => json({ error: { status: "UNAVAILABLE" } }, 503);
    await t.click("del:1:g1", { keyboard: summary });
    const [first, deleting] = t.buttons(markups()[0]);
    check(
      results,
      deleting?.text === "🗑️删除中…" && deleting.style === "danger" && deleting.disabled && !("callback_data" in deleting),
      "点击后删除按钮改为红色、不可点击的删除中"
    );
    check(results, first?.callback_data?.startsWith("raw:"), "「原文」按钮保留");
    const trashTried = t.upstream.calls.findLastIndex((call) => call.kind === "gmail.api");
    check(results, t.upstream.calls.indexOf(markups()[0]) < trashTried, "先换按钮再操作 Gmail");

    const restored = () => t.buttons(markups().at(-1));
    const isRestored = (action) =>
      restored()[0].callback_data?.startsWith(`${action}:`) &&
      restored()[1].text === "删邮件+消息" &&
      restored()[1].style === "primary" &&
      restored()[1].callback_data.startsWith("del:");
    check(results, markups().length === 2 && isRestored("raw"), "摘要视图删除失败时恢复「原文」和删除按钮");

    delete routes["gmail.api"];
    await t.click("raw:1:g1");
    const original = t.upstream.of("telegram.editMessageText").at(-1).json.reply_markup;
    await t.click("sum:1:g1");
    const pending = markups().at(-1).json.reply_markup;
    routes["gmail.api"] = () => json({ error: { status: "UNAVAILABLE" } }, 503);
    for (const [label, keyboard] of [["原文视图", original], ["摘要生成期间", pending], ["回调不带按钮", undefined]]) {
      const before = markups().length;
      await t.click("del:1:g1", { keyboard });
      check(results, markups().length === before + 2 && isRestored("sum"), `${label}删除失败时恢复「返回摘要」和删除按钮`);
    }
    delete routes["gmail.api"];

    routes["telegram.deleteMessage"] = () => json({ ok: false }, 500);
    routes["telegram.editMessageText"] = () => json({ ok: false }, 500);
    await t.click("del:1:g1", { keyboard: summary });
    check(results, isRestored("raw"), "消息删不掉也改写不了时恢复按钮");
    delete routes["telegram.deleteMessage"];
    delete routes["telegram.editMessageText"];

    const other = await setupTelegram({ routes: { "telegram.editMessageReplyMarkup": () => json({ ok: false }, 500) } });
    await other.deliver();
    await other.click("del:1:g1", { keyboard: summary });
    check(
      results,
      other.upstream.gmail.messages.get("g1").labelIds.includes("TRASH") && other.upstream.count("telegram.deleteMessage") === 1,
      "换按钮失败时照常删除邮件和消息"
    );
  },

  "Telegram 回调只接受本人私聊且带正确 secret 的请求": async (results) => {
    const t = await setupTelegram();
    await t.deliver();
    const data = "raw:1:g1:me@example.test";
    const missing = await t.click(data, { secret: "" });
    const wrong = await t.click(data, { secret: "wrong" });
    check(results, missing.result?.status === 401 && wrong.result?.status === 401, "缺少或错误 secret 返回 401");
    const edits = () => t.upstream.count("telegram.editMessageText");
    await t.click(data, { chatId: 43, fromId: 43 });
    await t.click(data, { fromId: 43 });
    await t.click(data, { type: "group" });
    check(results, edits() === 0, "其他聊天、其他点击者或群组不能查看原文");
    await t.click("view_raw");
    check(results, edits() === 0 && t.upstream.of("telegram.answerCallbackQuery").at(-1).json.text.includes("已过期"), "旧版本消息的按钮提示已过期");
    const other = await t.post({ message: { text: "/start" } });
    check(results, other.result?.status === 200, "普通消息直接返回 200");
    await t.click(data);
    check(results, edits() === 1, "本人私聊可以查看原文");
  },

  "Discord 交互必须通过验签，只接受本人私信": async (results) => {
    const t = await setupDiscord();
    const body = JSON.stringify({ type: 1 });
    const signature = await t.sign(body);
    const forged = await t.interact(body, "0".repeat(128));
    const tampered = await t.interact(JSON.stringify({ type: 1, x: 1 }), signature);
    const valid = await t.interact(body, signature);
    check(results, forged.result?.status === 401 && tampered.result?.status === 401, "无效签名或改动过的请求体返回 401");
    check(results, valid.result?.status === 200 && (await valid.result.json()).type === 1, "有效签名的 PING 返回 type 1");
    await t.deliver();
    const replies = [
      await t.click("raw:1:g1", { user: { id: "43" } }),
      await t.click("raw:1:g1", { guild_id: "7", user: undefined, member: { user: { id: "42" } } }),
      await t.click("raw:1:g1", { guild_id: "7" }),
      await t.click("view_raw")
    ];
    check(
      results,
      replies.every(({ type, data }) => type === 4 && data.flags === 64 && data.content.includes("已过期")),
      "他人、服务器内的点击和旧版本按钮只收到本人可见的提示"
    );
  },

  "Discord 按钮：原文直接随应答显示，删除先处理 Gmail": async (results) => {
    const t = await setupDiscord();
    await t.deliver();
    const [raw, trash] = t.sends()[0].json.components[0].components;
    check(results, raw.label === "原文" && trash.label === "🗑 删邮件+消息", "摘要带两个按钮");
    check(results, t.sends()[0].json.content === "" && t.sends()[0].json.embeds[0].description === "测试摘要", "摘要显示在卡片中");
    const original = await t.click(raw.custom_id);
    check(results, original.type === 7 && original.data.embeds[0].description.includes("这是一封测试邮件"), "点「原文」一次往返显示正文");
    check(results, original.data.content === "" && original.data.components[0].components[0].label === "返回摘要", "原文替换摘要，按钮变为「返回摘要」");
    const deleted = await t.click(trash.custom_id);
    const order = t.upstream.calls.map((call) => (call.path.endsWith("/trash") ? "trash" : call.method));
    check(results, deleted.type === 6 && order.indexOf("trash") < order.indexOf("DELETE"), "移入垃圾箱成功后才删除消息");
  },

  "Discord「返回摘要」：按钮显示生成中，直到摘要替换原文": async (results) => {
    const t = await setupDiscord();
    await t.deliver();
    const { type, data } = await t.click("sum:1:g1:me@example.test");
    const [pending, trash] = data.components[0].components;
    const [edit] = t.edits();
    check(results, type === 7 && pending.label === "⏳ 摘要生成中…" && pending.disabled === true, "应答立即把按钮改为不可点击的生成中");
    check(results, Object.keys(data).join() === "components" && trash.custom_id.startsWith("del:"), "应答只更新按钮，原文和删除按钮保留");
    check(results, t.upstream.count("ai") === 2, "重新请求 AI");
    check(results, edit?.path === "/api/v10/channels/2/messages/1" && edit.json.embeds[0].description === "测试摘要", "摘要写回原消息");
    check(results, edit?.json.content === "" && edit.json.components[0].components[0].label === "原文", "同一次编辑恢复「原文」按钮");
    check(results, t.sends().length === 1, "不另发消息");
  },

  "Discord「返回摘要」失败：消息始终恢复可点击的按钮": async (results) => {
    for (const [label, broken, expected] of [
      ["AI 失败", { ai: () => json({}, 400) }, "AI 摘要失败"],
      ["Gmail 失败", { "gmail.api": () => json({ error: { status: "UNAVAILABLE" } }, 503) }, "重新生成摘要失败（UNAVAILABLE）"]
    ]) {
      const routes = {};
      const t = await setupDiscord({ routes });
      await t.deliver();
      Object.assign(routes, broken);
      await t.click("sum:1:g1");
      const edit = t.edits().at(-1)?.json;
      const text = edit?.embeds[0].description;
      check(results, text?.includes(expected) && text.includes("请稍后重试"), `${label}：显示原因`);
      check(results, edit?.components[0].components[0].disabled === false, `${label}：按钮可点击`);
    }

    const routes = {};
    const t = await setupDiscord({ routes });
    await t.deliver();
    routes.discord = (call) => (call.method === "PATCH" ? json({}, 500) : undefined);
    await t.click("sum:1:g1");
    delete routes.discord;
    await t.later();
    check(results, t.edits().length === 2 && t.edits()[1].json.embeds[0].description === "测试摘要", "写回失败：稍后重试并恢复");
    check(results, t.upstream.count("ai") === 2, "写回重试不再请求 AI");

    routes.discord = (call) => (call.method === "PATCH" ? json({}, 404) : undefined);
    await t.click("sum:1:g1");
    check(results, t.queue.delayed.length === 0, "消息已被本人删除时不再重试");
  },

  "Discord 3 秒应答：Gmail 较慢时先应答，再补上结果": async (results) => {
    const routes = {};
    const t = await setupDiscord({ routes });
    await t.deliver();
    let failing = false;
    routes["gmail.api"] = async () => {
      await new Promise((done) => setTimeout(done, 20000));
      return failing ? json({ error: { status: "UNAVAILABLE" } }, 503) : undefined;
    };
    let ack;
    const delays = await withFastTimers(async () => {
      ack = await t.click("raw:1:g1");
    });
    check(results, delays.includes(2000) && ack.type === 6, "等待 2 秒后先应答");
    check(
      results,
      t.edits()[0]?.path.endsWith("/messages/@original") && t.edits()[0].json.embeds[0].description.includes("这是一封测试邮件"),
      "读到后把原文写入消息"
    );
    failing = true;
    await withFastTimers(async () => {
      ack = await t.click("del:1:g1");
    });
    const followup = t.upstream.of("discord").find((call) => call.path === "/api/v10/webhooks/99/interaction-token");
    check(results, ack.type === 6 && followup?.json.flags === 64 && followup.json.content.includes("操作失败"), "失败时补发只有本人可见的提示");
    check(results, !t.upstream.calls.some((call) => call.method === "DELETE"), "Gmail 失败时不删除消息");
  },

  "Discord 私信频道在生成摘要期间查好": async (results) => {
    let lookups;
    const t = await setupDiscord({
      routes: {
        ai: async () => {
          await new Promise((done) => setTimeout(done, 50));
          lookups = t.upstream.calls.filter((call) => call.path.endsWith("/users/@me/channels")).length;
        }
      }
    });
    await t.deliver();
    check(results, lookups === 1, "摘要返回前已查询私信频道");
    check(results, t.upstream.calls.filter((call) => call.path.endsWith("/users/@me/channels")).length === 1, "发送时不再查询");
    await t.deliver(buildMessage({ raw: buildRaw({ messageId: "<msg-2@sender.test>" }) }));
    check(results, t.upstream.calls.filter((call) => call.path.endsWith("/users/@me/channels")).length === 1, "后续邮件沿用");

    const routes = { discord: (call) => (call.path.endsWith("/users/@me/channels") ? json({}, 503) : undefined) };
    const failing = await setupDiscord({ routes });
    await failing.deliver();
    delete routes.discord;
    await failing.later();
    check(results, failing.sends().length === 1 && failing.upstream.count("ai") === 1, "查询失败时摘要照常生成，稍后只重试发送");
  },

  "切换通知渠道：新通知发往新渠道，旧渠道的按钮照常可用": async (results) => {
    const t = await setupTelegram({ env: { DISCORD_BOT_TOKEN: "bot", DISCORD_USER_ID: "42" } });
    await t.deliver();
    t.env.NOTIFICATION_PROVIDER = "discord";
    await t.click("sum:1:g1");
    check(results, t.upstream.count("telegram.editMessageText") === 1, "Telegram 消息上的「返回摘要」改写 Telegram 消息");
    await t.deliver(buildMessage({ raw: buildRaw({ messageId: "<msg-2@sender.test>" }) }));
    check(
      results,
      t.upstream.count("telegram.sendMessage") === 1 && t.upstream.of("discord").some((call) => call.path.endsWith("/messages")),
      "新邮件通知到 Discord"
    );
    t.env.NOTIFICATION_PROVIDER = "unknown";
    await t.deliver(buildMessage({ raw: buildRaw({ messageId: "<msg-3@sender.test>" }) }));
    check(results, t.upstream.count("gmail.insert") === 3 && t.queue.delayed.length === 1, "配置无效时原件照常备份，通知留在队列");
    t.env.NOTIFICATION_PROVIDER = "telegram";
    await t.later();
    check(results, t.upstream.count("telegram.sendMessage") === 2, "改正配置后补上通知");
  },

  "Gmail 直收：推送只入队，逐封读取；单封失败只重试这一封": async (results) => {
    const t = await setupDirect();
    for (const id of ["m1", "m2"]) t.upstream.gmail.add(id, buildRaw({ messageId: `<${id}@sender.test>` }), DIRECT_MAIL);
    t.routes["gmail.api"] = (call) =>
      call.path.endsWith("/history")
        ? json({ history: [{ messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] }], historyId: "120" })
        : call.path.endsWith("/m2") ? json({}, 500) : undefined;
    const rejected = await t.push("wrong");
    check(results, rejected.result?.status === 401, "推送 token 不匹配返回 401");
    const first = await t.push();
    check(results, first.result?.status === 200, "推送入口返回 200");
    check(results, t.kv.store.get("gmail-direct:cursor") === "120", "同步位置随推送前进");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "正常的一封立即通知，不受失败的一封影响");
    const [button] = t.buttons(t.upstream.of("telegram.sendMessage")[0]);
    await t.click(button.callback_data);
    check(results, t.upstream.of("telegram.editMessageText")[0].json.text.includes("收件人: me@gmail.test"), "收件地址取 Delivered-To");
    await t.push();
    check(results, t.upstream.count("telegram.sendMessage") === 1, "重复推送不重复通知");
    const { "gmail.api": route } = t.routes;
    t.routes["gmail.api"] = (call) => (call.path.endsWith("/history") ? route(call) : undefined);
    await t.later();
    check(results, t.upstream.count("telegram.sendMessage") === 2, "失败的一封恢复后补上通知");
    check(
      results,
      t.upstream.of("gmail.api").every((call) => call.method === "GET") && t.upstream.count("gmail.insert") === 0,
      "直收链路只调用 Gmail 读取接口"
    );
    t.queue.fail = true;
    const failed = await t.push();
    check(results, failed.result?.status === 500, "入队失败时返回 500，由 Pub/Sub 重投");
  },

  "Gmail 直收：垃圾邮件、垃圾箱中的邮件和本项目的兜底邮件不通知": async (results) => {
    const t = await setupDirect();
    const ids = ["spam", "trash", "copy"];
    t.upstream.gmail.add("spam", buildRaw(), { ...DIRECT_MAIL, labelIds: ["SPAM"] });
    t.upstream.gmail.add("trash", buildRaw(), { ...DIRECT_MAIL, labelIds: ["TRASH"] });
    t.upstream.gmail.add("copy", buildRaw(), { headers: [{ name: "X-Processing-Id", value: FORGED_PROCESSING_ID }] });
    t.routes["gmail.api"] = (call) =>
      call.path.endsWith("/history")
        ? json({ history: ids.map((id) => ({ messagesAdded: [{ message: { id } }] })), historyId: "120" })
        : undefined;
    await t.push();
    check(results, t.upstream.count("ai") === 0 && t.upstream.count("telegram.sendMessage") === 0, "都不请求 AI、不通知");
    check(results, t.queue.delayed.length === 0, "不留下重试任务");
  },

  "Gmail 直收：同步位置过期时重置并告警": async (results) => {
    const t = await setupDirect();
    t.routes["gmail.api"] = (call) =>
      call.path.endsWith("/history") ? json({}, 404) : call.path.endsWith("/profile") ? json({ historyId: "500" }) : undefined;
    await t.push();
    check(results, t.kv.store.get("gmail-direct:cursor") === "500", "从当前位置重新开始");
    check(results, t.upstream.of("telegram.sendMessage")[0]?.json.text.includes("同步位置已过期（账号 1）"), "发出告警");
  },

  "Gmail 直收第 2 个账号：键带编号，按钮在该账号执行": async (results) => {
    const t = await setupDirect({ GMAIL_REFRESH_TOKEN_2: "refresh-token-2", GMAIL_DIRECT_LABEL_2: "direct" });
    await t.watch("gmail-direct:2:watch", "two@gmail.test");
    t.upstream.gmail.add("m1", buildRaw(), DIRECT_MAIL);
    t.routes["gmail.api"] = (call) =>
      call.path.endsWith("/history") ? json({ history: [{ messagesAdded: [{ message: { id: "m1" } }] }], historyId: "120" }) : undefined;
    await t.push("push-secret", "two@gmail.test");
    check(results, t.kv.store.get("gmail-direct:2:cursor") === "120" && !t.kv.store.has("gmail-direct:cursor"), "同步位置写入带编号的键");
    const [, trash] = t.buttons(t.upstream.of("telegram.sendMessage")[0]);
    check(results, trash.callback_data === "del:2:m1", "按钮带账号编号");
    await t.click(trash.callback_data);
    const call = t.upstream.of("gmail.api").find(({ path }) => path.endsWith("/trash"));
    check(results, call?.authorization === "Bearer access:refresh-token-2", "在该账号中移入垃圾箱");
    await t.deliver();
    check(results, t.upstream.of("gmail.insert")[0]?.authorization === "Bearer access:refresh-token", "域名邮件主备份只写入账号 1");
    const unknown = await t.push("push-secret", "other@gmail.test");
    check(results, unknown.result?.status === 404, "未监听的邮箱返回 404");
  },

  "每天的定时任务：逐个账号续期监听并同步，单个账号失败只告警": async (results) => {
    const t = await setupDirect({ GMAIL_REFRESH_TOKEN_2: "refresh-token-2", GMAIL_DIRECT_LABEL_2: "missing" });
    await t.watch("gmail-direct:2:watch", "two@gmail.test");
    const synced = [];
    t.routes["gmail.api"] = (call) => {
      if (call.path.endsWith("/labels")) return json({ labels: [{ id: "Label_9", name: "direct" }] });
      if (call.path.endsWith("/profile")) return json({ emailAddress: "new@gmail.test", historyId: "300" });
      if (call.path.endsWith("/watch")) return json({ historyId: "300", expiration: "1" });
      if (call.path.endsWith("/history")) {
        synced.push(call.authorization);
        return json({ historyId: "310" });
      }
    };
    await t.cron();
    check(results, JSON.parse(t.kv.store.get("gmail-direct:watch")).labelId === "Label_9", "账号 1 的监听已续期");
    const alerts = t.upstream.of("telegram.sendMessage");
    check(results, alerts.length === 1 && /续期失败（账号 2）[\s\S]*gmail_direct_label_not_found/.test(alerts[0].json.text), "账号 2 续期失败并说明原因");
    check(results, synced.join() === "Bearer access:refresh-token,Bearer access:refresh-token-2", "两个账号都同步一次");

    const manual = (token) => t.request(`/gmail/watch?token=${token}`, { method: "POST" });
    check(results, (await manual("wrong")).result?.status === 401, "手动续期需要正确的 token");
    check(results, (await manual("push-secret")).result?.status === 200 && synced.length === 4, "手动续期与定时任务相同");

    const domainOnly = await setupTelegram();
    await domainOnly.cron();
    check(results, domainOnly.upstream.calls.length === 0 && domainOnly.kv.reads === 0, "未启用直收时定时任务不做任何事");
  }
};

const logs = [];
console.log = (...args) => logs.push(args.join(" "));
console.error = (...args) => logs.push(args.join(" "));
console.warn = console.error;
const print = (line) => process.stdout.write(`${line}\n`);

const bundleHash = createHash("sha256").update(await readFile(bundlePath)).digest("hex");
const report = { bundle_sha256: bundleHash, scenarios: [] };
for (const [name, scenario] of Object.entries(scenarios)) {
  const results = [];
  logs.length = 0;
  try {
    await scenario(results);
  } catch (error) {
    results.push({ ok: false, message: `场景执行异常：${error?.stack ?? error}` });
  }
  const ok = results.length > 0 && results.every((result) => result.ok);
  report.scenarios.push({ name, ok, checks: results });
  print(`${ok ? "✓" : "✗"} ${name}`);
  for (const result of results.filter((item) => !item.ok)) print(`    ✗ ${result.message}`);
  if (!ok && process.env.E2E_VERBOSE) for (const line of logs) print(`    | ${line}`);
}
await mkdir(dirname(reportPath), { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
const failed = report.scenarios.filter((scenario) => !scenario.ok).length;
print(`${report.scenarios.length - failed}/${report.scenarios.length} 个场景通过，报告：${reportPath}`);
process.exitCode = failed > 0 ? 1 : 0;
