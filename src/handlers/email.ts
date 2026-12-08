import { enqueue, type Job } from "../jobs/queue";
import { getMaxParseBytes, PRIMARY_GMAIL_ACCOUNT } from "../services/config";
import { buildSummaryInput } from "../services/email-readable-text";
import {
  alertBackupFailure,
  backupFallbackLoopback,
  backupMail,
  BackupError,
  type IncomingMail
} from "../services/mail-backup";
import { loadMailReceipt, saveMailReceipt, type MailReceipt } from "../services/mail-receipt";
import { parseEmail } from "../services/mime-parser";
import { buildProcessingId, isProcessingId } from "../services/processing-id";
import { readRawEmail } from "../services/raw-email";
import type { Env } from "../types";
import { logError, logInfo } from "../utils/logging";

export async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const { bytes: rawBytes, rawSize } = await readRawEmail(message);
  const processingId = await buildProcessingId(message, rawBytes);
  const mail: IncomingMail = {
    processingId,
    rawBytes,
    parse: () =>
      parseEmail({
        envelope: {
          from: message.from,
          to: message.to,
          headers: Array.from(message.headers, ([key, value]) => ({ key, value }))
        },
        rawSize,
        maxParseBytes: getMaxParseBytes(env),
        readRaw: async () => rawBytes
      })
  };

  if (isFallbackLoopback(message, env)) {
    await backupFallbackLoopback(env, mail);
    return;
  }

  const receipt = await loadMailReceipt(env.MAIL_KV, processingId);

  if (receipt.queued) {
    logInfo("mail_already_processed", { processingId });
    return;
  }

  const backup = isBackedUp(receipt) ? receipt : await backupOrAlert(env, mail, receipt);
  const queued = await enqueue(env, await buildMailJob(mail, message.to, backup)).then(
    () => true,
    (error) => {
      logError("mail_enqueue_failed", error, { processingId });
      return false;
    }
  );

  await saveMailReceipt(env.MAIL_KV, processingId, { ...backup, queued });

  // 原件已保存，抛错让发件方重投，重投时只补上摘要任务。
  if (!queued) {
    throw new Error("mail_enqueue_failed");
  }
}

function isBackedUp({ gmailId, gmailReason }: MailReceipt): boolean {
  return Boolean(gmailId ?? gmailReason);
}

async function backupOrAlert(env: Env, mail: IncomingMail, receipt: MailReceipt): Promise<MailReceipt> {
  try {
    return await backupMail(env, mail);
  } catch (error) {
    // 备份彻底失败后发件方会多次重投，同一封邮件只告警一次。
    if (error instanceof BackupError && !receipt.failureAlerted) {
      await alertBackupFailure(env, await mail.parse(), error).then(
        () => saveMailReceipt(env.MAIL_KV, mail.processingId, { failureAlerted: true }),
        (alertError) =>
          logError("backup_failure_alert_failed", alertError, { processingId: mail.processingId })
      );
    }

    throw error;
  }
}

async function buildMailJob(
  { processingId, parse }: IncomingMail,
  to: string,
  { gmailId, gmailReason = "" }: MailReceipt
): Promise<Job> {
  return gmailId
    ? { type: "mail", ref: { account: PRIMARY_GMAIL_ACCOUNT, id: gmailId, to } }
    : { type: "fallback_mail", key: processingId, mail: buildSummaryInput(await parse()), gmailReason };
}

// 本项目的兜底邮件都带 X-Processing-Id；收件地址等于 BACKUP_EMAIL_TO 也说明兜底地址路由回了本 Worker。
function isFallbackLoopback(message: ForwardableEmailMessage, env: Env): boolean {
  return (
    isProcessingId(message.headers.get("x-processing-id")) ||
    message.to.trim().toLowerCase() === env.BACKUP_EMAIL_TO?.trim().toLowerCase()
  );
}
