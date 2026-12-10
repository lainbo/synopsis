import type { MailRef } from "../../services/gmail-mail";
import { MESSAGE_TRUNCATION_NOTICE, PRIVACY_ROUTE_NOTICE } from "../../services/summary-error-text";
import { VERIFICATION_CODE_LINE_PATTERN } from "../../services/summary-prompt";
import { truncateAtGraphemeBoundary } from "../../utils/text-limit";
import { encodeButtonData, SUMMARY_PENDING_LABEL, type MailAction } from "../button-data";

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

export function buildSummaryMessage(text: string, ref?: MailRef): DiscordMessageData {
  return buildMessage(text, ref ? [buildButtons(ref, "原文", "raw")] : []);
}

export function buildOriginalMessage(text: string, ref: MailRef): DiscordMessageData {
  return buildMessage(text, [buildButtons(ref, "返回摘要", "sum")]);
}

export function buildSummaryPendingButtons(ref: MailRef): DiscordActionRow {
  return buildButtons(ref, SUMMARY_PENDING_LABEL, "sum", true);
}

// 正文放进 embed 卡片，与机器人名字区分开。
function buildMessage(text: string, components: DiscordActionRow[]): DiscordMessageData {
  return {
    // 早先发出的摘要写在 content 中，改写这些消息时需要清空。
    content: "",
    embeds: [{ description: renderDiscordMarkdown(text) }],
    components,
    allowed_mentions: { parse: [] }
  };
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

function renderDiscordMarkdown(text: string): string {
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

  if (full.length <= DISCORD_EMBED_DESCRIPTION_LIMIT) {
    return full;
  }

  const suffix = `\n\n${MESSAGE_TRUNCATION_NOTICE}${hasPrivacyNotice ? `\n\n${escapedPrivacy}` : ""}`;
  // Discord 按转义后的实际字符数校验长度，裁剪后去掉末尾悬空的单个转义反斜杠。
  const truncated = stripDanglingEscape(
    truncateAtGraphemeBoundary(escapedBody, DISCORD_EMBED_DESCRIPTION_LIMIT - suffix.length).trimEnd()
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
