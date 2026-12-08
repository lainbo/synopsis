import type { Context, MiddlewareHandler } from "hono";
import { enqueue } from "../jobs/queue";
import { base64UrlDecode } from "../services/base64url";
import {
  findGmailDirectAccount,
  getGmailDirectConfig,
  maintainGmailDirect
} from "../services/gmail-direct";
import type { Env } from "../types";
import { logInfo } from "../utils/logging";

type AppContext = Context<{ Bindings: Env }>;

// 未启用直收时返回 404，token 不匹配返回 401。
export const requireGmailDirect: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  if (!getGmailDirectConfig(c.env)) {
    return c.notFound();
  }

  const secret = c.env.GMAIL_DIRECT_PUSH_SECRET?.trim();

  if (!secret || c.req.query("token") !== secret) {
    return new Response("Unauthorized", { status: 401 });
  }

  return next();
};

// 推送内容只用来确定账号，读取新增邮件由队列完成。
export async function gmailPushHandler(c: AppContext): Promise<Response> {
  const emailAddress = await readPushEmailAddress(c);
  const account = emailAddress && await findGmailDirectAccount(c.env, emailAddress);

  // 监听记录中没有该邮箱地址时返回 404，Pub/Sub 按订阅设置重投。
  if (!account) {
    logInfo("gmail_direct_push_unmatched");
    return c.notFound();
  }

  await enqueue(c.env, { type: "gmail_sync", account });

  return c.json({ ok: true });
}

// 部署或新增账号后手动建立监听，不必等到每天的定时任务。
export async function gmailWatchHandler(c: AppContext): Promise<Response> {
  await maintainGmailDirect(c.env);

  return c.json({ ok: true });
}

// Pub/Sub 推送体的 message.data 是 Gmail 通知的 base64 编码，emailAddress 为发生变化的邮箱。
async function readPushEmailAddress(c: AppContext): Promise<string | undefined> {
  try {
    const { message } = await c.req.json<{ message?: { data?: string } }>();
    const { emailAddress } = JSON.parse(
      new TextDecoder().decode(base64UrlDecode(message?.data ?? ""))
    ) as { emailAddress?: unknown };

    return typeof emailAddress === "string" ? emailAddress : undefined;
  } catch {
    return undefined;
  }
}
