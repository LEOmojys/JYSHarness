import { createHash } from "node:crypto";
import { inferContextWindow } from "../context/limits.ts";
import { PROVIDER_DEFAULTS, type ProviderName } from "../core/configStore.ts";

export class CatalogError extends Error {}

export function modelsEndpoint(provider: string, baseUrl: string): URL {
  if (!["openai", "deepseek", "compatible", "anthropic"].includes(provider)) {
    throw new CatalogError("当前服务商不提供在线模型清单。");
  }
  let url: URL;
  try {
    url = new URL(baseUrl.trim() || PROVIDER_DEFAULTS[provider as ProviderName].baseUrl);
  } catch {
    throw new CatalogError("请填写有效的 Base URL。");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && local))) {
    throw new CatalogError("请使用不含凭据和查询参数的 HTTPS 地址。本机回环地址也支持 HTTP。");
  }
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = base + (provider === "anthropic" && !base.endsWith("/v1") ? "/v1" : "") + "/models";
  return url;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function tokens(value: unknown, min = 1): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= 100_000_000
    ? value : undefined;
}

function clean(value: unknown, key: string): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) return;
  if (key && value.includes(key)) return;
  return value.trim();
}

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"];

function parseModel(value: unknown, provider: string, key: string) {
  const m = record(value);
  const id = clean(m.id, key);
  if (!id) return;
  // A general-purpose catalog can also contain image, embedding and audio APIs.
  if (Array.isArray(m.output_modalities) && m.output_modalities.length && !m.output_modalities.includes("text")) return;
  if (provider === "openai" && /^(text-embedding-|dall-e-|gpt-image-|whisper-|tts-|omni-moderation-|babbage-|davinci-|sora-)|-(?:transcribe|tts|realtime)(?:-|$)/i.test(id)) return;

  const top = record(m.top_provider);
  const contextWindow = tokens(m.context_window, 2000) ?? tokens(m.context_length, 2000)
    ?? tokens(top.context_length, 2000) ?? tokens(m.max_input_tokens, 2000);
  const maxOutputTokens = tokens(m.max_output_tokens) ?? tokens(m.max_completion_tokens)
    ?? tokens(top.max_completion_tokens);
  const effort = record(m.effort);
  const efforts = EFFORTS.filter(e => Array.isArray(effort.supported_levels) && effort.supported_levels.includes(e));
  const defaultEffort = efforts.find(e => e === effort.default_level);
  const window = contextWindow ?? inferContextWindow(id);
  // A capacity ceiling isn't a suitable default for every agent turn.
  const recommended = {
    contextWindow: window,
    maxTokens: Math.min(maxOutputTokens ?? Infinity, Math.floor(window / 4), efforts.length ? 32_768 : 8_192),
    reasoningEffort: defaultEffort,
  };
  const inputs = Array.isArray(m.input_modalities)
    ? ["text", "image", "audio"].filter(modality => (m.input_modalities as unknown[]).includes(modality)) : [];
  return { id, name: clean(m.display_name ?? m.name, key), contextWindow, maxOutputTokens, inputs, efforts, recommended };
}

export type CatalogModel = NonNullable<ReturnType<typeof parseModel>>;

async function fetchModels(provider: string, endpoint: URL, key: string): Promise<CatalogModel[]> {
  const signal = AbortSignal.timeout(12_000);
  const anthropic = provider === "anthropic";
  const headers: Record<string, string> = anthropic
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { Authorization: "Bearer " + key };
  if (anthropic) endpoint.searchParams.set("limit", "100");
  const models = new Map<string, CatalogModel>();
  let remaining = 8 * 1024 * 1024;
  const cursors = new Set<string>();
  for (;;) {
    const response = await fetch(endpoint, { signal, headers, redirect: "error" });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      const code = response.status;
      const hint = code === 401 || code === 403 ? "请检查密钥和列出模型的权限。"
        : code === 404 ? "请检查 Base URL，服务商可能不支持模型清单。"
        : code === 429 ? "请求过于频繁，请稍后再试。" : "请检查服务地址或稍后再试。";
      throw new CatalogError("获取模型失败（HTTP " + code + "）。" + hint);
    }
    const chunks: Buffer[] = [];
    const reader = response.body.getReader();
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      remaining -= chunk.length;
      if (remaining < 0) {
        await reader.cancel();
        throw new CatalogError("模型清单过大，请手动填写模型名。");
      }
      chunks.push(Buffer.from(chunk));
    }
    const data = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!Array.isArray(data.data)) throw new CatalogError("该端点未返回兼容的模型清单。");
    for (const item of data.data) {
      const model = parseModel(item, provider, key);
      if (model && !models.has(model.id)) models.set(model.id, model);
    }
    if (!data.has_more) break;
    const cursor = clean(data.last_id, key);
    if (!cursor || cursors.has(cursor) || cursors.size >= 19) throw new CatalogError("模型清单分页异常，请手动填写模型名。");
    cursors.add(cursor);
    endpoint.searchParams.set(anthropic ? "after_id" : "after", cursor);
  }
  if (!models.size) throw new CatalogError("未找到可用的文本模型，仍可手动填写模型名。");
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Per-server cache. Keys never enter response payloads, logs, or persistent storage. */
export class ModelCatalog {
  private cache = new Map<string, { models: CatalogModel[]; fetchedAt: number }>();

  async list(provider: string, endpoint: URL, key: string, refresh: boolean) {
    const cacheKey = createHash("sha256").update(JSON.stringify([provider, endpoint.href, key])).digest("hex");
    const entry = this.cache.get(cacheKey);
    if (!refresh && entry && Date.now() - entry.fetchedAt < 300_000) return { ...entry, cached: true };
    try {
      const models = await fetchModels(provider, new URL(endpoint), key);
      const result = { models, fetchedAt: Date.now() };
      if (this.cache.size >= 16) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(cacheKey, result);
      return { ...result, cached: false };
    } catch (err) {
      if (err instanceof CatalogError) throw err;
      throw new CatalogError("无法读取模型清单，请检查网络、Base URL 和接口格式。");
    }
  }
}
