import { createSignal, For, Show } from "solid-js";
import type { SetupInspectionView, SetupTask, SetupTaskView } from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  getSetupInspection,
  getSetupReadiness,
  retrySetupTask,
  startSetupInspection,
} from "../server-functions/platform";

const taskLabelKeys: Record<SetupTask, TranslationKey> = {
  configuration: "settingsCore.setupTaskConfiguration",
  "development-secrets": "settingsCore.setupTaskDevSecrets",
  "preview-secrets": "settingsCore.setupTaskPreviewSecrets",
  protection: "settingsCore.setupTaskProtection",
  hook: "settingsCore.setupTaskHook",
  wiki: "settingsCore.setupTaskWiki",
  "main-preview": "settingsCore.setupTaskMainPreview",
};

const taskStateKeys: Record<SetupTaskView["state"], TranslationKey> = {
  pending: "common.statePending",
  running: "settingsCore.setupTaskStateRunning",
  ready: "settingsCore.setupTaskStateReady",
  failed: "common.stateFailed",
};

export function SetupConfigurationStatus(props: {
  active?: boolean | undefined;
  projectID: string;
}) {
  const check = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const inspection = createLiveQuery<SetupInspectionView | null>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:inspection:${scope}`,
    fetch: (projectID, signal) =>
      getSetupInspection({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupInspectionUnavailable"),
    formatError: () => t("settingsCore.setupInspectionUnavailable"),
  });

  async function recheck() {
    const projectID = props.projectID;
    await check.run(async () => {
      const next = await startSetupInspection({
        data: [projectID, { id: crypto.randomUUID(), answers: {} }],
      });
      if (props.projectID === projectID) inspection.mutate(next);
    });
  }

  return (
    <Show when={inspection.data()?.state === "failed" || check.error()}>
      <div class="grid gap-2 rounded-md border border-line-default bg-panel p-3.5 text-sm">
        <Show when={inspection.data()?.failure}>
          <p class="m-0 text-ink-muted leading-[var(--leading-body)]">
            {plainErrorMessage(inspection.data()?.failure ?? "")}
          </p>
        </Show>
        <Show when={check.error()}>
          <p class="form-error m-0" role="alert">
            {check.error()}
          </p>
        </Show>
        <div class="flex flex-wrap items-center gap-2">
          <button
            class="quiet-button"
            type="button"
            disabled={check.busy()}
            onClick={() => void recheck()}
          >
            {t(check.busy() ? "settingsCore.setupInspecting" : "settingsCore.setupInspectProject")}
          </button>
        </div>
      </div>
    </Show>
  );
}

export function SetupReadiness(props: {
  active?: boolean | undefined;
  projectID: string;
  canRetry?: boolean;
}) {
  const [retryError, setRetryError] = createSignal("");
  const [retrying, setRetrying] = createSignal<SetupTask>();

  const readiness = createLiveQuery<SetupTaskView[]>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:readiness:${scope}`,
    fetch: (projectID, signal) =>
      getSetupReadiness({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupReadinessUnavailable"),
    formatError: () => t("settingsCore.setupReadinessUnavailable"),
    onSuccess: () => setRetryError(""),
  });
  const rows = () => readiness.data() ?? [];
  const error = () => retryError() || readiness.error();

  async function retry(task: SetupTask) {
    if (retrying()) return;
    const projectID = props.projectID;
    setRetrying(task);
    setRetryError("");
    try {
      const value = await retrySetupTask({ data: [projectID, task] });
      if (props.projectID === projectID) readiness.mutate(value);
    } catch {
      setRetryError(t("settingsCore.setupReadinessRetryFailed"));
    } finally {
      setRetrying(undefined);
    }
  }

  return (
    <section class="setup-readiness" aria-label={t("settingsCore.setupReadinessAria")}>
      <p>
        {t(
          rows().length > 0 && rows().every((r) => r.state === "ready")
            ? "settingsCore.setupReadinessComplete"
            : "settingsCore.setupReadinessInProgress",
        )}
      </p>
      <Show when={props.canRetry === false && rows().some((r) => r.state === "failed")}>
        <p class="model-settings-note">{t("settingsCore.setupReadinessAskManager")}</p>
      </Show>
      <ul class="list-none m-0 p-0 grid gap-3">
        <For each={rows()} keyed={(r) => r.task}>
          {(row) => (
            <li class="group flex items-start gap-3 text-sm" data-state={row().state}>
              <span
                class="setup-task-indicator size-4 border border-line-default rounded-full flex-none grid place-items-center group-data-[state=running]:border-t-river-deep group-data-[state=running]:animate-spin motion-reduce:animate-none group-data-[state=ready]:text-river-deep group-data-[state=ready]:border-transparent"
                role="img"
                aria-label={t(taskStateKeys[row().state])}
              >
                {row().state === "ready" ? "✓" : row().state === "failed" ? "!" : ""}
              </span>
              <span class="flex-1">
                {t(taskLabelKeys[row().task])}
                <Show when={row().failure && row().state === "failed"}>
                  <small class="block text-ink-muted mt-1">
                    {plainErrorMessage(row().failure ?? "")}
                  </small>
                </Show>
              </span>
              <Show when={row().state === "failed" && props.canRetry !== false}>
                <button
                  class="quiet-button"
                  type="button"
                  disabled={Boolean(retrying())}
                  onClick={() => void retry(row().task)}
                >
                  {t(retrying() === row().task ? "settingsCore.setupRetrying" : "common.retry")}
                </button>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={error()}>
        <div class="control-actions">
          <p class="form-error" role="alert">
            {error()}
          </p>
          <button
            class="quiet-button"
            type="button"
            disabled={readiness.loading()}
            onClick={() => {
              setRetryError("");
              void readiness.reload();
            }}
          >
            {t(
              readiness.loading()
                ? "settingsCore.setupReadinessChecking"
                : "settingsCore.setupReadinessRetryStatus",
            )}
          </button>
        </div>
      </Show>
    </section>
  );
}

export function ProjectSetupSettings(props: {
  active?: boolean | undefined;
  projectID: string;
  userID: string;
  canManage: boolean;
}) {
  return (
    <section class="setup-settings grid gap-5" aria-label={t("settingsCore.setupSettingsAria")}>
      <Show when={props.canManage}>
        <SetupConfigurationStatus active={props.active} projectID={props.projectID} />
      </Show>
      <SetupReadiness
        active={props.active}
        projectID={props.projectID}
        canRetry={props.canManage}
      />
    </section>
  );
}
