import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "synopsis",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-04-27",
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true },
    triggers: [
      // 每天台北时间 12:00（UTC 04:00）为 Gmail 直收续期监听并同步一次；未启用直收时可以删除。
      triggers.scheduled({ schedule: "0 4 * * *" }),
      // 必填：队列名称与下方 MAIL_QUEUE 一致。每次处理一封邮件；
      // 失败后自动延迟重试，直到送达、达到次数上限或超过队列的保留时间。
      triggers.queue({ name: "synopsis-mail", maxBatchSize: 1, maxRetries: 100 })
    ],
    env: {
      // 必填绑定：先执行 pnpm exec cf queues create --queue-name synopsis-mail 创建队列。
      MAIL_QUEUE: bindings.queue({ name: "synopsis-mail" }),

      // 必填绑定：替换创建 MAIL_KV 后得到的 ID。
      MAIL_KV: bindings.kv({ id: "YOUR_KV_NAMESPACE_ID" }),

      // 可选兜底：使用 Cloudflare Email Sending 时取消下方注释，并替换已验证发件地址。
      // 同时填写 CF_EMAIL_FROM 和 BACKUP_EMAIL_TO，详见 .dev.vars.example。
      // EMAIL: bindings.sendEmail({ allowedSenderAddresses: ["backup@example.com"] }),

      // 通知二选一：telegram（默认，配套密钥 TG_BOT_TOKEN / TG_CHAT_ID / TG_WEBHOOK_SECRET）
      // 或 discord（配套密钥 DISCORD_BOT_TOKEN / DISCORD_USER_ID / DISCORD_PUBLIC_KEY）。
      NOTIFICATION_PROVIDER: bindings.text("telegram"),

      // AI 三选一：只保留所选组的 SUMMARY_PROVIDER 和模型，模型名必须填写。
      // 密钥放在本地 .dev.vars / 生产 Secrets；不要写入本文件。

      // A. 通用 OpenAI 兼容接口（默认）：配套密钥 OPENAI_API_KEY。
      SUMMARY_PROVIDER: bindings.text("openai"),
      OPENAI_MODEL: bindings.text("YOUR_MODEL_ID"),
      // 可选：省略时使用 OpenAI 官方地址；其他兼容服务需填写其基础地址。
      // OPENAI_BASE_URL: bindings.text("https://api.openai.com/v1"),
      // 可选：供应商扩展参数，默认不传。
      // OPENAI_EXTRA_BODY: bindings.text('{"max_completion_tokens":1024}'),

      // B. OpenRouter：用本组替换 A 组的模式和模型，配套密钥 OPENROUTER_API_KEY。
      // SUMMARY_PROVIDER: bindings.text("openrouter"),
      // OPENROUTER_MODEL: bindings.text("YOUR_OPENROUTER_MODEL_ID"),
      // 可选：以下基础地址为默认值；备用模型默认不启用；固定供应商时按顺序尝试，逗号分隔，默认自动路由。
      // OPENROUTER_BASE_URL: bindings.text("https://openrouter.ai/api/v1"),
      // OPENROUTER_PROVIDERS: bindings.text("provider-a,provider-b/variant"),
      // OPENROUTER_FALLBACK_MODEL: bindings.text("YOUR_FALLBACK_MODEL_ID"),
      // OPENROUTER_FALLBACK_PROVIDERS: bindings.text("provider-a,provider-b/variant"),
      // OPENROUTER_ZDR: bindings.text("false"),

      // C. Gemini：用本组替换 A 组的模式和模型，配套密钥 GEMINI_API_KEY。
      // SUMMARY_PROVIDER: bindings.text("gemini"),
      // GEMINI_MODEL: bindings.text("YOUR_GEMINI_MODEL_ID"),
      // 可选：省略时使用下方官方地址，仅使用代理等自定义入口时需要修改。
      // GEMINI_BASE_URL: bindings.text("https://generativelanguage.googleapis.com/v1beta"),

      // 可选：直接发到 Gmail 的邮件也推送摘要。两项同时填写，并写入 Secret GMAIL_DIRECT_PUSH_SECRET。
      // 设置步骤见 docs/gmail-direct-setup.md。
      // GMAIL_DIRECT_TOPIC: bindings.text("projects/YOUR_GCP_PROJECT_ID/topics/YOUR_TOPIC"),
      // GMAIL_DIRECT_LABEL: bindings.text("YOUR_GMAIL_LABEL"),
      // 监听更多 Gmail 账号时，每个账号加一项带编号的标签，并写入同编号的 Secret GMAIL_REFRESH_TOKEN_2 等。
      // GMAIL_DIRECT_LABEL_2: bindings.text("YOUR_SECOND_GMAIL_LABEL"),

      // 共用可选项：以下注释中的值均为程序默认值，一般无需填写。
      // GMAIL_USER_ID: bindings.text("me"),
      // MAX_PARSE_BYTES: bindings.text("10485760"),
      // SUMMARY_PROMPT 可覆盖内置中文提示词，详见配置文档。
      // ENVIRONMENT 仅用于健康检查展示；省略时为 development。
      ENVIRONMENT: bindings.text("production")
    }
  }
});
