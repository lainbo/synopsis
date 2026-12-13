import type { MailRef } from "../../services/gmail-mail";
import { MESSAGE_TRUNCATION_NOTICE, PRIVACY_ROUTE_NOTICE } from "../../services/summary-error-text";
import { VERIFICATION_CODE_LINE_PATTERN } from "../../services/summary-prompt";
import { truncateAtGraphemeBoundary } from "../../utils/text-limit";
import { encodeButtonData, SUMMARY_PENDING_LABEL, type MailAction } from "../button-data";

const TELEGRAM_MESSAGE_LIMIT = 4096;
const TELEGRAM_CALLBACK_DATA_BYTES = 64;

interface CallbackButton {
  text: string;
  callback_data: string;
  style?: "primary";
}

interface DisabledButton {
  text: string;
  disabled: Record<string, never>;
  style?: "danger";
}

type TelegramButton = CallbackButton | DisabledButton;

export interface TelegramKeyboard {
  inline_keyboard: TelegramButton[][];
}

export interface TelegramMessageData {
  text: string;
  parse_mode: "HTML";
  link_preview_options: { is_disabled: true };
  reply_markup?: TelegramKeyboard;
}

export function buildSummaryMessage(text: string, ref?: MailRef): TelegramMessageData {
  return buildMessage(text, ref && buildSummaryKeyboard(ref));
}

export function buildOriginalMessage(text: string, ref: MailRef): TelegramMessageData {
  return buildMessage(text, buildOriginalKeyboard(ref));
}

export function buildSummaryKeyboard(ref: MailRef): TelegramKeyboard {
  return buildKeyboard(ref, buildActionButton("原文", "raw", ref));
}

export function buildOriginalKeyboard(ref: MailRef): TelegramKeyboard {
  return buildKeyboard(ref, buildActionButton("返回摘要", "sum", ref));
}

export function buildSummaryPendingKeyboard(ref: MailRef): TelegramKeyboard {
  return buildKeyboard(ref, { text: SUMMARY_PENDING_LABEL, disabled: {} });
}

// 每行最后一个是删除按钮，其余按钮保持可用。
export function buildDeletingKeyboard({ inline_keyboard: rows }: TelegramKeyboard): TelegramKeyboard {
  return {
    inline_keyboard: rows.map((row) => [
      ...row.slice(0, -1),
      { text: "🗑️删除中…", disabled: {}, style: "danger" }
    ])
  };
}

function buildMessage(text: string, replyMarkup: TelegramKeyboard | undefined): TelegramMessageData {
  return {
    text: renderHtmlMessage(text),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: replyMarkup
  };
}

function buildKeyboard(ref: MailRef, first: TelegramButton): TelegramKeyboard {
  return {
    inline_keyboard: [
      [first, { ...buildActionButton("删邮件+消息", "del", ref), style: "primary" }]
    ]
  };
}

function buildActionButton(text: string, action: MailAction, ref: MailRef): CallbackButton {
  return { text, callback_data: buildCallbackData(action, ref) };
}

function buildCallbackData(action: MailAction, ref: MailRef): string {
  return encodeButtonData(
    action,
    ref,
    (data) => new TextEncoder().encode(data).length <= TELEGRAM_CALLBACK_DATA_BYTES
  );
}

function renderHtmlMessage(text: string): string {
  return limitMessageText(text.replaceAll("\r\n", "\n"))
    .split("\n")
    .map(renderHtmlLine)
    .join("\n");
}

function limitMessageText(text: string): string {
  if (text.length <= TELEGRAM_MESSAGE_LIMIT) return text;

  const hasPrivacyNotice = text.endsWith(PRIVACY_ROUTE_NOTICE);
  const body = hasPrivacyNotice ? text.slice(0, -PRIVACY_ROUTE_NOTICE.length).trimEnd() : text;
  const suffix = `\n\n${MESSAGE_TRUNCATION_NOTICE}${hasPrivacyNotice ? `\n\n${PRIVACY_ROUTE_NOTICE}` : ""}`;
  // 在 HTML 转义前保守计数。
  return truncateAtGraphemeBoundary(body, TELEGRAM_MESSAGE_LIMIT - suffix.length).trimEnd() + suffix;
}

function renderHtmlLine(line: string): string {
  const codeMatch = VERIFICATION_CODE_LINE_PATTERN.exec(line);

  if (codeMatch) {
    return `验证码: <code>${escapeHtml(codeMatch[1]!)}</code>`;
  }

  return escapeHtml(line);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
