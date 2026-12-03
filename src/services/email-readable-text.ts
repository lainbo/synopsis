import { compile } from "html-to-text";
import type { EmailCacheRecord } from "./email-cache";
import type { ParsedEmailForProcessing } from "./mime-parser";
import { truncateAtGraphemeBoundary } from "../utils/text-limit";

const MAX_SUMMARY_INPUT_LENGTH = 40000;
const SUMMARY_INPUT_TRUNCATION_NOTICE = "（邮件内容过长，后续部分已省略）";

const convertHtmlToText = compile({
  wordwrap: false,
  selectors: [
    { selector: "a", options: { ignoreHref: true } },
    { selector: "img", format: "skip" },
    { selector: "script", format: "skip" },
    { selector: "style", format: "skip" },
    { selector: "p", options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
    { selector: "div", options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
    { selector: "h1", options: { uppercase: false } },
    { selector: "h2", options: { uppercase: false } },
    { selector: "h3", options: { uppercase: false } },
    { selector: "h4", options: { uppercase: false } },
    { selector: "h5", options: { uppercase: false } },
    { selector: "h6", options: { uppercase: false } }
  ]
});

export function buildReadableEmailBody(parsed: ParsedEmailForProcessing): string {
  const text = normalizeWhitespace(parsed.text);
  const htmlText = htmlToReadableText(parsed.html);

  // 部分发件系统的纯文本部分只有签名或占位文字，正文只在 HTML 中。
  return text.length * 2 >= htmlText.length ? text : htmlText;
}

export function buildSummaryInputText(parsed: ParsedEmailForProcessing): string {
  const lines = [
    parsed.from ? `发件人: ${parsed.from}` : null,
    parsed.to.length > 0 ? `收件人: ${parsed.to.join(", ")}` : null,
    parsed.subject ? `主题: ${parsed.subject}` : null,
    parsed.date ? `时间: ${parsed.date}` : null
  ].filter((line): line is string => Boolean(line));

  const body = buildReadableEmailBody(parsed);
  const input = [...lines, body ? `正文:\n${body}` : null]
    .filter((line): line is string => Boolean(line))
    .join("\n\n");

  // 限制单封邮件交给 AI 的内容量，控制超长邮件产生的模型费用。
  return input.length > MAX_SUMMARY_INPUT_LENGTH
    ? `${truncateAtGraphemeBoundary(input, MAX_SUMMARY_INPUT_LENGTH).trimEnd()}\n\n${SUMMARY_INPUT_TRUNCATION_NOTICE}`
    : input;
}

export function buildOriginalEmailText(record: EmailCacheRecord): string {
  const headerLines = [
    record.metadata.from ? `发件人: ${record.metadata.from}` : null,
    record.metadata.to.length > 0 ? `收件人: ${record.metadata.to.join(", ")}` : null,
    record.metadata.subject ? `主题: ${record.metadata.subject}` : null,
    record.metadata.date ? `时间: ${record.metadata.date}` : null
  ].filter((line): line is string => Boolean(line));
  const body = record.text || "(无纯文本正文)";
  return `${headerLines.join("\n")}\n\n${body}`;
}

function htmlToReadableText(html: string): string {
  if (!html.trim()) {
    return "";
  }

  return normalizeWhitespace(convertHtmlToText(html));
}

function normalizeWhitespace(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00A0]+/g, " ")
    .replace(/\n[ \t\u00A0]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
