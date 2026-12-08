import type { Setter } from "solid-js";
import {
  type ComputeTier,
  type ExecutionPolicy,
  executionPolicy,
} from "#domain/conversation/execution-policy";
import type { currentComputeView, UsageSettingsView } from "#domain/conversation/usage-view";
import { formatCurrency, formatNumber, type TranslationKey, t } from "../../app/i18n/client";
import type { SettingsScopeOption } from "../../app/ui/settings-controls";
import { plainErrorMessage } from "../../shared/command-error";
import { serverCall } from "../server-functions/result";
import { getCurrentCompute, getUsage, saveUsage } from "../server-functions/usage";

export const SPENDING_PRESETS = [null, 50, 200, 500] as const;
export const SANDBOX_PRESETS = [null, 2, 5, 10] as const;

export const COMPUTE_TIERS: ReadonlyArray<{
  readonly value: ComputeTier;
  readonly labelKey: TranslationKey;
  readonly specKey: TranslationKey;
  readonly descKey: TranslationKey;
  readonly recommended?: boolean;
}> = [
  {
    value: "small",
    labelKey: "settingsCore.usageComputeTierSmall",
    specKey: "settingsCore.usageComputeTierSmallSpec",
    descKey: "settingsCore.usageComputeTierSmallDesc",
    recommended: true,
  },
  {
    value: "medium",
    labelKey: "settingsCore.usageComputeTierMedium",
    specKey: "settingsCore.usageComputeTierMediumSpec",
    descKey: "settingsCore.usageComputeTierMediumDesc",
  },
  {
    value: "large",
    labelKey: "settingsCore.usageComputeTierLarge",
    specKey: "settingsCore.usageComputeTierLargeSpec",
    descKey: "settingsCore.usageComputeTierLargeDesc",
  },
];

export const PACKING_MODES: ReadonlyArray<{
  readonly value: 100 | 150 | 200;
  readonly labelKey: TranslationKey;
  readonly specKey: TranslationKey;
  readonly descKey: TranslationKey;
}> = [
  {
    value: 100,
    labelKey: "settingsCore.usageOvercommitStrict",
    specKey: "settingsCore.usageOvercommitStrictSpec",
    descKey: "settingsCore.usageOvercommitStrictDesc",
  },
  {
    value: 150,
    labelKey: "settingsCore.usageOvercommitBalanced",
    specKey: "settingsCore.usageOvercommitBalancedSpec",
    descKey: "settingsCore.usageOvercommitBalancedDesc",
  },
  {
    value: 200,
    labelKey: "settingsCore.usageOvercommitHigh",
    specKey: "settingsCore.usageOvercommitHighSpec",
    descKey: "settingsCore.usageOvercommitHighDesc",
  },
];

const USAGE_PURPOSE_KEYS: Readonly<Record<string, TranslationKey>> = {
  coding: "settingsCore.usagePurposeCoding",
  research: "settingsCore.usagePurposeResearch",
  requirements: "settingsCore.usagePurposeRequirements",
  wiki: "settingsCore.usagePurposeWiki",
  setup: "settingsCore.usagePurposeSetup",
  probe: "settingsCore.usagePurposeProbe",
  learning: "settingsCore.usagePurposeLearning",
};

const COMPUTE_KIND_KEYS: Readonly<Record<string, TranslationKey>> = {
  development: "settingsCore.usageComputeKindDevelopment",
  personal: "settingsCore.usageComputeKindPersonal",
  ticket: "settingsCore.usageComputeKindTicket",
  staging: "settingsCore.usageComputeKindStaging",
  verification: "settingsCore.usageComputeKindVerification",
  publication: "settingsCore.usageComputeKindPublication",
};

export function formatCpu(cpuMilli: number): string {
  const cores = cpuMilli / 1000;
  return `${Number.isInteger(cores) ? cores : Number(cores.toFixed(2))} vCPU`;
}

export function formatMemory(memoryMiB: number): string {
  if (memoryMiB >= 1024 && memoryMiB % 256 === 0) {
    const gib = memoryMiB / 1024;
    return `${Number.isInteger(gib) ? gib : Number(gib.toFixed(2))} GiB`;
  }
  return `${memoryMiB} MiB`;
}

export const usd = (nano: string) =>
  formatCurrency(Number(nano) / 1_000_000_000, "USD", { maximumFractionDigits: 4 });

export const tokens = (count: string) => formatNumber(Number(count));

export function localizeUsagePurpose(purpose: string): string {
  const key = USAGE_PURPOSE_KEYS[purpose];
  return key ? t(key) : purpose;
}

export function localizeComputeKind(kind: string): string {
  const key = COMPUTE_KIND_KEYS[kind];
  return t(key ?? "settingsCore.usageComputeKindSandbox");
}

export function samePolicy(left: ExecutionPolicy, right: ExecutionPolicy) {
  return (
    left.codingUSD === right.codingUSD &&
    left.finishPercent === right.finishPercent &&
    left.sandboxes === right.sandboxes &&
    left.cpuMilli === right.cpuMilli &&
    left.memoryMiB === right.memoryMiB &&
    left.computeTier === right.computeTier &&
    left.overcommitPercent === right.overcommitPercent
  );
}

export const pillClass = (active: boolean) =>
  `inline-flex h-8 min-h-0 items-center px-3 rounded-pill border text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-accent text-river-deep"
      : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"
  }`;

export const presetCardClass = (active: boolean) =>
  `flex flex-col items-start gap-1 p-3.5 rounded-md border text-left transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-[color-mix(in_srgb,var(--material-accent)_55%,var(--material-card))] shadow-card"
      : "border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] hover:border-line-strong hover:bg-[color-mix(in_srgb,var(--material-panel)_60%,transparent)]"
  }`;

export function resolveUsageAuthority(
  activeProjectID: string | undefined,
  current: UsageSettingsView | undefined,
) {
  if (!activeProjectID) {
    return {
      label: t("settingsCore.authorityKabiroAdmin"),
      tone: "system" as const,
      detail: t("settingsCore.usageAuthorityKabiroDetail"),
    };
  }
  if (!current) {
    return {
      label: t("common.loading"),
      tone: "readonly" as const,
      detail: t("settingsCore.usageAuthorityLoadingDetail"),
    };
  }
  if (!current.canEdit) {
    return {
      label: t("settingsCore.usageAuthorityViewOnlyLabel"),
      tone: "readonly" as const,
      detail: t("settingsCore.usageAuthorityViewOnlyDetail"),
    };
  }
  return {
    label: t("settingsCore.usageAuthorityProjectLabel"),
    tone: "project" as const,
    detail: t("settingsCore.usageAuthorityProjectDetail"),
  };
}

export type CurrentComputeSnapshot = ReturnType<typeof currentComputeView.parse>;

export type RetryUsageSave = {
  commandID: string;
  version: number;
  policy: ExecutionPolicy;
  timezone?: string;
};

export function initialUsagePolicyFor(
  value: UsageSettingsView,
  activeProjectID: string | undefined,
): ExecutionPolicy {
  return activeProjectID
    ? (value.project ??
        executionPolicy.parse({
          finishPercent: value.kabiro.finishPercent,
          computeTier: value.kabiro.computeTier,
          overcommitPercent: value.kabiro.overcommitPercent,
        }))
    : value.kabiro;
}

export function buildUsageScopeOptions(
  effectiveProjectID: string | undefined,
  projectName: string | undefined,
  systemManager: boolean | undefined,
): SettingsScopeOption<"project" | "system">[] {
  const items: SettingsScopeOption<"project" | "system">[] = [];
  if (effectiveProjectID) {
    items.push({
      id: "project",
      label: t("settingsCore.navGroupProject", {
        name: projectName ?? t("settingsCore.usageActiveProjectFallback"),
      }),
    });
  }
  if (systemManager || !effectiveProjectID) {
    items.push({ id: "system", label: t("settingsCore.usageScopeKabiro") });
  }
  return items;
}

export function subscribeComputeRefresh(
  target: string | null,
  isCurrent: () => boolean,
  onCompute: Setter<CurrentComputeSnapshot | undefined>,
) {
  let disposed = false;
  let refreshing = false;
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const value = await serverCall(getCurrentCompute({ data: [target] }));
      if (!disposed && isCurrent()) onCompute(value);
    } catch {
      if (!disposed && isCurrent()) onCompute(undefined);
    } finally {
      refreshing = false;
    }
  };
  void refresh();
  const onVisible = () => {
    if (document.visibilityState === "visible" && isCurrent()) void refresh();
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    disposed = true;
    document.removeEventListener("visibilitychange", onVisible);
  };
}

export function isClientValidationError(cause: unknown): boolean {
  const status =
    typeof cause === "object" && cause !== null && "status" in cause
      ? Number((cause as { status?: unknown }).status)
      : 0;
  return status >= 400 && status < 500;
}

export async function submitUsagePolicy(params: {
  target: string | null;
  retry: RetryUsageSave;
  isCurrent: () => boolean;
  onSuccess: (value: UsageSettingsView) => void;
  onClientError: () => void;
  onError: (message: string) => void;
  onBusy: (busy: boolean) => void;
}) {
  params.onBusy(true);
  try {
    await serverCall(saveUsage({ data: [params.target, params.retry] }));
    const value = await serverCall(getUsage({ data: [params.target] }));
    if (!params.isCurrent()) return;
    params.onSuccess(value);
  } catch (cause) {
    if (!params.isCurrent()) return;
    if (isClientValidationError(cause)) params.onClientError();
    params.onError(
      cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsCore.usageSaveFailed"),
    );
  } finally {
    if (params.isCurrent()) params.onBusy(false);
  }
}

export function fetchUsageSnapshot(target: string | null) {
  return serverCall(getUsage({ data: [target] })).then(
    (value) => ({ target, ok: true as const, value }),
    (cause) => ({
      target,
      ok: false as const,
      message:
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.usageUnavailable"),
    }),
  );
}

export async function refreshComputeSilently(
  target: string | null,
  onCompute: Setter<CurrentComputeSnapshot | undefined>,
) {
  try {
    onCompute(await serverCall(getCurrentCompute({ data: [target] })));
  } catch (cause) {
    console.debug("usage: transient compute refresh failed", cause);
  }
}

export function isPresetValue<T>(value: T | null, presets: readonly (T | null)[]): boolean {
  return value !== null && !presets.includes(value);
}

export function createUsageRetry(
  current: UsageSettingsView,
  policy: ExecutionPolicy,
  activeProjectID: string | undefined,
  timezone: string,
): RetryUsageSave {
  return {
    commandID: crypto.randomUUID(),
    version: current.version,
    policy,
    ...(!activeProjectID ? { timezone } : {}),
  };
}

export function isUsagePolicyDirty(
  current: UsageSettingsView | undefined,
  policy: ExecutionPolicy,
  savedPolicy: ExecutionPolicy,
  activeProjectID: string | undefined,
  timezone: string,
  samePolicyFn: (left: ExecutionPolicy, right: ExecutionPolicy) => boolean,
): boolean {
  if (!current?.canEdit) return false;
  return !samePolicyFn(policy, savedPolicy) || (!activeProjectID && timezone !== current.timezone);
}

export function resolveForcedScope(
  projectID: string | undefined,
  systemManager: boolean | undefined,
): "project" | "system" | undefined {
  if (!projectID && systemManager) return "system";
  if (projectID && !systemManager) return "project";
  return undefined;
}

export function lifecycleReadScope(projectID: string | undefined) {
  return projectID
    ? { projectId: projectID, scope: "lifecycle" as const, resourceId: projectID }
    : null;
}
