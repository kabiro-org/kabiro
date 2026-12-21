import {
  codingReasoningInput,
  type ModelConnectionView,
  type ModelProbeResult,
  type ModelProvider,
  type ModelSettingsView,
  type PlanningReasoning,
  planningReasoningInput,
} from "#domain/models";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { SettingsScopeOption } from "../../app/ui/settings-controls";
import type { rpc } from "../../platform/rpc/client";

export type ModelScope = "system" | "project" | "personal";
export type Catalogue = Awaited<ReturnType<typeof rpc.getModelConnections>>;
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

export const REASONING_KEYS: Record<PlanningReasoning, TranslationKey> = {
  low: "common.low",
  medium: "common.medium",
  high: "common.high",
  xhigh: "settingsCore.modelsReasoningXhigh",
  max: "settingsCore.modelsReasoningMax",
};
export const AUTHORITY_KEYS: Record<ModelScope, TranslationKey> = {
  system: "settingsCore.authorityKabiroAdmin",
  project: "settingsCore.modelsAuthorityProjectLabel",
  personal: "settingsCore.modelsAuthorityPersonalLabel",
};

export const roleLabel = (r: ModelRole) => t(r === "planning" ? "common.planning" : "common.build");
export const reasoningSchemaFor = (r: ModelRole) =>
  r === "planning" ? planningReasoningInput : codingReasoningInput;

export const modelScopeOptions = (input: {
  systemManager: boolean;
  projectManager: boolean;
  developer?: boolean | undefined;
  project: { id: string; name: string } | undefined;
}): SettingsScopeOption<ModelScope>[] => [
  ...(input.systemManager
    ? [
        {
          id: "system" as const,
          label: t("settingsCore.modelsScopeKabiroDefaults"),
          hint: t("settingsCore.modelsScopeKabiroDefaultsHint"),
        },
      ]
    : []),
  ...(input.project && input.projectManager
    ? [
        {
          id: "project" as const,
          label: t("common.projectNamed", { name: input.project.name }),
          hint: t("common.projectScopeHint"),
        },
      ]
    : []),
  ...(input.project && input.developer !== false
    ? [
        {
          id: "personal" as const,
          label: t("settingsCore.modelsScopePersonal"),
          hint: t("settingsCore.modelsScopePersonalHint", { name: input.project.name }),
        },
      ]
    : []),
];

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

export function connectionLabel(c: {
  provider: ModelProvider;
  endpoint: string | null;
  connectionID: string;
}): string {
  const host = c.endpoint ? new URL(c.endpoint).host : c.provider;
  return `${host.endsWith(".openai.azure.com") ? `Azure · ${host.replace(/\.openai\.azure\.com$/, "")}` : host} · ${c.connectionID.slice(0, 6)}`;
}

export function initialRoleDraft(
  data: Catalogue,
  settings: ModelSettingsView,
  roleName: ModelRole,
): RoleDraftState {
  const role = data.roles.find((e) => e.role === roleName)?.active;
  const available = data.connections.filter((e) => e.configured);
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
  const active = input.data.roles.find((e) => e.role === input.role)?.active;
  const selected = input.connectionID
    ? input.data.connections.find((e) => e.connectionID === input.connectionID)
    : undefined;
  const provider = selected?.provider ?? input.provider;
  const activeProvider = input.data.connections.find(
    (e) => e.connectionID === active?.connectionID,
  )?.provider;
  return [
    ...new Set([
      ...(input.model ? [input.model] : []),
      ...(active?.modelId && activeProvider === provider ? [active.modelId] : []),
      ...(selected?.discoveredModels ?? []),
      ...(input.data.providers.find((e) => e.provider === provider)?.models ?? []),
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
