import { anthropic, model as anthropicModel } from "@opencode/ai/providers/anthropic";
import { deepseek, model as deepseekModel } from "@opencode/ai/providers/deepseek";
import { google, model as googleModel } from "@opencode/ai/providers/google";
import { openai } from "@opencode/ai/providers/openai";
import { model as openaiChatModel } from "@opencode/ai/providers/openai/chat";
import { model as openaiResponsesModel } from "@opencode/ai/providers/openai/responses";
import { type ModelConnectionMetadata, type ModelProvider, modelIdInput } from "#domain/models";
import { readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "./inference-contracts";

const nativeEndpoints = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  deepseek: "https://api.deepseek.com",
  google: "https://generativelanguage.googleapis.com/v1beta",
} as const satisfies Record<ModelProvider, string>;
const openaiResponsesOptions = new Map<string, { store: false; reasoningEffort?: "low" }>([
  ["gpt-6-luna", { reasoningEffort: "low", store: false }],
  ["gpt-6.1-sol", { store: false }],
  ["gpt-6.1-sol-2026-09-29", { store: false }],
]);
const NON_LANGUAGE_MODEL_RE =
  /(?:^|[-_./:])(audio|tts|whisper|transcribe|realtime|speech|image|dall-e|imagen|veo|sora|embedding|embed|moderation|rerank|babbage|davinci|ada|curie|search-api)(?:$|[-_./:])/i;
const DATED_SNAPSHOT_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

const isLanguageModelId = (id: string) => !NON_LANGUAGE_MODEL_RE.test(id);

function deriveSdkModels(sdkModels: readonly string[], fallback: readonly string[] = []) {
  const cleaned = [
    ...new Set(
      (sdkModels.length ? sdkModels : fallback).filter(
        (id) => modelIdInput.safeParse(id).success && isLanguageModelId(id),
      ),
    ),
  ];
  const idSet = new Set(cleaned);
  return cleaned.filter((id) => {
    const base = id.replace(DATED_SNAPSHOT_RE, "");
    return base === id || !idSet.has(base);
  });
}

const PROVIDER_CATALOGUE: ReadonlyArray<{
  provider: ModelProvider;
  label: string;
  models: readonly string[];
}> = [
  { provider: "openai", label: "OpenAI", models: deriveSdkModels(openai().models) },
  { provider: "anthropic", label: "Anthropic", models: deriveSdkModels(anthropic().models) },
  {
    provider: "deepseek",
    label: "DeepSeek",
    models: deriveSdkModels(deepseek().models, [
      "deepseek-chat",
      "deepseek-reasoner",
      "deepseek-v4-pro",
    ]),
  },
  {
    provider: "google",
    label: "Google",
    models: deriveSdkModels(google().models, [
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
    ]),
  },
];

export const providerCatalogue = () =>
  PROVIDER_CATALOGUE.map((e) => ({ provider: e.provider, label: e.label, models: [...e.models] }));

export function providerAuthHeaders(
  provider: ModelProvider,
  apiKey: string,
): Record<string, string> {
  if (provider === "anthropic") return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  if (provider === "google") return { "x-goog-api-key": apiKey };
  return { authorization: `Bearer ${apiKey}` };
}

function parseEntryModelId(provider: ModelProvider, entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return null;
  const item = entry as Record<string, unknown>;
  if (provider === "google") {
    const methods = item["supportedGenerationMethods"];
    if (Array.isArray(methods) && !methods.includes("generateContent")) return null;
    const rawName = typeof item["name"] === "string" ? item["name"].trim() : "";
    return rawName ? rawName.replace(/^models\//, "") : null;
  }
  return typeof item["id"] === "string" && item["id"].trim() ? item["id"].trim() : null;
}

export const discoveredModelsByConnection = new Map<string, string[]>();

export async function discoverProviderModels(
  connection: ResolvedModelConnection,
  signal?: AbortSignal,
): Promise<string[]> {
  const provider = connection.provider ?? "openai";
  const base = (connection.baseURL ?? nativeEndpoints[provider]).replace(/\/$/, "");
  const timeout = AbortSignal.timeout(5_000);
  try {
    const response = await fetch(`${base}/models`, {
      method: "GET",
      headers: { ...providerAuthHeaders(provider, connection.apiKey), accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const parsed = await readBoundedJSON(response, { maxBytes: 2_097_152 });
    if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") return [];
    const entries = (parsed.value as Record<string, unknown>)[
      provider === "google" ? "models" : "data"
    ];
    if (!Array.isArray(entries)) return [];
    const seen = new Set<string>();
    const valid: string[] = [];
    for (const entry of entries) {
      const candidate = parseEntryModelId(provider, entry);
      if (!candidate) continue;
      const checked = modelIdInput.safeParse(candidate);
      if (!checked.success || !isLanguageModelId(checked.data) || seen.has(checked.data)) continue;
      seen.add(checked.data);
      valid.push(checked.data);
      if (valid.length >= 500) break;
    }
    return valid.sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function validateModelEndpoint(
  metadata: ModelConnectionMetadata,
  allowedOrigins: readonly string[] = [],
) {
  const endpoint = metadata.endpoint ?? nativeEndpoints[metadata.provider];
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new CommandError("conflict", "Invalid model endpoint");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /\\|\/(?:\.|\.\.)(?:\/|$)/.test(endpoint) ||
    /%2f|%5c|%2e/i.test(url.pathname)
  )
    throw new CommandError(
      "conflict",
      "Model endpoint must use HTTPS without embedded credentials",
    );
  const defaultURL = new URL(nativeEndpoints[metadata.provider]);
  if (url.origin !== defaultURL.origin && !allowedOrigins.includes(url.origin))
    throw new CommandError(
      "forbidden",
      `This installation does not allow ${url.origin}. An operator adds it to modelAllowedOrigins in the Helm values.`,
    );
  if (
    url.origin === defaultURL.origin &&
    url.pathname.replace(/\/$/, "") !== defaultURL.pathname.replace(/\/$/, "")
  )
    throw new CommandError("conflict", "Use the provider's native endpoint");
  return url.toString().replace(/\/$/, "");
}

export function createProviderModel(
  provider: ModelProvider,
  id: string,
  settings: Record<string, unknown>,
  preferChat = false,
) {
  if (provider === "anthropic") return anthropicModel(id, settings);
  if (provider === "deepseek") return deepseekModel(id, settings);
  if (provider === "google") return googleModel(id, settings);
  return preferChat ? openaiChatModel(id, settings) : openaiResponsesModel(id, settings);
}

export function createNativeModel(
  connection: ResolvedModelConnection,
  modelId: string,
  extra?: { reasoningEffort?: "low" | "medium" | "high" | undefined },
) {
  const provider = connection.provider ?? "openai";
  const id = modelIdInput.parse(modelId);
  if (id.startsWith(`${provider}/`))
    throw new CommandError("conflict", "Select the provider model ID without a provider prefix");
  const base = {
    apiKey: connection.apiKey,
    ...(connection.baseURL ? { baseURL: connection.baseURL } : {}),
  };
  if (provider !== "openai") return createProviderModel(provider, id, base);
  const preset = openaiResponsesOptions.get(id);
  const reasoning = extra?.reasoningEffort ?? preset?.reasoningEffort;
  return createProviderModel(
    "openai",
    id,
    {
      ...base,
      ...(preset ? { store: preset.store } : {}),
      ...(reasoning ? { reasoningEffort: reasoning } : {}),
    },
    !preset,
  );
}
