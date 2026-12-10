import type { MailRef } from "../services/gmail-mail";

// raw 查看原文，sum 重新生成摘要，del 删除邮件和消息。
export type MailAction = "raw" | "sum" | "del";

// 点「返回摘要」后显示，不可点击，直到队列任务写回摘要。
export const SUMMARY_PENDING_LABEL = "⏳ 摘要生成中…";

const BUTTON_DATA_PATTERN = /^(raw|sum|del):(\d+):([\w-]+)(?::(.+))?$/;

// 按钮自带 Gmail 账号、邮件编号和收件地址，点击时不依赖任何已保存的记录。
export function encodeButtonData(
  action: MailAction,
  { account, id, to }: MailRef,
  fits: (data: string) => boolean
): string {
  const base = `${action}:${account}:${id}`;
  const full = to ? `${base}:${to}` : base;

  // 收件地址超出平台的按钮长度时省略，点击后改用邮件头中的收件人。
  return fits(full) ? full : base;
}

export function decodeButtonData(data: unknown): { action: MailAction; ref: MailRef } | null {
  const match = typeof data === "string" ? BUTTON_DATA_PATTERN.exec(data) : null;

  if (!match) {
    return null;
  }

  const [, action, account, id, to] = match;
  return { action: action as MailAction, ref: { account: account!, id: id!, to } };
}
