import type { MailRef } from "../../services/gmail-mail";
import { MESSAGE_TRUNCATION_NOTICE, PRIVACY_ROUTE_NOTICE } from "../../services/summary-error-text";
import { VERIFICATION_CODE_LINE_PATTERN } from "../../services/summary-prompt";
import { truncateAtGraphemeBoundary } from "../../utils/text-limit";
import { encodeButtonData, type MailAction } from "../button-data";

const DISCORD_CONTENT_LIMIT = 2000;
const DISCORD_EMBED_DESCRIPTION_LIMIT = 4096;
const DISCORD_CUSTOM_ID_LIMIT = 100;
const URL_SPLIT_PATTERN = /(https?:\/\/[^\s<>()]+)/g;

interface DiscordButton {
  type: 2;
  style: 2 | 4;
  label: string;
  custom_id: string;
  disabled?: boolean;
}

export interface DiscordActionRow {
  type: 1;
  components: DiscordButton[];
}

export interface DiscordMessageData {
  content: string;
  embeds: Array<{ description: string }>;
  components: DiscordActionRow[];
  allowed_mentions: { parse: never[] };
}

// 摘要写入 content，才会显示在系统推送横幅中。
export function buildSummaryMessage(text: string, ref?: MailRef): DiscordMessageData {
  return {
    content: renderDiscordMarkdown(text, DISCORD_CONTENT_LIMIT),
    embeds: [],
    components: ref ? [buildButtons(ref, "原文", "raw")] : [],
    allowed_mentions: { parse: [] }
  };
}

// 原文写入 embed，可显示的字数是 content 的两倍。
export function buildOriginalMessage(text: string, ref: MailRef): DiscordMessageData {
  return {
    content: "",
    embeds: [{ description: renderDiscordMarkdown(text, DISCORD_EMBED_DESCRIPTION_LIMIT) }],
    components: [buildButtons(ref, "返回摘要", "sum")],
    allowed_mentions: { parse: [] }
  };
}

export function buildSummaryPendingButtons(ref: MailRef): DiscordActionRow {
  return buildButtons(ref, "⏳ 摘要生成中…", "sum", true);
}

function buildButtons(
  ref: MailRef,
  label: string,
  action: MailAction,
  disabled = false
): DiscordActionRow {
  return {
    type: 1,
    components: [
      { type: 2, style: 2, label, custom_id: buildCustomId(action, ref), disabled },
      { type: 2, style: 4, label: "🗑 删邮件+消息", custom_id: buildCustomId("del", ref) }
    ]
  };
}

function buildCustomId(action: MailAction, ref: MailRef): string {
  return encodeButtonData(action, ref, (data) => data.length <= DISCORD_CUSTOM_ID_LIMIT);
}

function renderDiscordMarkdown(text: string, maxLength: number): string {
  const normalized = text.replaceAll("\r\n", "\n");
  const hasPrivacyNotice = normalized.endsWith(PRIVACY_ROUTE_NOTICE);
  const rawBody = hasPrivacyNotice
    ? normalized.slice(0, -PRIVACY_ROUTE_NOTICE.length).trimEnd()
    : normalized;

  const escapedBody = rawBody.split("\n").map(renderDiscordLine).join("\n");
  const escapedPrivacy = PRIVACY_ROUTE_NOTICE.split("\n").map(renderDiscordLine).join("\n");
  const full = hasPrivacyNotice
    ? escapedBody
      ? `${escapedBody}\n\n${escapedPrivacy}`
      : escapedPrivacy
    : escapedBody;

  if (full.length <= maxLength) {
    return full;
  }

  const suffix = `\n\n${MESSAGE_TRUNCATION_NOTICE}${hasPrivacyNotice ? `\n\n${escapedPrivacy}` : ""}`;
  // Discord 按转义后的实际字符数校验长度，裁剪后去掉末尾悬空的单个转义反斜杠。
  const truncated = stripDanglingEscape(
    truncateAtGraphemeBoundary(escapedBody, maxLength - suffix.length).trimEnd()
  );
  return truncated + suffix;
}

function renderDiscordLine(line: string): string {
  const codeMatch = VERIFICATION_CODE_LINE_PATTERN.exec(line);
  if (codeMatch) {
    return `验证码: \`${codeMatch[1]!}\``;
  }

  const escaped = line
    .split(URL_SPLIT_PATTERN)
    .map((part, index) => (index % 2 === 1 ? `<${part}>` : escapeDiscordText(part)))
    .join("");

  return escaped
    .replace(/^(\s*)(#{1,3}|-#|>{1,3}|[-+])(?=\s)/, "$1\\$2")
    .replace(/^(\s*\d+)\.(?=\s)/, "$1\\.");
}

function escapeDiscordText(text: string): string {
  return text.replace(/[\\*_~`|<[]/g, "\\$&");
}

function stripDanglingEscape(text: string): string {
  let trailingBackslashes = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) {
    trailingBackslashes++;
  }
  return trailingBackslashes % 2 === 1 ? text.slice(0, -1) : text;
}
