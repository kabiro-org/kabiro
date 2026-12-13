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

const FRESH_AUTH_ERROR = "Sign in again before changing protected settings";

export const isFreshAuthRequiredError = (cause: unknown): boolean =>
  cause instanceof Error && cause.message.includes(FRESH_AUTH_ERROR);

export function formatConnectionSaveError(cause: unknown): string {
  if (isFreshAuthRequiredError(cause)) return t("settingsCore.reauthDescription");
  return cause instanceof Error
    ? plainErrorMessage(cause.message)
    : t("settingsCore.modelsSaveConnectionFailed");
}

function endpointOrigin(endpoint: string | null | undefined) {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

const probeExplanationKeys: Record<
  Exclude<ModelProbeResult["status"], "unavailable">,
  TranslationKey
> = {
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
  if (status === "unavailable") {
    const custom = endpointOrigin(endpoint);
    return custom
      ? t("settingsCore.modelsProbeUnavailableCustom", { origin: custom })
      : t("settingsCore.modelsProbeUnavailableDefault");
  }
  return t(probeExplanationKeys[status]);
}

export type Catalogue = Extract<
  Awaited<ReturnType<typeof getModelConnections>>,
  { ok: true }
>["value"];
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

export function connectionLabel(connection: {
  provider: ModelProvider;
  endpoint: string | null;
  connectionID: string;
}): string {
  const host = connection.endpoint ? new URL(connection.endpoint).host : connection.provider;
  return `${host.endsWith(".openai.azure.com") ? `Azure · ${host.replace(/\.openai\.azure\.com$/, "")}` : host} · ${connection.connectionID.slice(0, 6)}`;
}

export function upsertCatalogueConnection(
  previous: Catalogue | undefined,
  saved: ModelConnectionView,
): Catalogue | undefined {
  if (!previous) return previous;
  return {
    ...previous,
    connections: [
      ...previous.connections.filter((entry) => entry.connectionID !== saved.connectionID),
      saved,
    ],
  };
}

export function initialRoleDraft(
  data: Catalogue,
  settings: ModelSettingsView,
  roleName: ModelRole,
): RoleDraftState {
  const role = data.roles.find((entry) => entry.role === roleName)?.active;
  const environment = data.deployment.find((entry) => entry.role === roleName && entry.configured);
  const available = data.connections.filter((entry) => entry.configured);
  return {
    connectionID:
      role?.connectionID ??
      environment?.connectionID ??
      (available.length === 1 ? available[0]?.connectionID : undefined) ??
      "",
    model: role?.modelId ?? environment?.modelId ?? "",
    custom: false,
    reasoning:
      roleName === "planning"
        ? (settings.rules.planning.reasoningEffort ?? "medium")
        : settings.rules.build.reasoningEffort,
    dirty: false,
  };
}

export function availableModelsForRole(input: {
  data: Catalogue;
  role: ModelRole;
  model: string;
  provider: ModelProvider | undefined;
}): string[] {
  const active = input.data.roles.find((entry) => entry.role === input.role)?.active;
  const deployment = input.data.deployment.find(
    (entry) => entry.role === input.role && entry.configured,
  );
  const activeProvider = input.data.connections.find(
    (entry) => entry.connectionID === active?.connectionID,
  )?.provider;
  return [
    ...new Set([
      ...(input.model ? [input.model] : []),
      ...(active?.modelId && activeProvider === input.provider ? [active.modelId] : []),
      ...(deployment?.modelId && deployment.provider === input.provider
        ? [deployment.modelId]
        : []),
      ...(input.data.providers.find((entry) => entry.provider === input.provider)?.models ?? []),
    ]),
  ];
}

export function describeRoleAccessStatus(input: {
  checking: boolean;
  active: Catalogue["roles"][number] | undefined;
  deploymentConfigured: boolean;
  endpoint: string | null | undefined;
}): string {
  if (input.checking) return t("settingsCore.modelsStatusChecking");
  const check = input.active?.check;
  if (check?.result && check.result.status !== "ready")
    return t("settingsCore.modelsStatusFailed", {
      explanation: modelProbeExplanation(check.result.status, input.endpoint),
    });
  if (check?.result?.status === "ready") return t("settingsCore.modelsStatusChecked");
  return input.active?.active || input.deploymentConfigured
    ? t("settingsCore.modelsStatusNotChecked")
    : t("common.notConfigured");
}
