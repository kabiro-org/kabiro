import { createEffect, createSignal, For, Show } from "solid-js";
import type { SetupTask, SetupTaskView } from "#project-domain/setup";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { serverCall } from "../server-functions/result";
import { getSetupReadiness, retrySetupTask } from "../server-functions/setup";

function taskLabel(task: SetupTask): string {
  switch (task) {
    case "configuration":
      return t("settingsCore.setupTaskConfiguration");
    case "development-secrets":
      return t("settingsCore.setupTaskDevSecrets");
    case "preview-secrets":
      return t("settingsCore.setupTaskPreviewSecrets");
    case "protection":
      return t("settingsCore.setupTaskProtection");
    case "hook":
      return t("settingsCore.setupTaskHook");
    case "wiki":
      return t("settingsCore.setupTaskWiki");
    case "main-preview":
      return t("settingsCore.setupTaskMainPreview");
  }
}

function taskStateLabel(state: SetupTaskView["state"]): string {
  switch (state) {
    case "pending":
      return t("settingsCore.setupTaskStatePending");
    case "running":
      return t("settingsCore.setupTaskStateRunning");
    case "ready":
      return t("settingsCore.setupTaskStateReady");
    case "failed":
      return t("settingsCore.setupTaskStateFailed");
  }
}

export function SetupReadiness(props: { projectID: string; canRetry?: boolean }) {
  const [rows, setRows] = createSignal<SetupTaskView[]>([]);
  const [error, setError] = createSignal("");
  const [reading, setReading] = createSignal(false);
  const [retrying, setRetrying] = createSignal<SetupTask>();
  const [refresh, setRefresh] = createSignal(0);
  createEffect(
    () => ({ projectID: props.projectID, refresh: refresh() }),
    ({ projectID }) => {
      let disposed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      async function load() {
        setReading(true);
        try {
          const value = await serverCall(getSetupReadiness({ data: [projectID] }));
          if (disposed) return;
          setRows(value);
          setError("");
          if (
            !value.length ||
            value.some((row) => row.state === "pending" || row.state === "running")
          )
            timer = setTimeout(() => void load(), 2500);
        } catch {
          if (!disposed) setError(t("settingsCore.setupReadinessUnavailable"));
        } finally {
          if (!disposed) setReading(false);
        }
      }
      void load();
      return () => {
        disposed = true;
        if (timer) clearTimeout(timer);
      };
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
                aria-label={taskStateLabel(row().state)}
              >
                {row().state === "ready" ? "✓" : row().state === "failed" ? "!" : ""}
              </span>
              <span class="flex-1">
                {taskLabel(row().task)}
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
