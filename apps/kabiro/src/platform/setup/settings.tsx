import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type { SetupInspectionView, SetupTask, SetupTaskView } from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { EnvironmentEditor } from "../../coding/environments/variable-row";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import { getEnvironment, saveEnvironment } from "../server-functions/coding";
import {
  commitProjectSetup,
  getSetupInspection,
  getSetupReadiness,
  proposeProjectSetup,
  retrySetupTask,
  startSetupInspection,
} from "../server-functions/platform";

type SetupProposal = Awaited<ReturnType<typeof proposeProjectSetup>>;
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
  fetchFn: (opts: { data: string; signal?: AbortSignal }) => Promise<T>,
  errorKey: TranslationKey,
  onSuccess?: () => void,
) =>
  createAsyncRead<T>({
    scope,
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: (projectID, signal) => fetchFn({ data: projectID, ...(signal ? { signal } : {}) }),
    fallbackError: t(errorKey),
    formatError: () => t(errorKey),
    ...(onSuccess ? { onSuccess } : {}),
  });

const Spinner = (p: { text: string; boxed?: boolean }) => (
  <div
    class={`flex items-center gap-2.5 text-xs text-ink-muted${p.boxed ? " rounded-sm border border-line-subtle bg-subpane px-4 py-3" : ""}`}
    aria-live="polite"
  >
    <span
      class="size-3.5 flex-none animate-spin rounded-full border border-line-default border-t-river-deep motion-reduce:animate-none"
      aria-hidden="true"
    />
    <span>{p.text}</span>
  </div>
);

async function saveEnteredEnvVars(
  projectID: string,
  current: SetupProposal,
  drafts: Record<string, string>,
) {
  const combined = new Map<string, string>();
  for (const h of current.envVars) {
    const val = (Object.hasOwn(drafts, h.name) ? (drafts[h.name] ?? "") : h.defaultValue).trim();
    if (val) combined.set(h.name, val);
  }
  for (const [k, raw] of Object.entries(drafts)) if (raw.trim()) combined.set(k, raw.trim());
  const entries = [...combined.entries()].map(([name, value]) => ({ name, value }));
  if (!entries.length) return;
  for (const environment of ["development", "main-preview"] as const) {
    const existing = await getEnvironment({ data: { id: projectID, input: environment } }).catch(
      () => null,
    );
    if (!existing) continue;
    const names = new Set(existing.variables.map((v) => v.name));
    const additions = entries.filter((e) => !names.has(e.name));
    if (!additions.length) continue;
    await saveEnvironment({
      data: {
        projectId: projectID,
        environment,
        input: {
          commandID: crypto.randomUUID(),
          version: existing.version,
          variables: [
            ...existing.variables.map(({ name, runtime, verification }) => ({
              name,
              runtime,
              verification,
            })),
            ...additions.map((a) => ({ ...a, runtime: true, verification: true })),
          ],
        },
      },
    });
  }
}

export function SetupConfigurationStatus(props: {
  active?: boolean | undefined;
  projectID: string;
  expectInspection?: boolean | undefined;
  children?: ((state: () => SetupConfigurationState) => JSX.Element) | undefined;
}) {
  const opts = { fallbackError: t("settingsCore.setupUnavailable") };
  const check = createSettingsAction(opts);
  const commitAction = createSettingsAction(opts);
  const [prUrl, setPrUrl] = createSignal(() => {
    void props.projectID;
    return "";
  });
  const [envDrafts, setEnvDrafts] = createSignal<Record<string, string>>(() => {
    void props.projectID;
    return {};
  });
  const activeScope = () =>
    props.projectID && props.active !== false ? props.projectID : undefined;

  const inspection = setupRead<SetupInspectionView | null>(
    activeScope,
    getSetupInspection,
    "settingsCore.setupInspectionUnavailable",
  );
  const proposal = setupRead<SetupProposal | null>(
    () => (inspection.data()?.state === "failed" ? activeScope() : undefined),
    proposeProjectSetup,
    "settingsCore.setupInspectionUnavailable",
  );

  async function applySetup(mode: "main" | "pr") {
    const [projectID, current] = [props.projectID, proposal.data()];
    if (!current) return;
    setPrUrl("");
    await commitAction.run(async () => {
      await saveEnteredEnvVars(projectID, current, envDrafts());
      const files = current.files
        .filter((f) => f.action === "create")
        .map(({ path, content }) => ({ path, content }));
      const out = await commitProjectSetup({
        data: { id: projectID, input: { mode, ...(files.length ? { files } : {}) } },
      });
      if (props.projectID !== projectID) return;
      setEnvDrafts({});
      if (out.prUrl) setPrUrl(out.prUrl);
      if (out.inspection) inspection.mutate(out.inspection);
    });
  }

  const configState = (): SetupConfigurationState => {
    const st = inspection.data()?.state;
    return st === "complete"
      ? "ready"
      : st === "failed" || check.error() || inspection.error()
        ? "needs-setup"
        : "loading";
  };

  return (
    <>
      <Show
        when={props.expectInspection && !inspection.data() && !inspection.error() && !check.error()}
      >
        <Spinner text={t("settingsCore.setupInspectingRepository")} boxed />
      </Show>
      <Show when={inspection.data()?.state === "failed" || check.error() || inspection.error()}>
        <div class="grid gap-3 border-y border-line-subtle py-4 text-sm">
          <Show
            when={!proposal.data() && proposal.loading() && inspection.data()?.state === "failed"}
          >
            <Spinner text={t("settingsCore.setupGeneratingProposal")} />
          </Show>
          <Show
            when={
              proposal.data()?.missingFiles.length ||
              (!proposal.loading() && inspection.data()?.failure)
            }
          >
            <p class="m-0 text-ink-muted leading-[var(--leading-body)]">
              {proposal.data()?.missingFiles.length
                ? t("settingsCore.setupMissingFilesNotice", {
                    files: proposal.data()?.missingFiles.join(", ") ?? "",
                  })
                : plainErrorMessage(inspection.data()?.failure ?? "")}
            </p>
          </Show>
          <Show when={proposal.data()}>
            {(p) => (
              <div class="grid gap-3 border-t border-line-subtle pt-3 text-xs">
                <strong class="text-sm text-ink">{t("settingsCore.setupAutoProposalTitle")}</strong>
                <dl class="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  <dt class="text-ink-muted">{t("settingsCore.setupAutoProposalStack")}</dt>
                  <dd class="m-0 font-mono text-ink">{p().stackLabel}</dd>
                  <Show when={p().apps.length > 0}>
                    <dt class="text-ink-muted">{t("settingsCore.setupAutoProposalApps")}</dt>
                    <dd class="m-0 font-mono text-ink">
                      {p()
                        .apps.map((a) => `${a.label} (:${a.port})`)
                        .join(", ")}
                    </dd>
                  </Show>
                </dl>
                <EnvironmentEditor
                  mode="setup"
                  hints={p().envVars}
                  values={envDrafts()}
                  disabled={commitAction.busy() || check.busy()}
                  onChange={(name, value) => setEnvDrafts((prev) => ({ ...prev, [name]: value }))}
                  onMergeEntries={(entries) =>
                    setEnvDrafts((prev) => ({
                      ...prev,
                      ...Object.fromEntries(entries.map((e) => [e.name, e.value])),
                    }))
                  }
                />
                <div class="grid divide-y divide-line-subtle border-y border-line-subtle">
                  <For each={p().files} keyed={(f) => f.path}>
                    {(file) => (
                      <details class="bg-transparent py-1.5">
                        <summary class="cursor-pointer font-mono text-xs text-ink">
                          {file().path}{" "}
                          <span class="text-ink-muted">
                            (
                            {t(
                              file().action === "create"
                                ? "settingsCore.setupFileNew"
                                : "settingsCore.setupFileKept",
                            )}
                            )
                          </span>
                        </summary>
                        <pre class="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-ink-muted">
                          {file().content}
                        </pre>
                      </details>
                    )}
                  </For>
                </div>
                <div class="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    class="primary-button"
                    type="button"
                    disabled={commitAction.busy() || check.busy()}
                    onClick={() => void applySetup("main")}
                  >
                    {t(
                      commitAction.busy()
                        ? "settingsCore.setupCommitting"
                        : "settingsCore.setupCommitMain",
                    )}
                  </button>
                  <button
                    class="quiet-button"
                    type="button"
                    disabled={commitAction.busy() || check.busy()}
                    onClick={() => void applySetup("pr")}
                  >
                    {t("settingsCore.setupCommitPr")}
                  </button>
                </div>
              </div>
            )}
          </Show>
          <Show when={prUrl()}>
            <p class="m-0 text-xs text-ink">
              {t("settingsCore.setupPrOpened")}{" "}
              <a class="underline" href={prUrl()} target="_blank" rel="noreferrer">
                {t("settingsCore.setupOpenPr")} ↗
              </a>
            </p>
          </Show>
          <Show
            when={check.error() || commitAction.error() || inspection.error() || proposal.error()}
          >
            <p class="form-error m-0" role="alert">
              {check.error() || commitAction.error() || inspection.error() || proposal.error()}
            </p>
          </Show>
          <div class="flex flex-wrap items-center gap-2">
            <button
              class="quiet-button"
              type="button"
              disabled={check.busy()}
              onClick={() => {
                const pid = props.projectID;
                void check.run(async () => {
                  const next = await startSetupInspection({ data: pid });
                  if (props.projectID === pid) inspection.mutate(next);
                });
              }}
            >
              {t(
                check.busy() ? "settingsCore.setupInspecting" : "settingsCore.setupInspectProject",
              )}
            </button>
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
  const [retryError, setRetryError] = createSignal("");
  const [retrying, setRetrying] = createSignal<SetupTask>();
  const readiness = setupRead<SetupTaskView[]>(
    () => (props.projectID && props.active !== false ? props.projectID : undefined),
    getSetupReadiness,
    "settingsCore.setupReadinessUnavailable",
    () => setRetryError(""),
  );
  const rows = () => readiness.data() ?? [];
  const error = () => retryError() || readiness.error();

  async function retry(task: SetupTask) {
    if (retrying()) return;
    const pid = props.projectID;
    setRetrying(task);
    setRetryError("");
    try {
      const value = await retrySetupTask({ data: { id: pid, input: task } });
      if (props.projectID === pid) readiness.mutate(value);
    } catch {
      setRetryError(t("settingsCore.setupReadinessRetryFailed"));
    } finally {
      setRetrying(undefined);
    }
  }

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
      </Show>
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
