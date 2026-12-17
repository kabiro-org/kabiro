import { model as anthropicModel } from "@opencode/ai/providers/anthropic";
import { model as deepseekModel } from "@opencode/ai/providers/deepseek";
import { model as googleModel } from "@opencode/ai/providers/google";
import { model as openaiChatModel } from "@opencode/ai/providers/openai/chat";
import { model as openaiResponsesModel } from "@opencode/ai/providers/openai/responses";
import { type ModelConnectionMetadata, type ModelProvider, modelIdInput } from "#domain/models";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "./inference-contracts";

const nativeEndpoints = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  deepseek: "https://api.deepseek.com",
  google: "https://generativelanguage.googleapis.com/v1beta",
} as const satisfies Record<ModelProvider, string>;

// Exact reviewed IDs only. The Sol snapshot is already qualified by
// openCodeModelMetadata; deployment aliases and other snapshots remain unknown.
const openaiResponsesOptions = new Map<string, { store: false; reasoningEffort?: "low" }>([
  ["gpt-6-luna", { reasoningEffort: "low", store: false }],
  ["gpt-6.1-sol", { store: false }],
  ["gpt-6.1-sol-2026-09-29", { store: false }],
]);

const LEGACY_OR_DATED_MODEL_RE =
  /^(?:gpt-3\.5|gpt-4$|gpt-4-turbo|o1(?:-|$))|-\d{4}-\d{2}-\d{2}$|-202\d{5}$/;

export function isModernCatalogueModel(id: string): boolean {
  return !LEGACY_OR_DATED_MODEL_RE.test(id);
}

const PROVIDER_CATALOGUE: ReadonlyArray<{
  provider: ModelProvider;
  label: string;
  models: readonly string[];
}> = [
  {
    provider: "openai",
    label: "OpenAI",
    models: [
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-6-sol",
      "gpt-5.6",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.5",
      "gpt-5.5-pro",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.4-nano",
      "gpt-5.4-pro",
      "gpt-5.3-codex",
      "gpt-5.3-codex-spark",
      "gpt-5.2",
      "gpt-5.2-pro",
      "gpt-5.1",
      "gpt-5",
      "gpt-5-mini",
      "gpt-5-nano",
      "gpt-5-pro",
      "gpt-4.1",
      "gpt-4.1-mini",
      "gpt-4.1-nano",
      "gpt-4o",
      "gpt-4o-mini",
      "o4-mini",
      "o3",
      "o3-mini",
      "o3-pro",
    ],
  },
  {
    provider: "anthropic",
    label: "Anthropic",
    models: [
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-haiku-5-5",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "claude-haiku-4-5",
      "claude-opus-4-5",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
    ],
  },
  {
    provider: "deepseek",
    label: "DeepSeek",
    models: [
      "deepseek-v4-flash",
      "deepseek-v4-flash-vision-exp",
      "deepseek-v4-pro",
      "deepseek-flash",
    ],
  },
  {
    provider: "google",
    label: "Google",
    models: [
      "gemini-4-argon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemma-4-26b-a4b-it",
      "gemma-4-31b-it",
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-3.1-flash-lite-preview",
      "gemini-3.1-pro-preview",
      "gemini-3.1-pro-preview-customtools",
      "gemini-3-flash-preview",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-2.5-pro",
      "gemini-flash-latest",
      "gemini-flash-lite-latest",
      "gemini-omni-flash-preview",
      "gemini-pro-latest",
    ],
  },
];

export async function providerCatalogue() {
  return PROVIDER_CATALOGUE.map((entry) => ({
    provider: entry.provider,
    label: entry.label,
    models: [...entry.models],
  }));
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

export function modelProviderOptions(connection: ResolvedModelConnection, modelId: string) {
  if ((connection.provider ?? "openai") !== "openai") return undefined;
  const options = openaiResponsesOptions.get(modelId);
  return options ? { openai: { ...options } } : undefined;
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
  switch (provider) {
    case "anthropic":
      return anthropicModel(id, base);
    case "deepseek":
      return deepseekModel(id, base);
    case "google":
      return googleModel(id, base);
    case "openai": {
      const preset = openaiResponsesOptions.get(id);
      const settings = {
        ...base,
        ...(preset ? { store: preset.store } : {}),
        ...(extra?.reasoningEffort
          ? { reasoningEffort: extra.reasoningEffort }
          : preset?.reasoningEffort
            ? { reasoningEffort: preset.reasoningEffort }
            : {}),
      };
      return preset ? openaiResponsesModel(id, settings) : openaiChatModel(id, settings);
    }
  }
}
