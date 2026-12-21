import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type { SetupInspectionView, SetupTask, SetupTaskView } from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";

export type SetupConfigurationState = "loading" | "needs-setup" | "ready";

const TASK_LABELS: Record<SetupTask, TranslationKey> = {
  configuration: "settingsCore.setupTaskConfiguration",
  "development-secrets": "settingsCore.setupTaskDevSecrets",
  "preview-secrets": "settingsCore.setupTaskPreviewSecrets",
  protection: "settingsCore.setupTaskProtection",
  hook: "settingsCore.setupTaskHook",
  wiki: "settingsCore.setupTaskWiki",
  "main-preview": "settingsCore.setupTaskMainPreview",
};
const STATE_LABELS: Record<SetupTaskView["state"], TranslationKey> = {
  pending: "common.statePending",
  running: "settingsCore.setupTaskStateRunning",
  ready: "settingsCore.setupTaskStateReady",
  failed: "common.stateFailed",
};

const setupRead = <T,>(
  scope: () => string | undefined,
  fetchFn: (projectID: string, signal?: AbortSignal) => Promise<T>,
  errorKey: TranslationKey,
  onSuccess?: () => void,
) =>
  createAsyncRead<T>({
    scope,
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: (projectID, signal) => fetchFn(projectID, signal),
    fallbackError: t(errorKey),
    formatError: () => t(errorKey),
    ...(onSuccess ? { onSuccess } : {}),
  });

export function SetupConfigurationStatus(props: {
  active?: boolean | undefined;
  projectID: string;
  expectInspection?: boolean | undefined;
  children?: ((state: () => SetupConfigurationState) => JSX.Element) | undefined;
}) {
  const check = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const inspection = setupRead<SetupInspectionView | null>(
    () => (props.projectID && props.active !== false ? props.projectID : undefined),
    rpc.getSetupInspection,
    "settingsCore.setupInspectionUnavailable",
  );

  const configState = (): SetupConfigurationState => {
    const st = inspection.data()?.state;
    return st === "complete"
      ? "ready"
      : st === "failed" || check.error() || inspection.error()
        ? "needs-setup"
        : "loading";
  };
  const anyError = () => check.error() || inspection.error();

  return (
    <>
      <Show
        when={props.expectInspection && !inspection.data() && !inspection.error() && !check.error()}
      >
        <div
          class="flex items-center gap-2.5 rounded-sm border border-line-subtle bg-subpane px-4 py-3 text-xs text-ink-muted"
          aria-live="polite"
        >
          <span
            class="size-3.5 flex-none animate-spin rounded-full border border-line-default border-t-river-deep motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>{t("settingsCore.setupInspectingRepository")}</span>
        </div>
      </Show>
      <Show when={inspection.data()?.state === "failed" || check.error() || inspection.error()}>
        <div class="grid gap-3 border-y border-line-subtle py-4 text-sm">
          <Show when={inspection.data()?.failure}>
            {(failure) => (
              <p class="m-0 text-ink-muted leading-[var(--leading-body)]">
                {plainErrorMessage(failure())}
              </p>
            )}
          </Show>
          <Show when={anyError()}>
            <p class="form-error m-0" role="alert">
              {anyError()}
            </p>
          </Show>
          <div class="flex flex-wrap items-center gap-2">
            <Button
              variant="quiet"
              size="md"
              disabled={check.busy()}
              onClick={() => {
                const pid = props.projectID;
                void check.run(async () => {
                  const next = await rpc.startSetupInspection(pid);
                  if (props.projectID === pid) inspection.mutate(next);
                });
              }}
            >
              {t(
                check.busy() ? "settingsCore.setupInspecting" : "settingsCore.setupInspectProject",
              )}
            </Button>
          </div>
        </div>
      </Show>
      {props.children?.(configState)}
    </>
  );
}

export function SetupReadiness(props: {
  active?: boolean | undefined;
  projectID: string;
  canRetry?: boolean;
}) {
  const retryAction = createSettingsAction({
    fallbackError: t("settingsCore.setupReadinessRetryFailed"),
  });
  const [retrying, setRetrying] = createSignal<SetupTask>();
  const readiness = setupRead<SetupTaskView[]>(
    () => (props.projectID && props.active !== false ? props.projectID : undefined),
    rpc.getSetupReadiness,
    "settingsCore.setupReadinessUnavailable",
    () => retryAction.clearError(),
  );
  const rows = () => readiness.data() ?? [];
  const error = () => retryAction.error() || readiness.error();

  const retry = (task: SetupTask) => {
    if (retryAction.busy()) return;
    const pid = props.projectID;
    setRetrying(task);
    void retryAction
      .run(async () => {
        const value = await rpc.retrySetupTask({ id: pid, input: task });
        if (props.projectID === pid) readiness.mutate(value);
      })
      .finally(() => setRetrying(undefined));
  };

  return (
    <section
      class="setup-readiness"
      aria-label={t("settingsCore.setupReadinessAria")}
      aria-busy={readiness.loading() ? "true" : "false"}
    >
      <Show
        when={!readiness.loading() || rows().length > 0}
        fallback={<SettingsCardSkeleton rows={3} label={t("common.loading")} />}
      >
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
                  aria-label={t(STATE_LABELS[row().state])}
                >
                  {row().state === "ready" ? "✓" : row().state === "failed" ? "!" : ""}
                </span>
                <span class="flex-1">
                  {t(TASK_LABELS[row().task])}
                  <Show when={row().failure && row().state === "failed"}>
                    <small class="block text-ink-muted mt-1">
                      {plainErrorMessage(row().failure ?? "")}
                    </small>
                  </Show>
                </span>
                <Show when={row().state === "failed" && props.canRetry !== false}>
                  <Button
                    variant="quiet"
                    size="md"
                    disabled={Boolean(retrying())}
                    onClick={() => void retry(row().task)}
                  >
                    {t(retrying() === row().task ? "settingsCore.setupRetrying" : "common.retry")}
                  </Button>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={error()}>
        <div class="control-actions">
          <p class="form-error" role="alert">
            {error()}
          </p>
          <Button
            variant="quiet"
            size="md"
            disabled={readiness.loading()}
            onClick={() => {
              retryAction.clearError();
              void readiness.reload();
            }}
          >
            {t(
              readiness.loading()
                ? "settingsCore.setupReadinessChecking"
                : "settingsCore.setupReadinessRetryStatus",
            )}
          </Button>
        </div>
      </Show>
    </section>
  );
}
