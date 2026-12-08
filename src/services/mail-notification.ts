import type { MessageTarget, Notification } from "../channels/channel";
import { channels, getActiveChannel } from "../channels/registry";
import { enqueue, enqueueAlert, retryDelaySeconds } from "../jobs/queue";
import { getRequiredEnv } from "./config";
import { buildSummaryInput } from "./email-readable-text";
import { generateEmailSummary, type SummaryMailInput, type SummaryResult } from "./email-summary";
import { readGmailMail, type GmailMail, type MailRef } from "./gmail-mail";
import { findHeader } from "./mime-parser";
import { isProcessingId } from "./processing-id";
import { formatSummaryFailure, withPrivacyRouteNotice } from "./summary-error-text";
import type { Env } from "../types";
import { getErrorReason } from "../utils/error-reason";
import { logError, logInfo } from "../utils/logging";

const FIRST_FAILURE_HINT = "原件已完成备份，完整内容请查看邮箱。";
const RETRY_HINT = "请稍后重试。";
const GMAIL_AUTH_EXPIRED_REASONS = new Set(["invalid_grant", "gmail_401_after_refresh"]);

export async function processMail(env: Env, ref: MailRef, replace?: MessageTarget): Promise<void> {
  const key = `${ref.account}:${ref.id}`;

  if (replace) {
    await notify(env, { key, ref, replace, text: await regenerateSummaryText(env, ref) });
    return;
  }

  const mail = await readNewMail(env, ref);

  if (mail) {
    await summarizeAndNotify(env, buildSummaryInput(mail.email), { key, ref });
  }
}

export async function processFallbackMail(
  env: Env,
  { key, mail, gmailReason }: { key: string; mail: SummaryMailInput; gmailReason: string }
): Promise<void> {
  await summarizeAndNotify(env, mail, { key }, [
    `⚠️ 写入 Gmail 失败（${gmailReason}），原件已发到备用邮箱。`,
    ...(GMAIL_AUTH_EXPIRED_REASONS.has(gmailReason)
      ? ["Gmail 授权已失效，请重新生成 refresh_token 并更新 Cloudflare Secret。"]
      : [])
  ].join("\n"));
}

// 发到 replace 指定的消息，或发给当前渠道。
export async function deliver(env: Env, notification: Notification): Promise<void> {
  const { replace } = notification;

  await (replace
    ? channels[replace.channel].edit(env, replace, notification)
    : getActiveChannel(env).send(env, notification));
}

// 发送失败时只把成品放回队列，重试不再读取邮件或请求 AI。
async function notify(env: Env, notification: Notification): Promise<void> {
  try {
    await deliver(env, notification);
  } catch (error) {
    logError("notification_failed", error, { key: notification.key });
    await enqueue(env, { type: "notify", notification }, retryDelaySeconds(1));
  }
}

async function summarizeAndNotify(
  env: Env,
  mail: SummaryMailInput,
  target: Pick<Notification, "key" | "ref">,
  notice?: string
): Promise<void> {
  const [summary] = await Promise.all([generateEmailSummary(env, mail), warmUpChannel(env)]);
  const text = formatSummary(summary, FIRST_FAILURE_HINT, notice);

  await notify(env, { ...target, text });

  if (summary.ok && summary.primaryFailureReason) {
    await enqueueAlert(env, [
      "AI 摘要已切换备用模型",
      "",
      `主模型: ${getRequiredEnv(env, "OPENROUTER_MODEL")}`,
      `备用模型: ${summary.model}`,
      `原因: ${summary.primaryFailureReason}`,
      "原件备份不受影响。"
    ]).catch((error) => {
      logError("fallback_model_alert_failed", error);
    });
  }
}

// 准备失败留到发送时处理。
async function warmUpChannel(env: Env): Promise<void> {
  try {
    await getActiveChannel(env).warmUp?.(env);
  } catch (error) {
    logError("channel_warm_up_failed", error);
  }
}

async function regenerateSummaryText(env: Env, ref: MailRef): Promise<string> {
  try {
    const mail = buildSummaryInput((await readGmailMail(env, ref)).email);
    const summary = await generateEmailSummary(env, mail);
    // 超大或解析失败的邮件重试也得不到摘要，沿用首次通知的说明。
    return formatSummary(summary, mail.skippedReason ? FIRST_FAILURE_HINT : RETRY_HINT);
  } catch (error) {
    logError("summary_regenerate_failed", error, { gmail_message_id: ref.id });
    return `重新生成摘要失败（${getErrorReason(error)}），${RETRY_HINT}`;
  }
}

function formatSummary(summary: SummaryResult, failureHint: string, notice?: string): string {
  const { privacyDowngraded } = summary;
  const text = summary.ok
    ? summary.summary
    : `${formatSummaryFailure(summary.reason, { detail: summary.detail, privacyDowngraded })}，${failureHint}`;

  return withPrivacyRouteNotice(notice ? `${text}\n\n${notice}` : text, privacyDowngraded);
}

async function readNewMail(env: Env, ref: MailRef): Promise<GmailMail | null> {
  const mail = await readGmailMail(env, ref);
  // 垃圾邮件和被其他过滤器直接删除的邮件不通知；
  // 带 X-Processing-Id 的是本项目发往 Gmail 的兜底邮件，原邮件已经通知过。
  const reason =
    mail.labelIds.find((id) => id === "SPAM" || id === "TRASH")?.toLowerCase() ??
    (isProcessingId(findHeader(mail.headers, "x-processing-id") ?? null) ? "fallback_copy" : undefined);

  if (reason) {
    logInfo("mail_skipped", { gmail_message_id: ref.id, reason });
    return null;
  }

  return mail;
}
