import PostalMime from "postal-mime";
import type { Address } from "postal-mime";
import { logError, logInfo } from "../utils/logging";

export type SummarySkippedReason = "summary_skipped_large_email" | "summary_parse_failed";

export interface ParsedEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  date?: string;
  // 没有取得正文的原因。
  skippedReason?: SummarySkippedReason;
}

export interface EmailHeader {
  key: string;
  value: string;
}

interface EmailEnvelope {
  from: string;
  to: string;
  headers: EmailHeader[];
}

export async function parseEmail({
  envelope,
  rawSize,
  maxParseBytes,
  readRaw
}: {
  envelope: EmailEnvelope;
  rawSize: number;
  maxParseBytes: number;
  readRaw: () => Promise<Uint8Array>;
}): Promise<ParsedEmail> {
  if (rawSize > maxParseBytes) {
    logInfo("email_parse_skipped", { rawSize, maxParseBytes });
    return buildHeaderOnlyEmail(envelope, "summary_skipped_large_email");
  }

  const rawBytes = await readRaw();

  try {
    const { from, subject, text, html, date } = await PostalMime.parse(rawBytes);

    return {
      from: addressToString(from),
      to: envelope.to,
      subject: subject || "(无主题)",
      text: text || "",
      html: html || "",
      date
    };
  } catch (error) {
    logError("email_parse_failed", error, { rawSize });
    return buildHeaderOnlyEmail(envelope, "summary_parse_failed");
  }
}

export function findHeader(headers: EmailHeader[], key: string): string | undefined {
  return headers.find((header) => header.key === key)?.value;
}

function buildHeaderOnlyEmail(
  { from, to, headers }: EmailEnvelope,
  skippedReason: SummarySkippedReason
): ParsedEmail {
  return {
    from,
    to,
    subject: findHeader(headers, "subject") || "(无法解析主题)",
    text: "",
    html: "",
    date: findHeader(headers, "date"),
    skippedReason
  };
}

function addressToString(address: Address | undefined): string {
  return address?.group?.find((mailbox) => mailbox.address)?.address ?? address?.address ?? "";
}
