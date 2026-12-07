// 端到端检查：加载 `pnpm build` 产出的 Worker 包，从 email / fetch / scheduled 入口跑完整流程。
// KV、发信绑定和 Gmail、Telegram、Discord、AI 接口由本脚本模拟，记录每次外部调用并断言可靠性约束。
// 结果写入 dist/e2e-report.json：同一份构建产物重复运行得到相同内容。
import { createHash, webcrypto } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const bundlePath = resolve(process.argv[2] ?? "dist/index.js");
const reportPath = resolve(process.argv[3] ?? "dist/e2e-report.json");
const bundleUrl = pathToFileURL(bundlePath).href;
const RAW_ID = "v1:" + "a".repeat(64);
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
    failPut: undefined,
    async get(key, options) {
      const entry = store.get(key);
      if (entry === undefined) return null;
      return (typeof options === "string" ? options : options?.type) === "json"
        ? JSON.parse(entry)
        : entry;
    },
    async put(key, value, options) {
      const error = kv.failPut?.(key, options);
      if (error) throw error;
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "" } = {}) {
      const keys = [...store.keys()].filter((name) => name.startsWith(prefix)).sort();
      return { keys: keys.map((name) => ({ name })), list_complete: true, cursor: "" };
    },
    keys(prefix) {
      return [...store.keys()].filter((name) => name.startsWith(prefix));
    },
    json(key) {
      return store.has(key) ? JSON.parse(store.get(key)) : undefined;
    }
  };
  return kv;
}

function classify(url) {
  if (url.host === "oauth2.googleapis.com") return "gmail.token";
  if (url.host === "gmail.googleapis.com") {
    return url.pathname.startsWith("/upload/") ? "gmail.insert" : "gmail.api";
  }
  if (url.host === "api.telegram.org") return `telegram.${url.pathname.split("/").pop()}`;
  if (url.host === "discord.com") return "discord";
  if (url.host === "api.openai.com") return "ai";
  return "unexpected";
}

const DEFAULT_ROUTES = {
  "gmail.token": () => json({ access_token: "access-token", expires_in: 3600 }),
  "gmail.insert": () => json({ id: "gmail-message-1", threadId: "thread-1" }),
  "gmail.api": () => json({}),
  ai: () =>
    json({
      model: "test-model",
      choices: [{ message: { content: "测试摘要" }, finish_reason: "stop" }]
    }),
  discord: () => json({ id: "1", channel_id: "2" }),
  unexpected: () => json({ error: "unexpected" }, 599)
};

function createUpstream(routes) {
  const calls = [];
  let telegramMessageId = 1000;

  async function fetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const kind = classify(url);
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
    const text = new TextDecoder().decode(body);
    const call = {
      kind,
      method: request.method,
      path: url.pathname,
      search: url.search,
      contentType: request.headers.get("content-type") ?? "",
      authorization: request.headers.get("authorization") ?? "",
      text
    };
    calls.push(call);
    const route = routes[kind] ?? DEFAULT_ROUTES[kind];
    if (route) return route(call, calls);
    if (kind.startsWith("telegram.")) {
      return json({ ok: true, result: { message_id: ++telegramMessageId } });
    }
    return DEFAULT_ROUTES.unexpected();
  }

  return {
    fetch,
    calls,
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
      sent.push(message);
      if (binding.fail) throw new Error("send failed");
      return { messageId: `fallback-${sent.length}` };
    }
  };
  return binding;
}

function buildRaw({ messageId = "<msg-1@sender.test>", to = "me@example.test", subject = "Test mail" } = {}) {
  const lines = [
    "From: Sender <sender@sender.test>",
    `To: ${to}`,
    `Subject: ${subject}`,
    "Date: Mon, 30 Nov 2026 10:00:00 +0800",
    ...(messageId ? [`Message-ID: ${messageId}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "你好，这是一封测试邮件。验证码 123456。",
    ""
  ];
  return new TextEncoder().encode(lines.join("\r\n"));
}

function buildMessage({ raw = buildRaw(), from = "sender@sender.test", to = "me@example.test", headers = {} } = {}) {
  const parsedHeaders = new Headers(headers);
  const text = new TextDecoder().decode(raw);
  for (const line of text.split("\r\n\r\n")[0].split("\r\n")) {
    const index = line.indexOf(":");
    if (index > 0 && !parsedHeaders.has(line.slice(0, index))) {
      parsedHeaders.set(line.slice(0, index), line.slice(index + 1).trim());
    }
  }
  return {
    from,
    to,
    headers: parsedHeaders,
    raw: new Blob([raw]).stream(),
    rawSize: raw.byteLength,
    setReject() {},
    forward: async () => {},
    reply: async () => {}
  };
}

async function setup({ routes = {}, env: envOverrides = {} } = {}) {
  const worker = (await import(`${bundleUrl}?instance=${++instance}`)).default;
  const kv = createKv();
  const upstream = createUpstream(routes);
  const email = createEmailBinding();
  const env = { ...BASE_ENV, MAIL_KV: kv, EMAIL: email, ...envOverrides };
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

  return {
    kv,
    upstream,
    email,
    env,
    deliver: (message = buildMessage()) => run((ctx) => worker.email(message, env, ctx)),
    cron: (scheduledTime = Date.now()) =>
      run((ctx) => worker.scheduled({ scheduledTime, cron: "*/5 * * * *" }, env, ctx)),
    request: (path, init) => run((ctx) => worker.fetch(new Request(`https://worker.test${path}`, init), env, ctx))
  };
}

async function setupDiscord(routes = {}) {
  const keys = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
  const t = await setup({
    routes,
    env: { NOTIFICATION_PROVIDER: "discord", DISCORD_PUBLIC_KEY: publicKey, DISCORD_BOT_TOKEN: "bot", DISCORD_USER_ID: "42" }
  });
  const timestamp = "1700000000";

  return {
    ...t,
    sign: async (body) =>
      Buffer.from(
        await webcrypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(timestamp + body))
      ).toString("hex"),
    interact: (body, signature) =>
      t.request("/discord/interactions", {
        method: "POST",
        headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
        body
      })
  };
}

async function clickBackSummary(t) {
  const mapping = t.kv.json(t.kv.keys("msgmap:discord:")[0]);
  const body = JSON.stringify({
    type: 3,
    application_id: "99",
    token: "interaction-token",
    channel_id: mapping.channelId,
    user: { id: "42" },
    message: { id: mapping.messageId },
    data: { custom_id: "back_summary" }
  });
  const { result } = await t.interact(body, await t.sign(body));
  const edits = t.upstream.of("discord").filter((call) => call.method === "PATCH");

  return { reply: await result.json(), edits: edits.map((call) => JSON.parse(call.text)) };
}

function processingStates(kv) {
  return kv.keys("processing:").map((key) => kv.json(key));
}

function check(results, condition, message) {
  results.push({ ok: Boolean(condition), message });
}

const scenarios = {
  "Gmail 写入成功：原件经 multipart 上传一次，后台发出摘要通知": async (results) => {
    const t = await setup();
    const raw = buildRaw();
    const { error } = await t.deliver(buildMessage({ raw }));
    const [insert] = t.upstream.of("gmail.insert");
    const [state] = processingStates(t.kv);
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
    check(results, state?.backup_done === true && state.backup_provider === "gmail", "状态记录 Gmail 备份完成");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "发送一条 Telegram 摘要");
    check(results, state?.telegram_done === true, "状态记录通知完成");
    check(results, t.kv.keys("email:").length === 1 && t.kv.keys("msgmap:").length === 1, "保存正文缓存和消息映射");
  },

  "摘要和通知失败不影响已完成的备份，且不在邮件处理内重试 Telegram": async (results) => {
    const t = await setup({
      routes: {
        ai: () => json({ error: { message: "bad request" } }, 400),
        "telegram.sendMessage": () => json({ ok: false }, 500)
      }
    });
    const { error } = await t.deliver();
    const [state] = processingStates(t.kv);
    check(results, !error, "邮件处理不抛错，Email Routing 不会重投");
    check(results, t.upstream.count("gmail.insert") === 1, "Gmail insert 调用一次");
    check(results, state?.backup_done === true, "备份状态保持完成");
    check(results, state?.telegram_done === false, "通知未完成，留给 Cron 补偿");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "Telegram 失败后不在本次处理内循环重试");
    check(results, typeof state?.telegram_next_retry_at === "string", "记录下一次补偿时间");
  },

  "已备份的邮件重投时不重复写 Gmail 或兜底": async (results) => {
    const t = await setup();
    await t.deliver();
    const { error } = await t.deliver();
    check(results, !error, "重投不抛错");
    check(results, t.upstream.count("gmail.insert") === 1, "Gmail insert 只调用一次");
    check(results, t.email.sent.length === 0, "不发送兜底邮件");
    check(results, t.upstream.count("telegram.sendMessage") === 1, "摘要只发送一次");
  },

  "Gmail 失败、兜底成功：附带原件、不抛错并发出兜底告警": async (results) => {
    const t = await setup({ routes: { "gmail.insert": () => json({ error: { status: "UNAVAILABLE" } }, 503) } });
    const raw = buildRaw();
    const { error } = await t.deliver(buildMessage({ raw }));
    const [sent] = t.email.sent;
    const attachment = sent?.attachments?.[0];
    const [state] = processingStates(t.kv);
    check(results, !error, "兜底成功时不抛错");
    check(results, t.email.sent.length === 1, "发送一封兜底邮件");
    check(
      results,
      attachment?.filename === "original.eml" &&
        attachment.type === "message/rfc822" &&
        attachment.content instanceof ArrayBuffer &&
        Buffer.from(attachment.content).equals(Buffer.from(raw)),
      "兜底邮件附带 original.eml，内容为原始字节的 ArrayBuffer"
    );
    check(results, /^v1:[0-9a-f]{64}$/.test(sent?.headers?.["X-Processing-Id"] ?? ""), "兜底邮件带 X-Processing-Id");
    check(results, state?.backup_done === true && state.backup_provider === "cloudflare_email", "状态记录兜底备份完成");
    check(results, state?.fallback_alert_done === true, "发出 Gmail 兜底告警");
    check(results, state?.telegram_done === true, "摘要通知照常发送");
  },

  "全部备份失败：记录错误链、发出严重告警并抛错": async (results) => {
    const t = await setup({ routes: { "gmail.insert": () => json({}, 500) } });
    t.email.fail = true;
    const { error } = await t.deliver();
    const [state] = processingStates(t.kv);
    check(results, Boolean(error), "抛错让 Email Routing 重投");
    check(results, state?.backup_done === false, "备份状态未完成");
    check(
      results,
      /gmail_failed:/.test(state?.backup_error_chain ?? "") &&
        /cloudflare_email_failed:/.test(state?.backup_error_chain ?? ""),
      "记录两家供应商的错误链"
    );
    check(results, state?.critical_backup_alert_done === true, "发出严重备份告警");
    check(results, t.upstream.count("ai") === 0, "备份失败时不请求摘要");
  },

  "全部备份失败后重投成功：Cron 不再补发严重告警": async (results) => {
    let gmailUp = false;
    const t = await setup({
      routes: {
        "gmail.insert": () => (gmailUp ? json({ id: "gmail-message-1" }) : json({}, 500)),
        "telegram.sendMessage": (call) =>
          call.text.includes("测试摘要") ? json({ ok: true, result: { message_id: 7 } }) : json({ ok: false }, 500)
      }
    });
    t.email.fail = true;
    await t.deliver();
    gmailUp = true;
    t.email.fail = false;
    await t.deliver();
    const alertsBefore = t.upstream.count("telegram.sendMessage");
    await t.cron(Date.now() + 60 * 60 * 1000);
    const [state] = processingStates(t.kv);
    check(results, state?.backup_done === true, "重投后备份完成");
    check(results, t.upstream.count("telegram.sendMessage") === alertsBefore, "备份完成后 Cron 不补发旧的严重告警");
  },

  "兜底邮件转回本 Worker：只写 Gmail，不再兜底、不写状态、不请求 AI": async (results) => {
    for (const [label, message] of [
      ["带 X-Processing-Id", buildMessage({ headers: { "X-Processing-Id": RAW_ID } })],
      ["收件地址等于 BACKUP_EMAIL_TO", buildMessage({ to: "Backup@External.test" })]
    ]) {
      const t = await setup();
      const { error } = await t.deliver(message);
      check(results, !error, `${label}：Gmail 成功时不抛错`);
      check(results, t.upstream.count("gmail.insert") === 1, `${label}：写入 Gmail`);
      check(results, t.email.sent.length === 0, `${label}：不发送兜底邮件`);
      check(results, t.kv.keys("processing:").length === 0, `${label}：不写处理状态`);
      check(results, t.upstream.count("ai") === 0, `${label}：不请求 AI`);
      check(results, t.upstream.count("telegram.sendMessage") === 1, `${label}：发出回环告警`);
    }
    const t = await setup({ routes: { "gmail.insert": () => json({}, 500) } });
    const { error } = await t.deliver(buildMessage({ headers: { "X-Processing-Id": RAW_ID } }));
    check(results, Boolean(error), "回环副本 Gmail 失败时抛错拒收");
    check(results, t.email.sent.length === 0, "回环副本 Gmail 失败时仍不发送兜底邮件");

    // 生产中副本转回时，KV 里已有原邮件的兜底记录；副本可能是原件唯一的一份，不能丢弃。
    for (const gmailUp of [true, false]) {
      const label = gmailUp ? "真实兜底邮件转回、Gmail 已恢复" : "真实兜底邮件转回、Gmail 仍失败";
      const routes = { "gmail.insert": () => json({}, 500) };
      const t = await setup({ routes });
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

  "Gmail 成功后 KV 状态保存失败：不触发兜底": async (results) => {
    const t = await setup();
    t.kv.failPut = (key) =>
      key.startsWith("processing:") && t.upstream.count("gmail.insert") > 0
        ? new Error("KV PUT failed: 500 Internal Server Error")
        : undefined;
    const { error } = await t.deliver();
    check(results, !error, "状态保存失败不让邮件处理抛错");
    check(results, t.upstream.count("gmail.insert") === 1, "Gmail insert 调用一次");
    check(results, t.email.sent.length === 0, "不发送兜底邮件");
  },

  "KV 写入 429：等待后重试一次": async (results) => {
    const t = await setup();
    let failures = 0;
    t.kv.failPut = (key) =>
      key.startsWith("processing:") && failures++ === 0 ? new Error("KV PUT failed: 429 Too Many Requests") : undefined;
    const startedAt = Date.now();
    const { error } = await t.deliver();
    const [state] = processingStates(t.kv);
    check(results, !error, "429 重试后成功，邮件处理不抛错");
    check(results, Date.now() - startedAt >= 1000, "重试前等待约 1 秒");
    check(results, state?.backup_done === true, "状态最终写入");
  },

  "后台通知失败后由 Cron 补发，并复用已生成的摘要": async (results) => {
    let telegramUp = false;
    const t = await setup({
      routes: {
        "telegram.sendMessage": () =>
          telegramUp ? json({ ok: true, result: { message_id: 9 } }) : json({ ok: false }, 500)
      }
    });
    await t.deliver();
    telegramUp = true;
    await t.cron(Date.now() + 6 * 60 * 1000);
    const [state] = processingStates(t.kv);
    check(results, state?.telegram_done === true, "Cron 补发后通知完成");
    check(results, t.upstream.count("telegram.sendMessage") === 2, "首次失败一次，Cron 补发一次");
    check(results, t.upstream.count("ai") === 1, "补发复用缓存中的摘要，不再次请求 AI");
    check(results, t.kv.keys("cron:lock").length === 0, "Cron 结束后释放锁");
  },

  "无 Message-ID：同一原件投递到不同地址分别备份，同一投递重试复用状态": async (results) => {
    const t = await setup();
    const raw = buildRaw({ messageId: "" });
    await t.deliver(buildMessage({ raw, to: "a@example.test" }));
    await t.deliver(buildMessage({ raw, to: "b@example.test" }));
    await t.deliver(buildMessage({ raw, to: "a@example.test" }));
    check(results, t.upstream.count("gmail.insert") === 2, "两个收件地址各备份一次，重试不重复");
    check(
      results,
      t.kv.keys("processing:v2raw:").length === 2,
      "处理编号使用 v2raw 并区分收件地址"
    );
  },

  "Telegram 回调只接受本人私聊且带正确 secret 的请求": async (results) => {
    const t = await setup();
    await t.deliver();
    const mappingKey = t.kv.keys("msgmap:")[0];
    const messageId = Number(mappingKey?.split(":").pop());
    const update = (chatId, fromId, type = "private") =>
      JSON.stringify({
        callback_query: {
          id: "cb-1",
          data: "view_raw",
          from: { id: fromId },
          message: { message_id: messageId, chat: { id: chatId, type } }
        }
      });
    const post = (body, secret) =>
      t.request("/telegram/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", ...(secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}) },
        body
      });
    const missing = await post(update(42, 42));
    const wrong = await post(update(42, 42), "wrong");
    check(results, missing.result?.status === 401 && wrong.result?.status === 401, "缺少或错误 secret 返回 401");
    const edits = () => t.upstream.count("telegram.editMessageText");
    await post(update(43, 43), "webhook-secret");
    await post(update(42, 43), "webhook-secret");
    await post(update(42, 42, "group"), "webhook-secret");
    check(results, edits() === 0, "其他聊天、其他点击者或群组不能查看原文");
    await post(update(42, 42), "webhook-secret");
    check(results, edits() === 1, "本人私聊可以查看原文");
  },

  "消息已发出但映射写入失败：Cron 只修复映射，不重发": async (results) => {
    const t = await setup();
    let mappingFailures = 0;
    t.kv.failPut = (key) =>
      key.startsWith("msgmap:") && mappingFailures++ === 0 ? new Error("KV PUT failed: 500 Internal Server Error") : undefined;
    await t.deliver();
    const [pending] = processingStates(t.kv);
    check(results, pending?.telegram_done === false && typeof pending.telegram_message_id === "number", "保存已发出的消息编号");
    await t.cron(Date.now() + 6 * 60 * 1000);
    const [state] = processingStates(t.kv);
    check(results, t.upstream.count("telegram.sendMessage") === 1, "Cron 不重发摘要");
    check(results, t.kv.keys("msgmap:").length === 1 && state?.telegram_done === true, "Cron 补写映射并标记完成");
  },

  "Gmail 直收：只调用 Gmail 读取接口，单封失败时不推进同步位置": async (results) => {
    const raw = buildRaw({ messageId: "<direct-1@sender.test>", to: "me@gmail.test" });
    let secondMessageUp = false;
    const metadata = (id) => ({
      labelIds: ["INBOX", "Label_1"],
      sizeEstimate: raw.byteLength,
      payload: {
        headers: [
          { name: "From", value: "Sender <sender@sender.test>" },
          { name: "Delivered-To", value: "me@gmail.test" },
          { name: "Subject", value: `Direct ${id}` },
          { name: "Message-ID", value: `<${id}@sender.test>` }
        ]
      }
    });
    const t = await setup({
      env: { GMAIL_DIRECT_TOPIC: "projects/p/topics/t", GMAIL_DIRECT_LABEL: "direct", GMAIL_DIRECT_PUSH_SECRET: "push-secret" },
      routes: {
        "gmail.api": (call) => {
          const format = new URLSearchParams(call.search).get("format");
          if (call.path.endsWith("/history")) {
            return json({ history: [{ messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] }], historyId: "120" });
          }
          if (call.path.endsWith("/messages/m2") && !secondMessageUp) return json({}, 500);
          if (format === "metadata") return json(metadata(call.path.split("/").pop()));
          if (format === "raw") return json({ raw: Buffer.from(raw).toString("base64url") });
          return json({}, 404);
        }
      }
    });
    await t.kv.put(
      "gmail-direct:watch",
      JSON.stringify({
        topic: "projects/p/topics/t",
        label: "direct",
        labelId: "Label_1",
        emailAddress: "me@gmail.test",
        expiration: Date.now() + 7 * 24 * 60 * 60 * 1000,
        historyId: "100"
      })
    );
    const push = (token) =>
      t.request(`/gmail/push?token=${token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: { data: Buffer.from(JSON.stringify({ emailAddress: "me@gmail.test", historyId: 120 })).toString("base64") }
        })
      });
    const rejected = await push("wrong");
    check(results, rejected.result?.status === 401, "推送 token 不匹配返回 401");
    const first = await push("push-secret");
    check(results, first.result?.status === 200, "推送入口返回 200");
    check(results, t.kv.json("processing:gmail:m1")?.backup_provider === "gmail", "直收邮件状态以 Gmail 原件为备份");
    check(results, t.kv.store.get("gmail-direct:cursor") === undefined, "有邮件失败时不推进同步位置");
    secondMessageUp = true;
    await push("push-secret");
    check(results, t.kv.store.get("gmail-direct:cursor") === "120", "全部成功后推进同步位置");
    check(results, t.upstream.count("telegram.sendMessage") === 2, "两封直收邮件各通知一次，已处理的不重复");
    check(
      results,
      t.upstream.of("gmail.api").filter((call) => call.path.endsWith("/messages/m1")).length === 2,
      "已处理的直收邮件按处理编号跳过，不再读取 Gmail"
    );
    check(
      results,
      t.upstream.of("gmail.api").every((call) => call.method === "GET") && t.upstream.count("gmail.insert") === 0,
      "直收链路只调用 Gmail 读取接口"
    );
  },

  "Gmail 直收第 2 个账号：键和处理编号带编号，删除在该账号执行": async (results) => {
    const raw = buildRaw({ messageId: "<direct-2@sender.test>", to: "two@gmail.test" });
    const t = await setup({
      env: {
        GMAIL_DIRECT_TOPIC: "projects/p/topics/t",
        GMAIL_DIRECT_LABEL: "direct",
        GMAIL_DIRECT_PUSH_SECRET: "push-secret",
        GMAIL_REFRESH_TOKEN_2: "refresh-token-2",
        GMAIL_DIRECT_LABEL_2: "direct"
      },
      routes: {
        "gmail.token": (call) =>
          json({ access_token: call.text.includes("refresh-token-2") ? "access-2" : "access-1", expires_in: 3600 }),
        "gmail.api": (call) => {
          const format = new URLSearchParams(call.search).get("format");
          if (call.path.endsWith("/history")) return json({ history: [{ messagesAdded: [{ message: { id: "m1" } }] }], historyId: "120" });
          if (call.path.endsWith("/trash")) return json({});
          if (format === "minimal") return json({ labelIds: ["INBOX"] });
          if (format === "metadata") {
            return json({
              labelIds: ["INBOX", "Label_1"],
              sizeEstimate: raw.byteLength,
              payload: { headers: [{ name: "From", value: "Sender <sender@sender.test>" }, { name: "Subject", value: "Direct" }] }
            });
          }
          if (format === "raw") return json({ raw: Buffer.from(raw).toString("base64url") });
          return json({}, 404);
        }
      }
    });
    await t.kv.put(
      "gmail-direct:2:watch",
      JSON.stringify({
        topic: "projects/p/topics/t",
        label: "direct",
        labelId: "Label_1",
        emailAddress: "two@gmail.test",
        expiration: Date.now() + 7 * 24 * 60 * 60 * 1000,
        historyId: "100"
      })
    );
    await t.request("/gmail/push?token=push-secret", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: { data: Buffer.from(JSON.stringify({ emailAddress: "two@gmail.test", historyId: 120 })).toString("base64") }
      })
    });
    check(results, t.kv.store.get("gmail-direct:2:cursor") === "120" && !t.kv.store.has("gmail-direct:cursor"), "同步位置写入带编号的键");
    check(results, t.kv.json("processing:gmail:2:m1")?.gmail_account === "2", "处理编号带账号编号，状态记录账号");
    const mappingKey = t.kv.keys("msgmap:")[0];
    check(results, t.kv.json(mappingKey)?.gmailAccount === "2", "消息映射记录账号");
    await t.request("/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "webhook-secret" },
      body: JSON.stringify({
        callback_query: {
          id: "cb-1",
          data: "trash_gmail",
          from: { id: 42 },
          message: { message_id: Number(mappingKey.split(":").pop()), chat: { id: 42, type: "private" } }
        }
      })
    });
    const trash = t.upstream.of("gmail.api").find((call) => call.path.endsWith("/trash"));
    check(results, trash?.authorization === "Bearer access-2", "「删邮件+消息」在映射记录的账号中移入垃圾箱");
    await t.deliver();
    check(results, t.upstream.of("gmail.insert")[0]?.authorization === "Bearer access-1", "域名邮件主备份只写入账号 1");
  },

  "Discord 交互必须通过 Ed25519 验签": async (results) => {
    const t = await setupDiscord();
    const body = JSON.stringify({ type: 1 });
    const signature = await t.sign(body);
    const forged = await t.interact(body, "0".repeat(128));
    const tampered = await t.interact(JSON.stringify({ type: 1, x: 1 }), signature);
    const valid = await t.interact(body, signature);
    check(results, forged.result?.status === 401 && tampered.result?.status === 401, "无效签名或改动过的请求体返回 401");
    check(results, valid.result?.status === 200 && (await valid.result.json()).type === 1, "有效签名的 PING 返回 type 1");
  },

  "Discord「返回摘要」：按钮显示生成中，直到摘要替换原文": async (results) => {
    const t = await setupDiscord();
    await t.deliver();
    const { reply: { type, data }, edits: [edited] } = await clickBackSummary(t);
    const pendingButton = data?.components?.[0].components[0];
    check(results, type === 7 && pendingButton?.label === "⏳ 摘要生成中…", "应答立即把按钮改为生成中");
    check(results, pendingButton?.disabled === true, "生成中的按钮不能点击");
    check(
      results,
      data && Object.keys(data).join() === "components" && data.components[0].components[1]?.custom_id === "trash_gmail",
      "应答只更新按钮，原文和删除按钮保留"
    );
    check(
      results,
      edited?.content === "测试摘要" &&
        edited.embeds.length === 0 &&
        edited.components[0].components[0].custom_id === "view_raw",
      "摘要生成后，同一次编辑替换原文并恢复「原文」按钮"
    );
  },

  "Discord「返回摘要」超时或编辑失败：消息恢复可点击的按钮": async (results) => {
    const slowRoutes = {};
    const slow = await setupDiscord(slowRoutes);
    await slow.deliver();
    slowRoutes.ai = () => new Promise(() => {});
    const realSetTimeout = globalThis.setTimeout;
    const delays = [];
    globalThis.setTimeout = (callback, ms, ...args) => {
      delays.push(ms);
      return realSetTimeout(callback, ms / 1000, ...args);
    };
    let timedOut;
    try {
      [timedOut] = (await clickBackSummary(slow)).edits;
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    check(results, Math.max(...delays) < 30000, "在后台任务的 30 秒期限内结束等待");
    check(
      results,
      timedOut?.content.includes("生成超时") && timedOut.components[0].components[0].custom_id === "view_raw",
      "AI 迟迟不返回：显示超时说明和「原文」按钮"
    );

    let patches = 0;
    const failing = await setupDiscord({
      discord: (call) =>
        call.method === "PATCH" && ++patches === 1 ? json({}, 500) : json({ id: "1", channel_id: "2" })
    });
    await failing.deliver();
    const restored = (await clickBackSummary(failing)).edits[1];
    const button = restored?.components[0].components[0];
    check(results, restored?.embeds[0]?.description.includes("测试邮件"), "摘要写入失败：消息保留原文");
    check(results, button?.label === "返回摘要" && !button.disabled, "摘要写入失败：恢复可点击的「返回摘要」");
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
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
const failed = report.scenarios.filter((scenario) => !scenario.ok).length;
print(`${report.scenarios.length - failed}/${report.scenarios.length} 个场景通过，报告：${reportPath}`);
process.exitCode = failed > 0 ? 1 : 0;
