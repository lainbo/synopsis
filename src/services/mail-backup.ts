import { enqueueAlert } from "../jobs/queue";
import { sendCloudflareFallback } from "./cloudflare-email-fallback";
import { insertGmailMessage } from "./gmail-backup";
import type { MailReceipt } from "./mail-receipt";
import type { ParsedEmail } from "./mime-parser";
import type { Env } from "../types";
import { getErrorReason } from "../utils/error-reason";
import { logError, logInfo } from "../utils/logging";

const LOOPBACK_ALERT_TTL_SECONDS = 604800;

export interface IncomingMail {
  processingId: string;
  rawBytes: Uint8Array;
  // 写入 Gmail 不需要解析邮件，走兜底时才解析。
  parse: () => Promise<ParsedEmail>;
}

export class BackupError extends Error {
  readonly reason = "backup_failed_all_providers";

  constructor(
    readonly gmailReason: string,
    readonly fallbackReason: string
  ) {
    super("All mail backup providers failed");
    this.name = "BackupError";
  }
}

export async function backupMail(
  env: Env,
  { processingId, rawBytes, parse }: IncomingMail
): Promise<MailReceipt> {
  let gmailReason: string;

  try {
    const gmailId = await insertGmailMessage(env, rawBytes);
    logInfo("gmail_backup_done", { processingId, gmail_message_id: gmailId });
    return { gmailId };
  } catch (error) {
    gmailReason = getErrorReason(error);
    logError("gmail_backup_failed", error, { processingId });
  }

  try {
    await sendCloudflareFallback(env, processingId, await parse(), rawBytes);
    logInfo("fallback_backup_done", { processingId });
    return { gmailReason };
  } catch (error) {
    logError("fallback_backup_failed", error, { processingId });
    throw new BackupError(gmailReason, getErrorReason(error));
  }
}

export async function alertBackupFailure(
  env: Env,
  { from, to, subject }: ParsedEmail,
  { gmailReason, fallbackReason }: BackupError
): Promise<void> {
  await enqueueAlert(env, [
    "邮件备份彻底失败，Cloudflare 将重试投递",
    "",
    `发件人: ${from || "(未知发件人)"}`,
    `收件人: ${to}`,
    `主题: ${subject}`,
    `Gmail: ${gmailReason}`,
    `Cloudflare Email Sending: ${fallbackReason}`,
    "请检查 Gmail 授权和 Cloudflare Email Sending 配置。"
  ]);
}

// 兜底邮件又进入本 Worker 时只写 Gmail，再发兜底只会让副本继续绕回。
export async function backupFallbackLoopback(
  env: Env,
  { processingId, rawBytes, parse }: IncomingMail
): Promise<void> {
  const failure = await insertGmailMessage(env, rawBytes).then(() => undefined, getErrorReason);
  logInfo("fallback_loopback_detected", { processingId, gmail_failure: failure });

  await alertFallbackLoopbackOnce(env, processingId, await parse(), failure).catch((error) => {
    logError("fallback_loopback_alert_failed", error, { processingId });
  });

  if (failure) {
    throw new Error(`backup_failed_fallback_loopback:gmail=${failure}`);
  }
}

// 拒收后同一封兜底邮件可能被重投，同一结果只告警一次。
async function alertFallbackLoopbackOnce(
  env: Env,
  processingId: string,
  { subject }: ParsedEmail,
  gmailFailure: string | undefined
): Promise<void> {
  const dedupeKey = `fallback-loopback:alert:${processingId}:${gmailFailure ? "gmail_failed" : "gmail_done"}`;

  if ((await env.MAIL_KV.get(dedupeKey)) !== null) {
    return;
  }

  await enqueueAlert(env, [
    "兜底邮件被转回本 Worker",
    "",
    `主题: ${subject}`,
    gmailFailure
      ? `Gmail: 写入失败（${gmailFailure}），已拒收这封兜底邮件`
      : "Gmail: 已写入这封兜底邮件，原件在附件 original.eml 中",
    "发往 BACKUP_EMAIL_TO 的兜底邮件又进入了本 Worker，兜底备份可能没有保存到独立邮箱。本次未再发送兜底邮件。",
    "请将 BACKUP_EMAIL_TO 改为不会转回本域名的外部邮箱。"
  ]);
  await env.MAIL_KV.put(dedupeKey, "1", { expirationTtl: LOOPBACK_ALERT_TTL_SECONDS });
}
