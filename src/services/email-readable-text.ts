import { compile } from "html-to-text";
import type { SummaryMailInput } from "./email-summary";
import type { ParsedEmail } from "./mime-parser";
import { truncateAtGraphemeBoundary } from "../utils/text-limit";

const MAX_SUMMARY_INPUT_LENGTH = 40000;
const SUMMARY_INPUT_TRUNCATION_NOTICE = "（邮件内容过长，后续部分已省略）";

// 转换按标签层级递归。未闭合的标签可以嵌套几千层，不限制时会栈溢出，邮件无法生成摘要。
const MAX_HTML_DEPTH = 1000;

const convertHtmlToText = compile({
  wordwrap: false,
  limits: { maxDepth: MAX_HTML_DEPTH },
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

export function buildSummaryInput(email: ParsedEmail): SummaryMailInput {
  const body = buildReadableBody(email);
  const input = [...buildHeaderLines(email), ...(body ? [`正文:\n${body}`] : [])].join("\n\n");

  return {
    to: email.to,
    // 限制单封邮件交给 AI 的内容量，控制超长邮件产生的模型费用。
    text: input.length > MAX_SUMMARY_INPUT_LENGTH
      ? `${truncateAtGraphemeBoundary(input, MAX_SUMMARY_INPUT_LENGTH).trimEnd()}\n\n${SUMMARY_INPUT_TRUNCATION_NOTICE}`
      : input,
    skippedReason: email.skippedReason
  };
}

export function buildOriginalEmailText(email: ParsedEmail): string {
  return `${buildHeaderLines(email).join("\n")}\n\n${buildReadableBody(email) || "(无纯文本正文)"}`;
}

function buildHeaderLines({ from, to, subject, date }: ParsedEmail): string[] {
  return [
    from && `发件人: ${from}`,
    to && `收件人: ${to}`,
    subject && `主题: ${subject}`,
    date && `时间: ${date}`
  ].filter((line): line is string => Boolean(line));
}

function buildReadableBody(email: ParsedEmail): string {
  const text = normalizeWhitespace(email.text);
  const htmlText = htmlToReadableText(email.html);

  // 部分发件系统的纯文本部分只有签名或占位文字，正文只在 HTML 中。
  return text.length * 2 >= htmlText.length ? text : htmlText;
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
