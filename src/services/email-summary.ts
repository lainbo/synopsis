import { getSummaryProvider } from "./config";
import { generateOpenAISummary } from "./openai-summary";
import { generateGeminiSummary } from "./gemini-summary";
import { generateOpenRouterSummary } from "./openrouter-summary";
import type { SummarySkippedReason } from "./mime-parser";
import type { SummaryRequestResult } from "./summary-request";
import type { Env } from "../types";

export type SummaryResult = SummaryRequestResult & {
  // OpenRouter 已放宽 ZDR 限制。
  privacyDowngraded?: boolean;
  // 摘要由备用模型生成，值为主模型失败的原因。
  primaryFailureReason?: string;
};

export interface SummaryMailInput {
  to: string;
  text: string;
  // 没有取得正文的原因，有值时不请求 AI。
  skippedReason?: SummarySkippedReason;
}

export async function generateEmailSummary(
  env: Env,
  mail: SummaryMailInput
): Promise<SummaryResult> {
  if (mail.skippedReason) {
    return { ok: false, reason: mail.skippedReason };
  }

  let format: ReturnType<typeof getSummaryProvider>;

  try {
    format = getSummaryProvider(env);
  } catch {
    return { ok: false, reason: "summary_config_invalid" };
  }

  if (format === "gemini") {
    return generateGeminiSummary(env, mail);
  }

  return format === "openrouter"
    ? generateOpenRouterSummary(env, mail)
    : generateOpenAISummary(env, mail);
}
