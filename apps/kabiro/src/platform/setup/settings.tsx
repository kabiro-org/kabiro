import { createSignal, For, Show } from "solid-js";
import type { SetupInspectionView, SetupTask, SetupTaskView } from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  buildProjectSetupImage,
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

export function SetupConfigurationStatus(props: {
  active?: boolean | undefined;
  projectID: string;
}) {
  const check = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const commitAction = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const buildAction = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const [prState, setPrState] = createSignal<{ projectID: string; url: string }>({
    projectID: "",
    url: "",
  });
  const [digestState, setDigestState] = createSignal<{ projectID: string; digest: string }>({
    projectID: "",
    digest: "",
  });
  const prUrl = () => (prState().projectID === props.projectID ? prState().url : "");
  const builtDigest = () =>
    digestState().projectID === props.projectID ? digestState().digest : "";

  const inspection = createLiveQuery<SetupInspectionView | null>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:inspection:${scope}`,
    fetch: (projectID, signal) =>
      getSetupInspection({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupInspectionUnavailable"),
    formatError: () => t("settingsCore.setupInspectionUnavailable"),
  });

  const proposal = createLiveQuery<SetupProposal | null>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    staleCacheKey: (scope) => `setup:proposal:${scope}`,
    fetch: (projectID, signal) =>
      proposeProjectSetup({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.setupInspectionUnavailable"),
    formatError: () => t("settingsCore.setupInspectionUnavailable"),
  });

  async function recheck() {
    const projectID = props.projectID;
    await check.run(async () => {
      const next = await startSetupInspection({ data: [projectID] });
      if (props.projectID === projectID) inspection.mutate(next);
    });
  }

  async function applySetup(mode: "main" | "pr") {
    const projectID = props.projectID;
    const current = proposal.data();
    if (!current) return;
    setPrState({ projectID, url: "" });
    await commitAction.run(async () => {
      const files = current.files
        .filter((f) => f.action === "create")
        .map(({ path, content }) => ({ path, content }));
      const outcome = await commitProjectSetup({
        data: [projectID, { mode, ...(files.length > 0 ? { files } : {}) }],
      });
      if (props.projectID !== projectID) return;
      if (outcome.prUrl) setPrState({ projectID, url: outcome.prUrl });
      if (outcome.inspection) inspection.mutate(outcome.inspection);
    });
  }

  async function buildImage(imageName: string) {
    const projectID = props.projectID;
    setDigestState({ projectID, digest: "" });
    await buildAction.run(async () => {
      const res = await buildProjectSetupImage({ data: [projectID, imageName] });
      if (props.projectID === projectID) {
        setDigestState({ projectID, digest: res.imageRef });
        await recheck();
      }
    });
  }

  return (
    <Show
      when={
        inspection.data()?.state === "failed" ||
        check.error() ||
        (proposal.data()?.customDockerfiles.length ?? 0) > 0
      }
    >
      <div class="grid gap-3 rounded-md border border-line-default bg-panel p-4 text-sm">
        <Show when={inspection.data()?.state === "failed" && inspection.data()?.failure}>
          <p class="m-0 text-ink-muted leading-[var(--leading-body)]">
            {plainErrorMessage(inspection.data()?.failure ?? "")}
          </p>
        </Show>

        <Show when={proposal.data()}>
          {(p) => (
            <div class="grid gap-2.5 rounded-sm border border-line-subtle bg-surface p-3 text-xs">
              <Show when={inspection.data()?.state === "failed"}>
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
                  <Show when={p().envHints.length > 0}>
                    <dt class="text-ink-muted">{t("settingsCore.setupAutoProposalEnvHints")}</dt>
                    <dd class="m-0 font-mono text-ink-muted break-all">
                      {p().envHints.slice(0, 12).join(", ")}
                    </dd>
                  </Show>
                </dl>
                <div class="grid gap-1">
                  <For each={p().files} keyed={(f) => f.path}>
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
              </Show>
              <div class="flex flex-wrap items-center gap-2 pt-1">
                <Show when={inspection.data()?.state === "failed"}>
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
                </Show>
                <For each={p().customDockerfiles} keyed={(df) => df.name}>
                  {(df) => (
                    <button
                      class="quiet-button"
                      type="button"
                      disabled={buildAction.busy()}
                      onClick={() => void buildImage(df().name)}
                    >
                      {buildAction.busy()
                        ? t("settingsCore.setupBuildingImage")
                        : `${t("settingsCore.setupBuildCustomImage")}: ${df().name}`}
                    </button>
                  )}
                </For>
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
        <Show when={builtDigest()}>
          <p class="m-0 font-mono text-xs text-ink-muted break-all">{builtDigest()}</p>
        </Show>
        <Show when={check.error() || commitAction.error() || buildAction.error()}>
          <p class="form-error m-0" role="alert">
            {check.error() || commitAction.error() || buildAction.error()}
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
