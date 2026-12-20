import type {
  ModelConnectionView,
  ModelProbeResult,
  ModelProvider,
  ModelSettingsView,
  PlanningReasoning,
} from "#domain/models";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { getModelConnections } from "../../platform/server-functions/agents";
import { plainErrorMessage } from "../../shared/command-error";

export const formatConnectionSaveError = (cause: unknown): string =>
  cause instanceof Error
    ? plainErrorMessage(cause.message)
    : t("settingsCore.modelsSaveConnectionFailed");

export type Catalogue = Awaited<ReturnType<typeof getModelConnections>>;
export type ModelRole = "planning" | "build";
export type RoleSelection = {
  connectionID: string;
  modelId: string;
  reasoningEffort?: PlanningReasoning;
};
export type ConnectionDraft = {
  target: ModelConnectionView | undefined;
  provider: ModelProvider;
  apiKey: string;
  endpoint: string;
};
export type RoleDraftState = {
  connectionID: string;
  model: string;
  custom: boolean;
  reasoning: PlanningReasoning;
  dirty: boolean;
  result?: ModelProbeResult | undefined;
};

const PROBE_KEYS: Record<Exclude<ModelProbeResult["status"], "unavailable">, TranslationKey> = {
  ready: "settingsCore.modelsProbeReady",
  "invalid-credentials": "settingsCore.modelsProbeInvalidCredentials",
  "model-denied": "settingsCore.modelsProbeModelDenied",
  "rate-limited": "settingsCore.modelsProbeRateLimited",
  unsupported: "settingsCore.modelsProbeUnsupported",
  timeout: "settingsCore.modelsProbeTimeout",
  stopped: "settingsCore.modelsProbeStopped",
  superseded: "settingsCore.modelsProbeSuperseded",
};

export function modelProbeExplanation(
  status: ModelProbeResult["status"],
  endpoint?: string | null,
): string {
  if (status !== "unavailable") return t(PROBE_KEYS[status]);
  const origin = endpoint ? (URL.parse(endpoint)?.origin ?? endpoint) : undefined;
  return origin
    ? t("settingsCore.modelsProbeUnavailableCustom", { origin })
    : t("settingsCore.modelsProbeUnavailableDefault");
}

export function connectionLabel(connection: {
  provider: ModelProvider;
  endpoint: string | null;
  connectionID: string;
}): string {
  const host = connection.endpoint ? new URL(connection.endpoint).host : connection.provider;
  return `${host.endsWith(".openai.azure.com") ? `Azure · ${host.replace(/\.openai\.azure\.com$/, "")}` : host} · ${connection.connectionID.slice(0, 6)}`;
}

export function initialRoleDraft(
  data: Catalogue,
  settings: ModelSettingsView,
  roleName: ModelRole,
): RoleDraftState {
  const role = data.roles.find((entry) => entry.role === roleName)?.active;
  const available = data.connections.filter((entry) => entry.configured);
  return {
    connectionID:
      role?.connectionID ?? (available.length === 1 ? available[0]?.connectionID : undefined) ?? "",
    model: role?.modelId ?? "",
    custom: false,
    reasoning:
      roleName === "planning"
        ? (settings.reasoning.planning ?? "medium")
        : settings.reasoning.build,
    dirty: false,
  };
}

export function availableModelsForRole(input: {
  data: Catalogue;
  role: ModelRole;
  model: string;
  provider: ModelProvider | undefined;
  connectionID?: string | undefined;
}): string[] {
  const active = input.data.roles.find((entry) => entry.role === input.role)?.active;
  const selected = input.connectionID
    ? input.data.connections.find((entry) => entry.connectionID === input.connectionID)
    : undefined;
  const provider = selected?.provider ?? input.provider;
  const activeProvider = input.data.connections.find(
    (entry) => entry.connectionID === active?.connectionID,
  )?.provider;
  return [
    ...new Set([
      ...(input.model ? [input.model] : []),
      ...(active?.modelId && activeProvider === provider ? [active.modelId] : []),
      ...(selected?.discoveredModels ?? []),
      ...(input.data.providers.find((entry) => entry.provider === provider)?.models ?? []),
    ]),
  ];
}

export function describeRoleAccessStatus(input: {
  checking: boolean;
  active: Catalogue["roles"][number] | undefined;
  endpoint: string | null | undefined;
}): string {
  if (input.checking) return t("settingsCore.modelsStatusChecking");
  const status = input.active?.check?.result?.status;
  if (status && status !== "ready")
    return t("settingsCore.modelsStatusFailed", {
      explanation: modelProbeExplanation(status, input.endpoint),
    });
  if (status === "ready") return t("settingsCore.modelsStatusChecked");
  return t(input.active?.active ? "settingsCore.modelsStatusNotChecked" : "common.notConfigured");
}
