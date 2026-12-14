import type { MastraModelConfig } from "@mastra/core/llm";
import {
  type ModelConnectionMetadata,
  type ModelProvider,
  modelIdInput,
  modelProvider,
} from "#domain/models";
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

function compareModelsNewestFirst(a: string, b: string): number {
  const rank = (id: string) => {
    const match = id.match(/(\d+(?:\.\d+)?)/);
    return match ? Number.parseFloat(match[1] ?? "0") : 0;
  };
  const diff = rank(b) - rank(a);
  if (diff !== 0) return diff;
  return a.localeCompare(b);
}

type ProviderCatalogue = Awaited<ReturnType<typeof loadProviderCatalogue>>;
let cachedProviderCatalogue: Promise<ProviderCatalogue> | undefined;

async function loadProviderCatalogue() {
  const { getProviderConfig } = await import("@mastra/core/llm");
  return modelProvider.options.map((provider) => {
    const upstream = getProviderConfig(provider);
    if (!upstream) throw new Error(`Pinned Mastra provider unavailable: ${provider}`);
    return {
      provider,
      label: upstream.name,
      // The upstream catalogue includes image, embedding, Realtime, and legacy/dated models.
      // These are not candidates for Kabiro's text/tool conversation roles.
      // Explicit deployment/connection model IDs remain separately configurable.
      models: upstream.models
        .filter(
          (id) =>
            modelIdInput.safeParse(id).success &&
            isModernCatalogueModel(id) &&
            (provider !== "openai" ||
              !/^(?:chatgpt-image|gpt-image|gpt-realtime|text-embedding)(?:-|$)/.test(id)) &&
            (provider !== "google" ||
              (!/^(?:lyria|deep-research)(?:-|$)/.test(id) &&
                !/(?:-image|-tts|-live|-embedding|computer-use)(?:-|$)/.test(id))),
        )
        .sort(compareModelsNewestFirst),
    };
  });
}

export function providerCatalogue(): Promise<ProviderCatalogue> {
  if (!cachedProviderCatalogue) {
    const pending = loadProviderCatalogue().catch((error) => {
      if (cachedProviderCatalogue === pending) cachedProviderCatalogue = undefined;
      throw error;
    });
    cachedProviderCatalogue = pending;
  }
  return cachedProviderCatalogue;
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

export async function createAiSdkModel(connection: ResolvedModelConnection, modelId: string) {
  const provider = connection.provider ?? "openai";
  const id = modelIdInput.parse(modelId);
  if (id.startsWith(`${provider}/`))
    throw new CommandError("conflict", "Select the provider model ID without a provider prefix");
  const baseURL = connection.baseURL;
  const responses = modelProviderOptions(connection, id) !== undefined;
  const options = { apiKey: connection.apiKey, ...(baseURL ? { baseURL } : {}) };
  switch (provider) {
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      return createAnthropic(options)(id);
    }
    case "deepseek": {
      const { createDeepSeek } = await import("@ai-sdk/deepseek");
      return createDeepSeek(options)(id);
    }
    case "google": {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      return createGoogleGenerativeAI(options)(id);
    }
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      const sdk = createOpenAI(options);
      return responses ? sdk.responses(id) : sdk.chat(id);
    }
  }
}

export async function nativeModel(
  connection: ResolvedModelConnection,
  modelId: string,
): Promise<MastraModelConfig> {
  const provider = connection.provider ?? "openai";
  const id = modelIdInput.parse(modelId);
  if (id.startsWith(`${provider}/`))
    throw new CommandError("conflict", "Select the provider model ID without a provider prefix");
  if (connection.baseURL || modelProviderOptions(connection, id) !== undefined) {
    return createAiSdkModel(connection, id);
  }
  return { id: `${provider}/${id}` as const, apiKey: connection.apiKey };
}

export function modelProviderOptions(connection: ResolvedModelConnection, modelId: string) {
  if ((connection.provider ?? "openai") !== "openai") return undefined;
  const options = openaiResponsesOptions.get(modelId);
  return options ? { openai: { ...options } } : undefined;
}
