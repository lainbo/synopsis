import { GmailAuthError } from "./gmail-auth";
import { GmailApiError } from "./gmail-api";
import type { EmailCacheMetadata } from "./email-cache";
import type { ParsedEmailForProcessing } from "./mime-parser";
import {
  getNotificationProvider,
  gmailAccountVar,
  parseNotificationProvider,
  TELEGRAM_RETRY_DELAY_MS
} from "./config";
import {
  buildDiscordTrashRetryComponents,
  sendDiscordMessage
} from "./discord";
import {
  buildTrashRetryKeyboard,
  sendTelegramMessage,
  TelegramError
} from "./telegram";
import type { Env } from "../types";

export const GMAIL_AUTH_ALERT_KEY = "gmail:auth_alert";

const CRITICAL_ALERT_TIMEOUT_MS = 2500;
export const GMAIL_TRASH_RETRY_TEXT = "Gmail 邮件处理失败，消息已保留，请稍后重试";

export type ReliabilityAlertResult =
  | { ok: true }
  | { ok: false; reason: string };

export type TelegramTrashAlertResult =
  | { ok: true; messageId: number }
  | { ok: false; reason: string };

export type DiscordTrashAlertResult =
  | { ok: true; messageId: string; channelId: string }
  | { ok: false; reason: string };

export type GmailAuthExpiryReason = "invalid_grant" | "gmail_401_after_refresh";

interface GmailAuthAlertState {
  done?: boolean;
  reason?: GmailAuthExpiryReason;
  first_seen_at?: string;
  last_seen_at?: string;
  affected_count?: number;
  attempts?: number;
  last_attempt_at?: string;
  next_retry_at?: string;
  error?: string;
}

export function sanitizeAlertReason(value: unknown): string {
  if (typeof value !== "string") {
    return "unknown_error";
  }

  const reason = value.trim();

  if (/^~?[A-Za-z][A-Za-z0-9_.:/-]{0,95}$/.test(reason)) {
    return reason;
  }

  return "unknown_error";
}

export async function sendFallbackBackupAlert(
  env: Env,
  parsed: ParsedEmailForProcessing,
  details: {
    gmailReason: string;
  }
): Promise<ReliabilityAlertResult> {
  const text = [
    "Gmail 备份异常（已兜底）",
    "",
    `发件人: ${parsed.from || "(未知发件人)"}`,
    `收件人: ${formatRecipients(parsed.to)}`,
    `主题: ${parsed.subject || "(无主题)"}`,
    "兜底: Cloudflare Email Sending",
    `原因: ${sanitizeAlertReason(details.gmailReason)}`
  ].join("\n");

  return sendAlertText(env, text);
}

export async function sendCriticalBackupAlert(
  env: Env,
  parsed: ParsedEmailForProcessing,
  details: {
    gmailReason: string;
    cloudflareReason: string;
  }
): Promise<ReliabilityAlertResult> {
  const text = [
    "邮件备份彻底失败，Cloudflare 将重试投递",
    "",
    `发件人: ${parsed.from || "(未知发件人)"}`,
    `收件人: ${formatRecipients(parsed.to)}`,
    `主题: ${parsed.subject || "(无主题)"}`,
    "失败链路: Gmail API / Cloudflare Email Sending",
    "原因: all_backup_failed",
    `Gmail: ${sanitizeAlertReason(details.gmailReason)}`,
    `Cloudflare Email Sending: ${sanitizeAlertReason(details.cloudflareReason)}`,
    "请检查 Gmail 授权和 Cloudflare Email Sending 配置。"
  ].join("\n");

  return sendAlertText(env, text, { timeoutMs: CRITICAL_ALERT_TIMEOUT_MS });
}

export async function sendFallbackLoopbackAlert(
  env: Env,
  parsed: ParsedEmailForProcessing,
  gmailReason?: string
): Promise<ReliabilityAlertResult> {
  const text = [
    "兜底邮件被转回本 Worker",
    "",
    `主题: ${parsed.subject || "(无主题)"}`,
    gmailReason
      ? `Gmail: 写入失败（${sanitizeAlertReason(gmailReason)}），已拒收这封兜底邮件`
      : "Gmail: 已写入这封兜底邮件，原件在附件 original.eml 中",
    "发往 BACKUP_EMAIL_TO 的兜底邮件又进入了本 Worker，兜底备份可能没有保存到独立邮箱。本次未再发送兜底邮件。",
    "请将 BACKUP_EMAIL_TO 改为不会转回本域名的外部邮箱。"
  ].join("\n");

  return sendAlertText(env, text, {
    timeoutMs: gmailReason ? CRITICAL_ALERT_TIMEOUT_MS : undefined
  });
}

export async function sendAiSummaryFallbackModelAlert(
  env: Env,
  details: {
    primaryModel: string;
    fallbackModel: string;
    reason?: string;
  }
): Promise<ReliabilityAlertResult> {
  const text = [
    "AI 摘要已切换备用模型",
    "",
    `主模型: ${sanitizeAlertReason(details.primaryModel)}`,
    `备用模型: ${sanitizeAlertReason(details.fallbackModel)}`,
    `原因: ${sanitizeAlertReason(details.reason)}`,
    "原件备份不受影响。"
  ].join("\n");

  return sendAlertText(env, text);
}

export async function sendGmailDirectWatchAlert(
  env: Env,
  account: string,
  error: unknown
): Promise<ReliabilityAlertResult> {
  const providerLabel = parseNotificationProvider(env) === "discord" ? "Discord" : "Telegram";
  const text = [
    `Gmail 直收监听续期失败（账号 ${account}）`,
    "",
    `原因: ${getAlertErrorReason(error)}`,
    `现有监听到期前仍会推送；持续失败到期后，直接发到 Gmail 的邮件不再通知到 ${providerLabel}，域名邮件不受影响。`,
    `请检查 ${gmailAccountVar("GMAIL_REFRESH_TOKEN", account)} 授权、GMAIL_DIRECT_TOPIC、${gmailAccountVar("GMAIL_DIRECT_LABEL", account)} 和 Pub/Sub 主题授权。`
  ].join("\n");

  return sendAlertText(env, text);
}

export async function sendGmailDirectCursorResetAlert(
  env: Env,
  account: string
): Promise<ReliabilityAlertResult> {
  const text = [
    `Gmail 直收同步位置已过期（账号 ${account}）`,
    "",
    "已从当前位置重新开始同步，此前未通知的 Gmail 直收邮件不会补发，请在 Gmail 中查看。"
  ].join("\n");

  return sendAlertText(env, text);
}

export async function sendGmailTrashFailedAlert(
  env: Env,
  metadata: EmailCacheMetadata | undefined,
  error: unknown
): Promise<TelegramTrashAlertResult> {
  const text = [
    ...buildGmailTrashFailedHeaderLines(metadata, error),
    "Telegram 通知已删除，邮件仍在 Gmail 中。点「🗑 重试删除」再试一次，也可以到 Gmail 中手动删除。"
  ].join("\n");

  try {
    const result = await sendTelegramMessage(env, text, {
      replyMarkup: buildTrashRetryKeyboard()
    });
    return { ok: true, messageId: result.messageId };
  } catch (err) {
    return { ok: false, reason: getAlertErrorReason(err) };
  }
}

export async function sendDiscordGmailTrashFailedAlert(
  env: Env,
  metadata: EmailCacheMetadata | undefined,
  error: unknown
): Promise<DiscordTrashAlertResult> {
  const text = [
    ...buildGmailTrashFailedHeaderLines(metadata, error),
    "Discord 通知已删除，邮件仍在 Gmail 中。点「🗑 重试删除」再试一次，也可以到 Gmail 中手动删除。"
  ].join("\n");

  try {
    const result = await sendDiscordMessage(env, text, {
      components: buildDiscordTrashRetryComponents()
    });
    return { ok: true, messageId: result.messageId, channelId: result.channelId };
  } catch (err) {
    return { ok: false, reason: getAlertErrorReason(err) };
  }
}

export function classifyGmailAuthExpiryReason(
  error: unknown
): GmailAuthExpiryReason | null {
  if (error instanceof GmailAuthError && error.reason === "invalid_grant") {
    return "invalid_grant";
  }

  if (
    error instanceof GmailApiError &&
    error.reason === "gmail_401_after_refresh"
  ) {
    return "gmail_401_after_refresh";
  }

  return null;
}

export async function recordGmailAuthAlert(
  env: Env,
  reason: GmailAuthExpiryReason
): Promise<void> {
  const existing = await loadGmailAuthAlertState(env.MAIL_KV);
  const now = new Date().toISOString();
  const base: GmailAuthAlertState = {
    ...existing,
    reason,
    first_seen_at: existing.first_seen_at ?? now,
    last_seen_at: now,
    affected_count: (existing.affected_count ?? 0) + 1
  };

  if (existing.done === true) {
    await putGmailAuthAlertState(env.MAIL_KV, {
      ...base,
      done: true
    });
    return;
  }

  const result = await sendGmailAuthAlert(env, reason);

  await putGmailAuthAlertState(env.MAIL_KV, {
    ...base,
    done: result.ok,
    error: result.ok ? undefined : result.reason
  });
}

export async function clearGmailAuthAlert(kv: KVNamespace): Promise<void> {
  await kv.delete(GMAIL_AUTH_ALERT_KEY);
}

export async function retryGmailAuthAlert(
  env: Env,
  options: { now: Date; retryLimit: number }
): Promise<void> {
  const state = await loadGmailAuthAlertState(env.MAIL_KV);

  if (state.done === true || !state.reason) {
    return;
  }

  const { now, retryLimit } = options;
  const attempts = state.attempts ?? 0;

  if (attempts >= retryLimit || !isRetryDue(state.next_retry_at, now)) {
    return;
  }

  const result = await sendGmailAuthAlert(env, state.reason);
  const nextAttempts = attempts + 1;

  await putGmailAuthAlertState(env.MAIL_KV, {
    ...state,
    done: result.ok,
    attempts: nextAttempts,
    last_attempt_at: now.toISOString(),
    next_retry_at: result.ok
      ? undefined
      : nextAttempts < retryLimit
        ? new Date(now.getTime() + TELEGRAM_RETRY_DELAY_MS).toISOString()
        : undefined,
    error: result.ok ? undefined : result.reason
  });
}

export function isRetryDue(nextRetryAt: string | undefined, now: Date): boolean {
  if (!nextRetryAt) {
    return true;
  }

  const nextRetryMs = Date.parse(nextRetryAt);

  if (!Number.isFinite(nextRetryMs)) {
    return true;
  }

  return nextRetryMs <= now.getTime();
}

export async function sendAlertText(
  env: Env,
  text: string,
  options: { timeoutMs?: number } = {}
): Promise<ReliabilityAlertResult> {
  try {
    const provider = getNotificationProvider(env);
    if (provider === "discord") {
      await sendDiscordMessage(env, text, { timeoutMs: options.timeoutMs });
    } else {
      await sendTelegramMessage(env, text, { timeoutMs: options.timeoutMs });
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: getAlertErrorReason(error) };
  }
}

async function sendGmailAuthAlert(
  env: Env,
  reason: GmailAuthExpiryReason
): Promise<ReliabilityAlertResult> {
  return sendAlertText(
    env,
    [
      "Gmail 授权失效",
      "",
      `原因: ${reason}`,
      "请重新生成 Gmail refresh_token 并更新 Cloudflare Secret。"
    ].join("\n")
  );
}

function buildGmailTrashFailedHeaderLines(
  metadata: EmailCacheMetadata | undefined,
  error: unknown
): string[] {
  return [
    "Gmail 邮件移入垃圾箱失败",
    "",
    `发件人: ${metadata?.from || "(未知发件人)"}`,
    `收件人: ${formatRecipients(metadata?.to ?? [])}`,
    `主题: ${metadata?.subject || "(无主题)"}`,
    `原因: ${getAlertErrorReason(error)}`
  ];
}

function getAlertErrorReason(error: unknown): string {
  if (error instanceof TelegramError) {
    return sanitizeAlertReason(error.reason);
  }

  if (error && typeof error === "object" && "reason" in error) {
    return sanitizeAlertReason((error as { reason?: unknown }).reason);
  }

  return "unknown_error";
}

function formatRecipients(recipients: string[]): string {
  return recipients.length > 0 ? recipients.join(", ") : "(未知收件人)";
}

async function loadGmailAuthAlertState(
  kv: KVNamespace
): Promise<GmailAuthAlertState> {
  const stored = await kv.get(GMAIL_AUTH_ALERT_KEY);

  if (!stored) {
    return {};
  }

  try {
    return JSON.parse(stored) as GmailAuthAlertState;
  } catch {
    return {};
  }
}

async function putGmailAuthAlertState(
  kv: KVNamespace,
  state: GmailAuthAlertState
): Promise<void> {
  await kv.put(GMAIL_AUTH_ALERT_KEY, JSON.stringify(state));
}
