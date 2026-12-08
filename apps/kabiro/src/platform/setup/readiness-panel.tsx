import { createEffect, createSignal, For, Show } from "solid-js";
import type { SetupTask, SetupTaskView } from "#domain/project/setup";
import { type TranslationKey, t } from "../../app/i18n/client";
import { observeKabiroRead } from "../../app/realtime/reads";
import { plainErrorMessage } from "../../shared/command-error";
import { serverCall } from "../server-functions/result";
import { getSetupReadiness, retrySetupTask } from "../server-functions/setup";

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
  pending: "settingsCore.setupTaskStatePending",
  running: "settingsCore.setupTaskStateRunning",
  ready: "settingsCore.setupTaskStateReady",
  failed: "settingsCore.setupTaskStateFailed",
};

export function SetupReadiness(props: {
  active?: boolean | undefined;
  projectID: string;
  canRetry?: boolean;
}) {
  const [rows, setRows] = createSignal<SetupTaskView[]>([]);
  const [error, setError] = createSignal("");
  const [reading, setReading] = createSignal(false);
  const [retrying, setRetrying] = createSignal<SetupTask>();
  const [refresh, setRefresh] = createSignal(0);
  let readGeneration = 0;
  async function loadReadiness(projectID = props.projectID) {
    const generation = ++readGeneration;
    setReading(true);
    try {
      const value = await serverCall(getSetupReadiness({ data: [projectID] }));
      if (props.projectID !== projectID || generation !== readGeneration) return;
      setRows(value);
      setError("");
    } catch {
      if (props.projectID === projectID && generation === readGeneration)
        setError(t("settingsCore.setupReadinessUnavailable"));
    } finally {
      if (props.projectID === projectID && generation === readGeneration) setReading(false);
    }
  }

  // Push reactivity: instant updates whenever `project.setup_readiness` advances (replaces 2.5s timer!)
  const observed = observeKabiroRead(
    () =>
      props.projectID && props.active !== false
        ? { projectId: props.projectID, scope: "lifecycle", resourceId: props.projectID }
        : null,
    async () => {
      await loadReadiness(props.projectID);
    },
  );

  createEffect(
    () => ({ projectID: props.projectID, active: props.active, refresh: refresh() }),
    ({ projectID, active, refresh: count }) => {
      if (active === false) return;
      if (!observed || count > 0) void loadReadiness(projectID);
    },
  );
  async function retry(task: SetupTask) {
    if (retrying()) return;
    const projectID = props.projectID;
    setRetrying(task);
    try {
      const value = await serverCall(retrySetupTask({ data: [projectID, task] }));
      if (props.projectID === projectID) {
        setRows(value);
        setRefresh((value) => value + 1);
      }
    } catch {
      setError(t("settingsCore.setupReadinessRetryFailed"));
    } finally {
      setRetrying(undefined);
    }
  }
  return (
    <section class="setup-readiness" aria-label={t("settingsCore.setupReadinessAria")}>
      <p>
        {rows().length > 0 && rows().every((row) => row.state === "ready")
          ? t("settingsCore.setupReadinessComplete")
          : t("settingsCore.setupReadinessInProgress")}
      </p>
      <Show when={props.canRetry === false && rows().some((row) => row.state === "failed")}>
        <p class="model-settings-note">{t("settingsCore.setupReadinessAskManager")}</p>
      </Show>
      <ul class="list-none m-0 p-0 grid gap-3">
        <For each={rows()} keyed={(row) => row.task}>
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
                  {retrying() === row().task ? t("settingsCore.setupRetrying") : t("common.retry")}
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
            disabled={reading()}
            onClick={() => setRefresh((value) => value + 1)}
          >
            {reading()
              ? t("settingsCore.setupReadinessChecking")
              : t("settingsCore.setupReadinessRetryStatus")}
          </button>
        </div>
      </Show>
    </section>
  );
}
