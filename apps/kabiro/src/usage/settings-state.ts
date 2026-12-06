import type { Setter } from "solid-js";
import { type ExecutionPolicy, executionPolicy } from "#domain/conversation/execution-policy";
import type { currentComputeView, UsageSettingsView } from "#domain/conversation/usage-view";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { serverCall } from "../server-functions/result";
import { getCurrentCompute, getUsage, saveUsage } from "../server-functions/usage";
import type { SettingsScopeOption } from "../ui/settings-controls";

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
    if (document.visibilityState === "visible") void refresh();
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    disposed = true;
    document.removeEventListener("visibilitychange", onVisible);
  };
}

function isClientValidationError(cause: unknown): boolean {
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
