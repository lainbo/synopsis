import { base64UrlDecode } from "./base64url";
import { getMaxParseBytes } from "./config";
import { gmailUserUrl, readGmailJson } from "./gmail-api";
import { findHeader, parseEmail, type EmailHeader, type ParsedEmail } from "./mime-parser";
import type { Env } from "../types";

// Gmail 中的一封邮件。to 是域名邮件的实际收件地址（SMTP RCPT TO），邮件头里不一定有。
export interface MailRef {
  account: string;
  id: string;
  to?: string;
}

export interface GmailMail {
  email: ParsedEmail;
  headers: EmailHeader[];
  labelIds: string[];
}

interface GmailMessage {
  labelIds?: string[];
  sizeEstimate: number;
  payload: { headers: Array<{ name: string; value: string }> };
}

export async function readGmailMail(env: Env, { account, id, to }: MailRef): Promise<GmailMail> {
  const url = gmailUserUrl(env, account, `/messages/${encodeURIComponent(id)}`);
  const { labelIds = [], sizeEstimate, payload } = await readGmailJson<GmailMessage>(
    env,
    account,
    "message_get",
    `${url}?format=metadata`
  );
  const headers = payload.headers.map(({ name, value }) => ({ key: name.toLowerCase(), value }));
  const email = await parseEmail({
    envelope: {
      from: findHeader(headers, "from") ?? "",
      to: to ?? findHeader(headers, "delivered-to") ?? findHeader(headers, "to") ?? "",
      headers
    },
    rawSize: sizeEstimate,
    maxParseBytes: getMaxParseBytes(env),
    readRaw: async () => {
      const { raw } = await readGmailJson<{ raw: string }>(
        env,
        account,
        "message_get",
        `${url}?format=raw`
      );
      return base64UrlDecode(raw);
    }
  });

  return { email, headers, labelIds };
}
