import type { EnvironmentSettingsView, EnvironmentWrite } from "#domain/project/environment";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import {
  discardEnvironmentSave,
  getEnvironment,
  saveEnvironment,
} from "../server-functions/environments";
import { serverCall } from "../server-functions/result";
import type { EnvironmentPhase } from "./settings-state";

export async function runLoadEnvironment(
  projectID: string,
  scope: EnvironmentSettingsView["environment"],
): Promise<
  | { ok: true; value: EnvironmentSettingsView; phase: EnvironmentPhase }
  | { ok: false; phase: EnvironmentPhase }
> {
  try {
    const value = await serverCall(getEnvironment({ data: [projectID, scope] }));
    return { ok: true, value, phase: { kind: "ready" } };
  } catch (cause) {
    return {
      ok: false,
      phase: {
        kind: "load-error",
        message:
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.envLoadError"),
      },
    };
  }
}

export async function runDiscardEnvironmentSave(
  projectID: string,
  scope: EnvironmentSettingsView["environment"],
  commandID: string,
  currentRetry: EnvironmentWrite | undefined,
): Promise<
  | { ok: true; value: EnvironmentSettingsView; phase: EnvironmentPhase }
  | { ok: false; phase: EnvironmentPhase }
> {
  try {
    const value = await serverCall(discardEnvironmentSave({ data: [projectID, scope, commandID] }));
    return {
      ok: true,
      value,
      phase: { kind: "ready", notice: t("settingsCore.envDiscardNotice") },
    };
  } catch {
    return {
      ok: false,
      phase: {
        kind: "ready",
        pendingRetry: currentRetry,
        error: t("settingsCore.envDiscardError"),
      },
    };
  }
}

export async function runSaveEnvironment(
  projectID: string,
  scope: EnvironmentSettingsView["environment"],
  input: EnvironmentWrite,
): Promise<
  | { ok: true; value: EnvironmentSettingsView; phase: EnvironmentPhase }
  | { ok: false; latest?: EnvironmentSettingsView | undefined; phase: EnvironmentPhase }
> {
  try {
    const value = await serverCall(saveEnvironment({ data: [projectID, scope, input] }));
    return {
      ok: true,
      value,
      phase: {
        kind: "ready",
        notice: t("settingsCore.envSaveNotice"),
      },
    };
  } catch (cause) {
    const latest = await serverCall(getEnvironment({ data: [projectID, scope] })).catch(
      () => undefined,
    );
    const keepRetry = !latest || (latest.pending && latest.pendingCommandID === input.commandID);
    return {
      ok: false,
      latest,
      phase: {
        kind: "ready",
        pendingRetry: keepRetry ? input : undefined,
        error:
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.envSaveError"),
      },
    };
  }
}
