import { getRequiredEnv } from "./config";
import type { ParsedEmail } from "./mime-parser";
import type { Env } from "../types";

const DEFAULT_FALLBACK_TEXT =
  "原邮件没有可用的纯文本内容，完整原件见附件 original.eml。";

export class CloudflareEmailFallbackError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super("Cloudflare Email fallback failed");
    this.name = "CloudflareEmailFallbackError";
    this.reason = reason;
  }
}

export async function sendCloudflareFallback(
  env: Env,
  processingId: string,
  parsed: ParsedEmail,
  rawBytes: Uint8Array
): Promise<void> {
  const email = {
    to: getRequiredEnv(env, "BACKUP_EMAIL_TO"),
    from: getRequiredEnv(env, "CF_EMAIL_FROM"),
    subject: parsed.subject || "(无主题)",
    text: parsed.text || DEFAULT_FALLBACK_TEXT,
    html: parsed.html || undefined,
    headers: {
      // Email Sending 会因为空的邮件头拒绝整封邮件，没有发件地址时不带这一项。
      ...(parsed.from && { "X-Original-From": parsed.from }),
      "X-Original-To": parsed.to,
      "X-Processing-Id": processingId
    },
    attachments: [
      {
        disposition: "attachment" as const,
        filename: "original.eml",
        type: "message/rfc822",
        content: toArrayBuffer(rawBytes)
      }
    ]
  };

  try {
    await env.EMAIL.send(email);
  } catch {
    throw new CloudflareEmailFallbackError("cloudflare_email_failed");
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
}
