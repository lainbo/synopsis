import type { MessageTarget, Notification } from "../channels/channel";
import type { SummaryMailInput } from "../services/email-summary";
import type { MailRef } from "../services/gmail-mail";
import type { Env } from "../types";

export type Job =
  // 读取 Gmail 中的邮件并发出摘要；带 replace 时重新生成摘要，改写原消息。
  | { type: "mail"; ref: MailRef; replace?: MessageTarget }
  // 写入 Gmail 失败、原件走了兜底的邮件，摘要所需的内容随任务携带。
  | { type: "fallback_mail"; key: string; mail: SummaryMailInput; gmailReason: string }
  // 发送已经生成好的通知。
  | { type: "notify"; notification: Notification }
  // 读取 Gmail 直收账号的新增邮件。
  | { type: "gmail_sync"; account: string };

const RETRY_BASE_SECONDS = 30;
const RETRY_MAX_SECONDS = 60 * 60;

export async function enqueue(env: Env, job: Job, delaySeconds = 0): Promise<void> {
  // v8 编码每个字符最多 2 字节，4 万字的摘要输入低于队列单条 128 KB 的上限。
  await env.MAIL_QUEUE.send(job, { contentType: "v8", delaySeconds });
}

export function enqueueAlert(env: Env, lines: string[]): Promise<void> {
  return enqueue(env, {
    type: "notify",
    notification: { key: crypto.randomUUID(), text: lines.join("\n") }
  });
}

// 失败后等待 30 秒重试，此后每次加倍，最长 1 小时；重试次数和保留时间由队列设置决定。
export function retryDelaySeconds(attempts: number): number {
  return Math.min(RETRY_BASE_SECONDS * 2 ** (attempts - 1), RETRY_MAX_SECONDS);
}
