import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseJsonc, printParseErrorCode } from "jsonc-parser";

const OPENROUTER_MODELS_URL =
  process.env.OPENROUTER_MODELS_URL || "https://openrouter.ai/api/v1/models";
const WRANGLER_CONFIG_PATH = join(process.cwd(), "wrangler.jsonc");

async function main() {
  const config = await readWranglerConfig();
  const vars = config.vars ?? {};
  const notificationProvider = parseNotificationProvider(vars.NOTIFICATION_PROVIDER);
  const summaryProvider = parseSummaryProvider(vars.SUMMARY_PROVIDER);

  validateMailQueue(config.queues);
  validateBaseUrl(vars[`${summaryProvider.toUpperCase()}_BASE_URL`]);
  if (summaryProvider === "openai") {
    if (!parseOptionalString(vars.OPENAI_MODEL)) fail("通用模式必须配置 OPENAI_MODEL。");
    if (vars.OPENAI_EXTRA_BODY) {
      let extra;
      try { extra = JSON.parse(vars.OPENAI_EXTRA_BODY); }
      catch { fail("OPENAI_EXTRA_BODY 必须是合法的 JSON 对象字符串。"); }
      if (!extra || typeof extra !== "object" || Array.isArray(extra)) fail("OPENAI_EXTRA_BODY 必须是 JSON 对象。");
      if (["model", "messages", "stream"].some((key) => Object.hasOwn(extra, key))) {
        fail("OPENAI_EXTRA_BODY 不能覆盖 model、messages 或 stream。");
      }
    }
    console.log("通用 OpenAI 兼容模式配置检查通过；额外参数会原样发送。");
    console.log(`- 通知渠道：${notificationProvider}`);
    return;
  }

  if (summaryProvider === "gemini") {
    const geminiModel = parseOptionalString(vars.GEMINI_MODEL);

    if (!geminiModel) {
      fail("SUMMARY_PROVIDER=gemini 时必须配置 GEMINI_MODEL。");
    }

    console.log("Gemini 模式配置检查通过。");
    console.log(`- 通知渠道：${notificationProvider}`);
    console.log(`- Gemini 模型：${geminiModel}`);
    return;
  }

  const modelIds = collectModelIds(vars);

  if (!parseOptionalString(vars.OPENROUTER_MODEL)) {
    fail("OPENROUTER_MODEL 未配置，无法校验 OpenRouter 摘要模型。");
  }

  const models = await fetchOpenRouterModels();
  const missingModels = modelIds.filter((modelId) => !models.has(modelId));

  if (missingModels.length > 0) {
    fail(
      [
        "OpenRouter 模型配置校验失败：以下模型不存在或当前不可用：",
        ...missingModels.map((modelId) => `- ${modelId}`)
      ].join("\n")
    );
  }

  const primaryProviders = parseProviderList(vars.OPENROUTER_PROVIDERS);
  const fallbackProviders = parseProviderList(vars.OPENROUTER_FALLBACK_PROVIDERS);

  if (primaryProviders.length > 0) {
    await verifyModelProviders(modelIds[0], primaryProviders, "主模型");
  }

  if (fallbackProviders.length > 0) {
    if (!modelIds[1]) {
      fail("配置 OPENROUTER_FALLBACK_PROVIDERS 时，必须同时配置与主模型不同的 OPENROUTER_FALLBACK_MODEL。");
    }

    await verifyModelProviders(modelIds[1], fallbackProviders, "备用模型");
  }

  console.log("OpenRouter 模型配置校验通过：");
  console.log(`- 通知渠道：${notificationProvider}`);
  console.log(`- 主模型：${modelIds[0]}`);

  if (primaryProviders.length > 0) {
    console.log(`- 主模型供应商：${primaryProviders.join(" → ")}`);
  }

  if (modelIds[1]) {
    console.log(`- 备用模型：${modelIds[1]}`);
  }

  if (fallbackProviders.length > 0) {
    console.log(`- 备用模型供应商：${fallbackProviders.join(" → ")}`);
  }
}

async function readWranglerConfig() {
  let text;

  try {
    text = await readFile(WRANGLER_CONFIG_PATH, "utf8");
  } catch (error) {
    fail(`无法读取 wrangler.jsonc：${formatError(error)}`);
  }

  try {
    const errors = [];
    const config = parseJsonc(text, errors, { allowTrailingComma: true });

    if (errors.length > 0) {
      const first = errors[0];
      throw new Error(
        `${printParseErrorCode(first.error)} at offset ${first.offset}`
      );
    }

    return config;
  } catch (error) {
    fail(`wrangler.jsonc 不是合法 JSON/JSONC：${formatError(error)}`);
  }
}

function collectModelIds(vars) {
  return [
    parseOptionalString(vars.OPENROUTER_MODEL),
    parseOptionalString(vars.OPENROUTER_FALLBACK_MODEL)
  ].filter((modelId, index, modelIds) => modelId && modelIds.indexOf(modelId) === index);
}

async function fetchOpenRouterJson(url, label) {
  let response;

  try {
    response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  } catch (error) {
    fail(`无法请求 OpenRouter ${label}：${formatError(error)}`);
  }

  if (!response.ok) {
    fail(`OpenRouter ${label}请求失败：HTTP ${response.status}。`);
  }

  try {
    return await response.json();
  } catch (error) {
    fail(`OpenRouter ${label}响应不是合法 JSON：${formatError(error)}`);
  }
}

async function verifyModelProviders(modelId, providers, roleLabel) {
  const tags = await fetchEndpointTags(modelId, roleLabel);
  const missingProviders = providers.filter(
    (provider) => !tags.some((tag) => tag === provider || tag.startsWith(`${provider}/`))
  );

  if (missingProviders.length > 0) {
    fail(
      [
        `OpenRouter ${roleLabel}供应商校验失败：以下供应商当前没有提供 ${modelId}：`,
        ...missingProviders.map((provider) => `- ${provider}`)
      ].join("\n")
    );
  }
}

async function fetchEndpointTags(modelId, roleLabel) {
  const payload = await fetchOpenRouterJson(
    `${OPENROUTER_MODELS_URL}/${modelId}/endpoints`,
    `${roleLabel}供应商列表`
  );
  const endpoints = payload?.data?.endpoints;

  if (!Array.isArray(endpoints)) {
    fail(`OpenRouter ${roleLabel}供应商列表响应格式异常：缺少 data.endpoints 数组。`);
  }

  return endpoints.map((endpoint) => endpoint?.tag).filter((tag) => typeof tag === "string");
}

async function fetchOpenRouterModels() {
  const payload = await fetchOpenRouterJson(OPENROUTER_MODELS_URL, "模型列表");

  if (!payload || !Array.isArray(payload.data)) {
    fail("OpenRouter 模型列表响应格式异常：缺少 data 数组。");
  }

  return new Set(
    payload.data
      .filter((model) => model && typeof model.id === "string")
      .map((model) => model.id)
  );
}

// 缺少生产者时收到的邮件无法入队，缺少消费者时摘要不会发出。
function validateMailQueue(queues) {
  const queue = queues?.producers?.find(({ binding }) => binding === "MAIL_QUEUE")?.queue;

  if (!queue || !queues.consumers?.some((consumer) => consumer.queue === queue)) {
    fail("wrangler.jsonc 缺少 MAIL_QUEUE 队列的 producers 或 consumers，请参照 wrangler.example.jsonc 补上 queues。");
  }
}

function parseNotificationProvider(value) {
  const provider = parseOptionalString(value)?.toLowerCase() ?? "telegram";

  if (provider === "telegram" || provider === "discord") {
    return provider;
  }

  fail("NOTIFICATION_PROVIDER 只能配置为 telegram 或 discord。");
}

function parseSummaryProvider(value) {
  const format = parseOptionalString(value)?.toLowerCase() ?? "openai";

  if (format === "openai" || format === "openrouter" || format === "gemini") {
    return format;
  }

  fail("SUMMARY_PROVIDER 只能配置为 openai、openrouter 或 gemini。");
}

function parseProviderList(value) {
  return typeof value === "string"
    ? value.split(",").map((provider) => provider.trim()).filter(Boolean)
    : [];
}

function parseOptionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function validateBaseUrl(value) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    if (/\/(chat\/completions|generateContent)\/?$/.test(url.pathname)) throw new Error();
  } catch { fail("BASE_URL 必须是 HTTPS 基础地址，不含认证信息、查询参数和完整方法路径。"); }
}

await main();
