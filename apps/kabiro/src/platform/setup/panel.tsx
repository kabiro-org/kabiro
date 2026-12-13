import { createSignal, For, Show, untrack } from "solid-js";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import { t } from "../../app/i18n/client";
import {
  createChangeEffect,
  createLiveQuery,
  SYSTEM_SCOPE_PROJECT_ID,
} from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { plainErrorMessage } from "../../shared/command-error";
import {
  checkSetupProject,
  createSetupProject,
  getSetupDraft,
  resetSetupDraft,
  retrySetupProject,
} from "../server-functions/platform";
import { serverCall } from "../server-functions/result";
import { SetupInspection, SetupReadiness } from "./inspection-panel";

const slugifySetupName = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const emptyFields = (): ProjectSetupFields => ({
  name: "",
  slug: "",
  kind: "starter",
  sourceURL: "",
});

export function createProjectSetupInteraction(userID: string) {
  const [visible, setVisible] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  const visibilityKey = `project-setup:${userID}:visible`;
  let navigation = 0;
  let initialVisibilityApplied = false;

  function hasStoredVisibility() {
    try {
      return (
        typeof sessionStorage !== "undefined" && sessionStorage.getItem(visibilityKey) === "true"
      );
    } catch {
      return false;
    }
  }

  function show(value: boolean) {
    setVisible(value);
    try {
      sessionStorage.setItem(visibilityKey, String(value));
    } catch {
      /* Server setup state remains retained. */
    }
  }

  const draftQuery = createLiveQuery<ProjectSetupView | null, string>({
    scope: () => (visible() || hasStoredVisibility() ? userID : undefined),
    readSource: (id) => ({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: id,
    }),
    staleCacheKey: (id) => `setup:draft:${id}`,
    fetch: (_id, signal) => serverCall(getSetupDraft({ data: [], ...(signal ? { signal } : {}) })),
    fallbackError: "",
    onSuccess: (value) => {
      if (initialVisibilityApplied || navigation !== 0) return;
      initialVisibilityApplied = true;
      if (value && hasStoredVisibility()) show(true);
    },
  });
  const draft = () => draftQuery.data() ?? undefined;
  const loaded = () => draftQuery.data() !== undefined || !draftQuery.loading();

  async function action(work: () => Promise<ProjectSetupView | null>) {
    if (pending()) return false;
    setPending(true);
    setError("");
    const nav = navigation;
    draftQuery.reset();
    try {
      const value = await work();
      if (navigation === nav) draftQuery.mutate(value);
      return true;
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.setupUnavailableDraftRetained"),
      );
      return false;
    } finally {
      setPending(false);
    }
  }

  // Fallback poll while in-flight in case SSE reconnects across a transition.
  createChangeEffect(
    () => [visible(), draft()?.id, draft()?.state] as const,
    ([shown, setupID, state]) => {
      if (!shown || !setupID || (state !== "creating" && state !== "checking")) return;
      const nav = navigation;
      let disposed = false;
      let timer: ReturnType<typeof setTimeout>;
      const observe = async () => {
        try {
          if (!untrack(pending) && navigation === nav && untrack(draft)?.id === setupID)
            await draftQuery.reload();
        } finally {
          if (!disposed && navigation === nav && untrack(draft)?.id === setupID)
            timer = setTimeout(() => void observe(), 3_000);
        }
      };
      timer = setTimeout(() => void observe(), 3_000);
      return () => {
        disposed = true;
        clearTimeout(timer);
        draftQuery.reset();
      };
    },
  );

  return {
    draft,
    loaded,
    visible,
    pending,
    error,
    setError,
    show,
    draftStorageKey: `project-setup:${userID}:draft`,
    async open() {
      show(true);
      if (pending()) return;
      navigation++;
      setError("");
      await draftQuery.reload();
    },
    async create(fields: ProjectSetupFields, token: string | undefined, commandID: string) {
      return action(() =>
        serverCall(
          createSetupProject({
            data: [
              {
                commandID,
                name: fields.name,
                slug: fields.slug,
                kind: fields.kind,
                ...(fields.kind === "import" ? { sourceURL: fields.sourceURL } : {}),
                ...(fields.kind === "import" && token ? { importToken: token } : {}),
              },
            ],
          }),
        ),
      );
    },
    async check(token?: string) {
      const value = draft();
      if (!value) return;
      await action(() =>
        serverCall(
          value.state === "failed"
            ? retrySetupProject({
                data: [{ id: value.id, ...(token ? { importToken: token } : {}) }],
              })
            : checkSetupProject({ data: [value.id] }),
        ),
      );
    },
    async reset() {
      const value = draft();
      if (!value) return;
      await action(() => serverCall(resetSetupDraft({ data: [value.id] })));
    },
  };
}

const INPUT_CLASS = "w-full p-3 border border-line-default rounded-sm bg-input text-ink";
const LABEL_CLASS = "grid gap-2 text-sm font-sans tracking-normal normal-case";
const NOTE_CLASS = "setup-note text-ink-muted text-sm leading-[var(--leading-body)]";

export function ProjectSetupPanel(props: {
  setup: ReturnType<typeof createProjectSetupInteraction>;
  onSettings(): void;
  onProject(projectID: string): void;
}) {
  const [fields, setFields] = createSignal<ProjectSetupFields>(emptyFields());
  let tokenInput: HTMLInputElement | undefined;
  let retryTokenInput: HTMLInputElement | undefined;
  let submitCommandID: string | undefined;

  function update(change: Partial<ProjectSetupFields>) {
    if (props.setup.pending()) return;
    submitCommandID = undefined;
    props.setup.setError("");
    if (change.kind && change.kind !== "import" && tokenInput) {
      tokenInput.value = "";
      tokenInput = undefined;
    }
    setFields((current) => ({ ...current, ...change }));
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const commandID = submitCommandID ?? crypto.randomUUID();
    submitCommandID = commandID;
    const current = fields();
    const token = current.kind === "import" ? tokenInput?.value || undefined : undefined;
    const admitted = await props.setup.create(current, token, commandID);
    if (admitted) {
      submitCommandID = undefined;
      if (tokenInput) tokenInput.value = "";
    }
  }

  async function handleRetryOrCheck() {
    const current = props.setup.draft();
    const token =
      current?.state === "failed" && current.kind === "import"
        ? retryTokenInput?.value || undefined
        : undefined;
    await props.setup.check(token);
    if (retryTokenInput) retryTokenInput.value = "";
  }

  async function handleReset() {
    if (tokenInput) {
      tokenInput.value = "";
      tokenInput = undefined;
    }
    if (retryTokenInput) {
      retryTokenInput.value = "";
      retryTokenInput = undefined;
    }
    await props.setup.reset();
    if (!props.setup.draft()) {
      submitCommandID = undefined;
      setFields(emptyFields());
    }
  }

  return (
    <section
      class="project-setup-panel p-5 overflow-auto flex-1"
      aria-label={t("common.projectSetup")}
    >
      <Show when={props.setup.error()}>
        <p class="form-error" role="alert">
          {props.setup.error()}
        </p>
      </Show>
      <Show
        when={props.setup.loaded()}
        fallback={<p role="status">{t("settingsCore.setupOpening")}</p>}
      >
        <Show
          when={props.setup.draft()}
          fallback={
            <form class="setup-form grid gap-4 mt-5" onSubmit={submit}>
              <fieldset
                class="setup-choice grid grid-cols-1 sm:grid-cols-2 gap-2 p-0 border-0 m-0"
                aria-label={t("settingsCore.setupProjectSourceAria")}
                disabled={props.setup.pending()}
              >
                <For
                  each={[
                    {
                      kind: "starter" as const,
                      label: t("settingsCore.setupKindStarterLabel"),
                      detail: t("settingsCore.setupKindStarterDetail"),
                    },
                    {
                      kind: "import" as const,
                      label: t("settingsCore.setupKindImportLabel"),
                      detail: t("settingsCore.setupKindImportDetail"),
                    },
                  ]}
                >
                  {(choice) => (
                    <button
                      type="button"
                      class="grid gap-2 text-left p-3 border border-line-default rounded-sm bg-input text-ink aria-pressed:border-river-deep aria-pressed:bg-accent"
                      aria-pressed={fields().kind === choice.kind ? "true" : "false"}
                      onClick={() => update({ kind: choice.kind })}
                    >
                      <strong>{choice.label}</strong>
                      <span class="text-xs text-ink-muted">{choice.detail}</span>
                    </button>
                  )}
                </For>
              </fieldset>
              <label class={LABEL_CLASS}>
                {t("settingsCore.setupProjectNameLabel")}
                <Input
                  class={INPUT_CLASS}
                  disabled={props.setup.pending()}
                  required
                  maxlength={200}
                  value={fields().name}
                  onValueChange={(name) => {
                    const prior = fields();
                    update({
                      name,
                      ...(!prior.slug || prior.slug === slugifySetupName(prior.name)
                        ? { slug: slugifySetupName(name).slice(0, 63) }
                        : {}),
                    });
                  }}
                />
              </label>
              <label class={LABEL_CLASS}>
                {t("settingsCore.setupRepoNameLabel")}
                <Input
                  class={INPUT_CLASS}
                  disabled={props.setup.pending()}
                  required
                  pattern="[a-z](?:[a-z0-9]|-){1,62}"
                  value={fields().slug}
                  onValueChange={(slug) => update({ slug })}
                />
              </label>
              <Show when={fields().kind === "import"}>
                <label class={LABEL_CLASS}>
                  {t("settingsCore.setupGitUrlLabel")}
                  <Input
                    class={INPUT_CLASS}
                    disabled={props.setup.pending()}
                    required
                    type="url"
                    placeholder="https://github.com/team/project.git"
                    value={fields().sourceURL}
                    onValueChange={(sourceURL) => update({ sourceURL })}
                  />
                </label>
                <label class={LABEL_CLASS}>
                  {t("settingsCore.setupAccessTokenLabel")}{" "}
                  <span class="setup-optional text-xs text-ink-muted">
                    {t("settingsCore.setupAccessTokenHint")}
                  </span>
                  <Input
                    class={INPUT_CLASS}
                    type="password"
                    autocomplete="off"
                    ref={tokenInput}
                    disabled={props.setup.pending()}
                  />
                </label>
                <p class={NOTE_CLASS}>{t("settingsCore.setupImportNote")}</p>
              </Show>
              <Show when={fields().kind === "starter"}>
                <p class={NOTE_CLASS}>{t("settingsCore.setupStarterNote")}</p>
              </Show>
              <div class="setup-submit flex justify-end items-center gap-2">
                <button class="primary-button" type="submit" disabled={props.setup.pending()}>
                  {fields().kind === "import"
                    ? t("settingsCore.setupImportProject")
                    : t("common.createProject")}
                </button>
              </div>
            </form>
          }
        >
          {(draft) => (
            <div
              class="setup-progress grid gap-3 py-3 [&_p]:text-ink-muted [&_p]:text-sm [&_p]:leading-[var(--leading-body)]"
              aria-live="polite"
            >
              <Show when={draft().state !== "created"}>
                <strong>
                  {draft().state === "creating"
                    ? t("settingsCore.setupCreatingRepo")
                    : t("settingsCore.setupRepoSetup")}
                </strong>
              </Show>
              <Show when={draft().failure}>
                <p>{plainErrorMessage(draft().failure ?? "")}</p>
              </Show>
              <Show when={draft().state === "created" && draft().projectID}>
                {(id) => (
                  <>
                    <Show when={draft().kind === "import"}>
                      <SetupInspection
                        projectID={id()}
                        storageKey={`${props.setup.draftStorageKey}:answers:${id()}`}
                      />
                    </Show>
                    <SetupReadiness projectID={id()} />
                  </>
                )}
              </Show>
              <Show when={draft().state === "failed" && draft().kind === "import"}>
                <label class={LABEL_CLASS}>
                  {t("settingsCore.setupAccessTokenLabel")}{" "}
                  <span class="setup-optional text-xs text-ink-muted">
                    {t("settingsCore.setupAccessTokenHint")}
                  </span>
                  <Input
                    class={INPUT_CLASS}
                    type="password"
                    autocomplete="off"
                    ref={retryTokenInput}
                    disabled={props.setup.pending()}
                  />
                </label>
              </Show>
              <Show when={draft().state !== "created"}>
                <button
                  class="quiet-button"
                  type="button"
                  disabled={props.setup.pending()}
                  onClick={() => void handleRetryOrCheck()}
                >
                  {draft().state === "failed"
                    ? t("settingsCore.setupRetrySetup")
                    : t("settingsCore.setupCheckSetup")}
                </button>
              </Show>
              <Show when={draft().state === "checking" || draft().state === "failed"}>
                <p class={NOTE_CLASS}>{t("settingsCore.setupStartAnotherNote")}</p>
              </Show>
              <Show
                when={
                  draft().state === "checking" ||
                  draft().state === "failed" ||
                  draft().state === "created"
                }
              >
                <button
                  class="quiet-button"
                  type="button"
                  disabled={props.setup.pending()}
                  onClick={() => void handleReset()}
                >
                  {t("settingsCore.setupStartAnotherButton")}
                </button>
              </Show>
              <Show when={draft().state === "created" && draft().projectID}>
                {(id) => (
                  <button
                    class="primary-button"
                    type="button"
                    onClick={() => {
                      const projectID = id();
                      void props.setup.reset();
                      props.onProject(projectID);
                    }}
                  >
                    {t("settingsCore.setupOpenProject")}
                  </button>
                )}
              </Show>
            </div>
          )}
        </Show>
        <button
          class="setup-settings-link flex gap-2 items-center text-ink-muted bg-transparent border-0 mt-5 text-sm"
          type="button"
          onClick={() => props.onSettings()}
        >
          <Icon name="settings" /> {t("settingsCore.setupModelsAndProtectedSettings")}
        </button>
      </Show>
    </section>
  );
}
