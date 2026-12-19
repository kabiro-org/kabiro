import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type { SetupInspectionView, SetupTask, SetupTaskView } from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { SetupEnvironmentEditor } from "../../coding/environments/setup-env-editor";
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

export type SetupConfigurationState = "loading" | "needs-setup" | "ready";

export function SetupConfigurationStatus(props: {
  active?: boolean | undefined;
  projectID: string;
  expectInspection?: boolean | undefined;
  children?: ((state: () => SetupConfigurationState) => JSX.Element) | undefined;
}) {
  const check = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const commitAction = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const [prState, setPrState] = createSignal<{ projectID: string; url: string }>({
    projectID: "",
    url: "",
  });
  const [envDrafts, setEnvDrafts] = createSignal<Record<string, string>>({});
  const [includeWorkImage, setIncludeWorkImage] = createSignal(false);
  const prUrl = () => (prState().projectID === props.projectID ? prState().url : "");

  const envValueFor = (name: string, fallback: string) =>
    Object.hasOwn(envDrafts(), name) ? (envDrafts()[name] ?? "") : fallback;

  const setEnvValue = (name: string, value: string) =>
    setEnvDrafts((prev) => ({ ...prev, [name]: value }));

  const mergeEnvEntries = (entries: readonly { name: string; value: string }[]) =>
    setEnvDrafts((prev) => {
      const next = { ...prev };
      for (const entry of entries) next[entry.name] = entry.value;
      return next;
    });

  async function saveEnteredEnvVars(projectID: string, current: SetupProposal) {
    const combined = new Map<string, string>();
    for (const hint of current.envVars) {
      const val = envValueFor(hint.name, hint.defaultValue).trim();
      if (val.length > 0) combined.set(hint.name, val);
    }
    for (const [name, raw] of Object.entries(envDrafts())) {
      const val = raw.trim();
      if (val.length > 0) combined.set(name, val);
    }
    const entries = [...combined.entries()].map(([name, value]) => ({ name, value }));
    if (entries.length === 0) return;
    for (const targetEnv of ["development", "main-preview"] as const) {
      const existing = await getEnvironment({ data: { id: projectID, input: targetEnv } }).catch(
        () => null,
      );
      if (!existing) continue;
      const existingNames = new Set(existing.variables.map((v) => v.name));
      const additions = entries.filter((e) => !existingNames.has(e.name));
      if (additions.length === 0) continue;
      await saveEnvironment({
        data: {
          projectId: projectID,
          environment: targetEnv,
          input: {
            commandID: crypto.randomUUID(),
            version: existing.version,
            variables: [
              ...existing.variables.map((v) => ({
                name: v.name,
                runtime: v.runtime,
                verification: v.verification,
              })),
              ...additions.map((a) => ({
                name: a.name,
                value: a.value,
                runtime: true,
                verification: true,
              })),
            ],
          },
        },
      }).catch(() => {});
    }
  }

  const inspection = createLiveQuery<SetupInspectionView | null>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:inspection:${scope}`,
    fetch: (projectID, signal) =>
      getSetupInspection({ data: projectID, ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupInspectionUnavailable"),
    formatError: () => t("settingsCore.setupInspectionUnavailable"),
  });

  const proposal = createLiveQuery<SetupProposal | null>({
    scope: () =>
      props.projectID && props.active !== false && inspection.data()?.state === "failed"
        ? props.projectID
        : undefined,
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:proposal:${scope}`,
    fetch: (projectID, signal) =>
      proposeProjectSetup({ data: projectID, ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupInspectionUnavailable"),
    formatError: () => t("settingsCore.setupInspectionUnavailable"),
  });

  async function recheck() {
    const projectID = props.projectID;
    await check.run(async () => {
      const next = await startSetupInspection({ data: projectID });
      if (props.projectID === projectID) inspection.mutate(next);
    });
  }

  async function applySetup(mode: "main" | "pr") {
    const projectID = props.projectID;
    const current = proposal.data();
    if (!current) return;
    setPrState({ projectID, url: "" });
    await commitAction.run(async () => {
      await saveEnteredEnvVars(projectID, current);
      const allFiles = [
        ...current.files,
        ...(includeWorkImage() ? (current.optionalWorkImageFiles ?? []) : []),
      ];
      const files = allFiles
        .filter((f) => f.action === "create")
        .map(({ path, content }) => ({ path, content }));
      const outcome = await commitProjectSetup({
        data: { id: projectID, input: { mode, ...(files.length > 0 ? { files } : {}) } },
      });
      if (props.projectID !== projectID) return;
      if (outcome.prUrl) setPrState({ projectID, url: outcome.prUrl });
      if (outcome.inspection) inspection.mutate(outcome.inspection);
    });
  }

  const configState = (): SetupConfigurationState => {
    const data = inspection.data();
    if (data?.state === "complete") return "ready";
    if (data?.state === "failed" || check.error()) return "needs-setup";
    if (inspection.error()) return "needs-setup";
    return "loading";
  };

  return (
    <>
      <Show
        when={props.expectInspection && !inspection.data() && !inspection.error() && !check.error()}
      >
        <div
          class="flex items-center gap-2.5 rounded-md border border-line-default bg-panel px-4 py-3 text-xs text-ink-muted"
          aria-live="polite"
        >
          <span
            class="size-3.5 flex-none animate-spin rounded-full border border-line-default border-t-river-deep motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>{t("settingsCore.setupInspectingRepository")}</span>
        </div>
      </Show>
      <Show when={inspection.data()?.state === "failed" || check.error()}>
        <div class="grid gap-3 rounded-md border border-line-default bg-panel p-4 text-sm">
          <Show
            when={!proposal.data() && proposal.loading() && inspection.data()?.state === "failed"}
          >
            <div class="flex items-center gap-2.5 text-xs text-ink-muted" aria-live="polite">
              <span
                class="size-3.5 flex-none animate-spin rounded-full border border-line-default border-t-river-deep motion-reduce:animate-none"
                aria-hidden="true"
              />
              <span>{t("settingsCore.setupGeneratingProposal")}</span>
            </div>
          </Show>
          <Show
            when={
              proposal.data()?.missingFiles.length ||
              (!proposal.loading() && inspection.data()?.failure)
            }
          >
            <p class="m-0 text-ink-muted leading-[var(--leading-body)]">
              {proposal.data()?.missingFiles.length
                ? `Missing required configuration files: ${proposal.data()?.missingFiles.join(", ")}. Review the auto-generated setup below and commit it to start your Workspace and System map.`
                : plainErrorMessage(inspection.data()?.failure ?? "")}
            </p>
          </Show>

          <Show when={proposal.data()}>
            {(p) => (
              <div class="grid gap-2.5 rounded-sm border border-line-subtle bg-surface p-3 text-xs">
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
                  <Show when={p().services.length > 0}>
                    <dt class="text-ink-muted">{t("settingsCore.setupAutoProposalServices")}</dt>
                    <dd class="m-0 font-mono text-ink">
                      {p()
                        .services.map((s) => `${s.name} (:${s.port})`)
                        .join(", ")}
                    </dd>
                  </Show>
                </dl>
                <SetupEnvironmentEditor
                  hints={p().envVars}
                  values={envDrafts()}
                  disabled={commitAction.busy() || check.busy()}
                  onChange={setEnvValue}
                  onMergeEntries={mergeEnvEntries}
                />
                <Show when={(p().optionalWorkImageFiles?.length ?? 0) > 0}>
                  <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink">
                    <Checkbox
                      checked={includeWorkImage()}
                      disabled={commitAction.busy() || check.busy()}
                      onCheckedChange={(next) => setIncludeWorkImage(Boolean(next))}
                    />
                    <span>{t("settingsCore.setupAutoProposalWorkImage")}</span>
                  </label>
                </Show>
                <div class="grid gap-1">
                  <For
                    each={[
                      ...p().files,
                      ...(includeWorkImage() ? (p().optionalWorkImageFiles ?? []) : []),
                    ]}
                    keyed={(f) => f.path}
                  >
                    {(file) => (
                      <details class="rounded-xs border border-line-subtle bg-panel px-2.5 py-1.5">
                        <summary class="cursor-pointer font-mono text-xs text-ink">
                          {file().path}{" "}
                          <span class="text-ink-muted">
                            ({file().action === "create" ? "new" : "kept"})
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
                {prUrl()}
              </a>
            </p>
          </Show>
          <Show when={check.error() || commitAction.error()}>
            <p class="form-error m-0" role="alert">
              {check.error() || commitAction.error()}
            </p>
          </Show>
          <div class="flex flex-wrap items-center gap-2">
            <button
              class="quiet-button"
              type="button"
              disabled={check.busy()}
              onClick={() => void recheck()}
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

  const readiness = createLiveQuery<SetupTaskView[]>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:readiness:${scope}`,
    fetch: (projectID, signal) =>
      getSetupReadiness({ data: projectID, ...(signal ? { signal } : {}) }),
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
      const value = await retrySetupTask({ data: { id: projectID, input: task } });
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
