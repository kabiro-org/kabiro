import { createSignal, For, Show } from "solid-js";
import type {
  ProjectSetupFields,
  ProjectSetupView,
  SetupInspectionView,
  SetupTask,
  SetupTaskView,
} from "#domain/project";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";

const slugify = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
const emptyFields = (): ProjectSetupFields => ({
  name: "",
  slug: "",
  kind: "starter",
  sourceURL: "",
});
const INPUT_CLS = "w-full p-3 border border-line-default rounded-sm bg-input text-ink";
const LABEL_CLS = "grid gap-2 text-sm font-sans tracking-normal normal-case";
const NOTE_CLS = "setup-note text-ink-muted text-sm leading-[var(--leading-body)]";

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

const readLifecycle = <T,>(
  scope: () => string | undefined,
  fetch: (id: string, signal?: AbortSignal) => Promise<T>,
  errorKey: TranslationKey,
  onSuccess?: () => void,
) =>
  createAsyncRead<T>({
    scope,
    readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch,
    fallbackError: t(errorKey),
    formatError: () => t(errorKey),
    ...(onSuccess ? { onSuccess } : {}),
  });

function SetupProgress(props: {
  created: ProjectSetupView;
  pending: boolean;
  onReset(): void;
  onProject(projectID: string): void;
  onOpenSystem?: ((projectID: string) => void) | undefined;
}) {
  const isImport = () => props.created.kind === "import";
  const pid = () => props.created.projectID;
  const check = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  const retryAction = createSettingsAction({
    fallbackError: t("settingsCore.setupReadinessRetryFailed"),
  });
  const [retrying, setRetrying] = createSignal<SetupTask>();

  const inspection = readLifecycle<SetupInspectionView | null>(
    () => (isImport() ? pid() : undefined),
    rpc.getSetupInspection,
    "settingsCore.setupInspectionUnavailable",
  );
  const readiness = readLifecycle<SetupTaskView[]>(
    pid,
    rpc.getSetupReadiness,
    "settingsCore.setupReadinessUnavailable",
    () => retryAction.clearError(),
  );

  const inspectErr = () => check.error() || inspection.error();
  const readyErr = () => retryAction.error() || readiness.error();
  const rows = () => readiness.data() ?? [];
  const configReady = () => !isImport() || inspection.data()?.state === "complete";
  const leave = (target?: (id: string) => void) => {
    const id = pid();
    props.onReset();
    target?.(id);
  };

  return (
    <div
      class="setup-progress grid gap-3 py-3 [&_p]:text-ink-muted [&_p]:text-sm [&_p]:leading-[var(--leading-body)]"
      aria-live="polite"
    >
      <Show when={isImport() && !inspection.data() && !inspectErr()}>
        <div class="flex items-center gap-2.5 rounded-sm border border-line-subtle bg-subpane px-4 py-3 text-xs text-ink-muted">
          <span
            class="size-3.5 flex-none animate-spin rounded-full border border-line-default border-t-river-deep motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>{t("settingsCore.setupInspectingRepository")}</span>
        </div>
      </Show>
      <Show when={isImport() && (inspection.data()?.state === "failed" || inspectErr())}>
        <div class="grid gap-3 border-y border-line-subtle py-4 text-sm">
          <Show when={inspection.data()?.failure}>
            {(failure) => <p class="m-0">{plainErrorMessage(failure())}</p>}
          </Show>
          <Show when={inspectErr()}>
            <p class="form-error m-0" role="alert">
              {inspectErr()}
            </p>
          </Show>
          <div class="flex flex-wrap items-center gap-2">
            <Button
              variant="quiet"
              size="md"
              disabled={check.busy()}
              onClick={() => {
                const id = pid();
                void check.run(async () => {
                  const next = await rpc.startSetupInspection(id);
                  if (pid() === id) inspection.mutate(next);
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
                  <Show when={row().state === "failed"}>
                    <Button
                      variant="quiet"
                      size="md"
                      disabled={Boolean(retrying())}
                      onClick={() => {
                        if (retryAction.busy()) return;
                        const [id, task] = [pid(), row().task];
                        setRetrying(task);
                        void retryAction
                          .run(async () => {
                            const value = await rpc.retrySetupTask({ id, input: task });
                            if (pid() === id) readiness.mutate(value);
                          })
                          .finally(() => setRetrying(undefined));
                      }}
                    >
                      {t(retrying() === row().task ? "settingsCore.setupRetrying" : "common.retry")}
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={readyErr()}>
          <div class="control-actions">
            <p class="form-error" role="alert">
              {readyErr()}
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
      <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button variant="quiet" size="md" disabled={props.pending} onClick={() => props.onReset()}>
          {t("settingsCore.setupStartAnotherButton")}
        </Button>
        <Button
          variant={configReady() && !props.onOpenSystem ? "primary" : "quiet"}
          size="md"
          onClick={() => leave(props.onProject)}
        >
          {t("settingsCore.setupOpenProject")}
        </Button>
        <Show when={props.onOpenSystem && configReady()}>
          <Button variant="primary" size="md" onClick={() => leave(props.onOpenSystem)}>
            {t("settingsCore.setupOpenSystem")}
          </Button>
        </Show>
      </div>
    </div>
  );
}

type ProjectSetupInteraction = {
  created: () => ProjectSetupView | undefined;
  visible: () => boolean;
  pending: () => boolean;
  error: () => string;
  setError: (value: string) => void;
  show: (next: boolean) => void;
  open: () => void;
  clear: () => void;
  create: (fields: ProjectSetupFields, token: string | undefined) => Promise<boolean>;
};

export function ProjectSetupPanel(props: {
  setup: ProjectSetupInteraction;
  onSettings(): void;
  onProject(projectID: string): void;
  onOpenSystem?: ((projectID: string) => void) | undefined;
  onCancel?: (() => void) | undefined;
}) {
  const [fields, setFields] = createSignal<ProjectSetupFields>(emptyFields());
  let tokenInput: HTMLInputElement | undefined;

  const clearToken = (drop = false) => {
    if (tokenInput) tokenInput.value = "";
    if (drop) tokenInput = undefined;
  };
  const update = (change: Partial<ProjectSetupFields>) => {
    if (props.setup.pending()) return;
    props.setup.setError("");
    if (change.kind && change.kind !== "import") clearToken(true);
    setFields((cur) => ({ ...cur, ...change }));
  };
  const reset = () => {
    clearToken(true);
    setFields(emptyFields());
    props.setup.clear();
  };

  return (
    <section class="project-setup-panel flex-1 overflow-auto" aria-label={t("common.projectSetup")}>
      <Show when={props.setup.error()}>
        <p class="form-error mb-3" role="alert">
          {props.setup.error()}
        </p>
      </Show>
      <Show
        when={props.setup.created()}
        fallback={
          <form
            class="setup-form grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              const cur = fields();
              const tok = cur.kind === "import" ? tokenInput?.value || undefined : undefined;
              if (await props.setup.create(cur, tok)) clearToken();
            }}
          >
            <fieldset
              class="setup-choice grid grid-cols-1 sm:grid-cols-2 gap-2 p-0 border-0 m-0"
              aria-label={t("settingsCore.setupProjectSourceAria")}
              disabled={props.setup.pending()}
            >
              <For
                each={
                  [
                    [
                      "starter",
                      "settingsCore.setupKindStarterLabel",
                      "settingsCore.setupKindStarterDetail",
                    ],
                    [
                      "import",
                      "settingsCore.setupKindImportLabel",
                      "settingsCore.setupKindImportDetail",
                    ],
                  ] as const
                }
                keyed={([kind]) => kind}
              >
                {(choice) => (
                  <button
                    type="button"
                    class="grid gap-2 text-left p-3 border border-line-default rounded-sm bg-input text-ink aria-pressed:border-river-deep aria-pressed:bg-accent"
                    aria-pressed={fields().kind === choice()[0] ? "true" : "false"}
                    onClick={() => update({ kind: choice()[0] })}
                  >
                    <strong>{t(choice()[1])}</strong>
                    <span class="text-xs text-ink-muted">{t(choice()[2])}</span>
                  </button>
                )}
              </For>
            </fieldset>
            <label class={LABEL_CLS}>
              {t("settingsCore.setupProjectNameLabel")}
              <Input
                class={INPUT_CLS}
                disabled={props.setup.pending()}
                required
                maxlength={200}
                value={fields().name}
                onValueChange={(name) => {
                  const prior = fields();
                  update({
                    name,
                    ...(!prior.slug || prior.slug === slugify(prior.name)
                      ? { slug: slugify(name).slice(0, 63) }
                      : {}),
                  });
                }}
              />
            </label>
            <label class={LABEL_CLS}>
              {t("settingsCore.setupRepoNameLabel")}
              <Input
                class={INPUT_CLS}
                disabled={props.setup.pending()}
                required
                pattern="[a-z](?:[a-z0-9]|-){1,62}"
                value={fields().slug}
                onValueChange={(slug) => update({ slug })}
              />
            </label>
            <Show
              when={fields().kind === "import"}
              fallback={<p class={NOTE_CLS}>{t("settingsCore.setupStarterNote")}</p>}
            >
              <label class={LABEL_CLS}>
                {t("settingsCore.setupGitUrlLabel")}
                <Input
                  class={INPUT_CLS}
                  disabled={props.setup.pending()}
                  required
                  type="url"
                  placeholder="https://github.com/team/project.git"
                  value={fields().sourceURL}
                  onValueChange={(sourceURL) => update({ sourceURL })}
                />
              </label>
              <label class={LABEL_CLS}>
                {t("settingsCore.setupAccessTokenLabel")}{" "}
                <span class="setup-optional text-xs text-ink-muted">
                  {t("settingsCore.setupAccessTokenHint")}
                </span>
                <Input
                  class={INPUT_CLS}
                  type="password"
                  autocomplete="off"
                  ref={tokenInput}
                  disabled={props.setup.pending()}
                />
              </label>
              <p class={NOTE_CLS}>{t("settingsCore.setupImportNote")}</p>
            </Show>
            <div class="setup-submit flex items-center justify-end gap-2">
              <Show when={props.onCancel}>
                {(cancel) => (
                  <Button
                    variant="quiet"
                    size="md"
                    disabled={props.setup.pending()}
                    onClick={() => cancel()()}
                  >
                    {t("common.cancel")}
                  </Button>
                )}
              </Show>
              <Button variant="primary" size="md" type="submit" disabled={props.setup.pending()}>
                {t(
                  props.setup.pending()
                    ? "common.saving"
                    : fields().kind === "import"
                      ? "settingsCore.setupImportProject"
                      : "common.createProject",
                )}
              </Button>
            </div>
          </form>
        }
      >
        {(created) => (
          <SetupProgress
            created={created()}
            pending={props.setup.pending()}
            onReset={reset}
            onProject={props.onProject}
            onOpenSystem={props.onOpenSystem}
          />
        )}
      </Show>
      <div class="setup-footer mt-5 pt-4 border-t border-line-subtle flex items-center justify-end">
        <Button
          variant="quiet"
          size="md"
          class="inline-flex items-center gap-1.5"
          onClick={() => props.onSettings()}
        >
          <Icon name="settings" />
          {t("settingsCore.setupModelsAndProtectedSettings")}
        </Button>
      </div>
    </section>
  );
}
