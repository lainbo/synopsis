import { putKvValue } from "./kv-write";
import { logError } from "../utils/logging";

const RECEIPT_TTL_SECONDS = 86400;

// 每封邮件只留一条记录，发件方重投时据此跳过已经完成的步骤。
// 记录读写失败只影响去重，不影响备份：读不到按新邮件处理，写不进则重投时可能再备份一次。
export interface MailReceipt {
  // 原件已写入 Gmail。
  gmailId?: string;
  // 原件已走兜底，值为写入 Gmail 失败的原因。
  gmailReason?: string;
  // 摘要任务已进入队列。
  queued?: boolean;
  // 已告警全部备份失败。
  failureAlerted?: boolean;
}

export async function loadMailReceipt(kv: KVNamespace, id: string): Promise<MailReceipt> {
  try {
    return (await kv.get<MailReceipt>(receiptKey(id), "json")) ?? {};
  } catch (error) {
    logError("mail_receipt_load_failed", error, { id });
    return {};
  }
}

export async function saveMailReceipt(
  kv: KVNamespace,
  id: string,
  receipt: MailReceipt
): Promise<void> {
  try {
    await putKvValue(kv, receiptKey(id), JSON.stringify(receipt), {
      expirationTtl: RECEIPT_TTL_SECONDS
    });
  } catch (error) {
    logError("mail_receipt_save_failed", error, { id });
  }
}

function receiptKey(id: string): string {
  return `mail:${id}`;
}
