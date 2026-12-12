import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import {
  type ProjectSetupFields,
  type ProjectSetupView,
  projectSetupFields,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { plainErrorMessage } from "../../shared/command-error";
import { serverCall } from "../server-functions/result";
import {
  beginSetupDraft,
  checkSetupProject,
  createSetupProject,
  getSetupDraft,
  retrySetupProject,
  saveSetupDraft,
  startAnotherSetupDraft,
} from "../server-functions/setup";
import { SetupInspection, SetupReadiness } from "./inspection-panel";

const slugifySetupName = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export function createProjectSetupInteraction(userID: string, openPanel: () => void) {
  const [visible, setVisible] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  const visibilityKey = `project-setup:${userID}:visible`;
  let navigation = 0;
  let initialVisibilityApplied = false;
  let commandID: string | undefined;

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
      /* Server draft remains retained. */
    }
    if (value) openPanel();
  }

  const draftQuery = createLiveQuery<ProjectSetupView | null, string>({
    scope: () => (visible() || hasStoredVisibility() ? userID : undefined),
    readSource: () => null,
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

  async function action(work: () => Promise<ProjectSetupView | null>) {
    if (pending()) return;
    setPending(true);
    setError("");
    const nav = navigation;
    draftQuery.reset();
    try {
      const value = await work();
      if (value && navigation === nav) draftQuery.mutate(value);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.setupUnavailableDraftRetained"),
      );
    } finally {
      setPending(false);
    }
  }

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
            timer = setTimeout(() => void observe(), 2_000);
        }
      };
      timer = setTimeout(() => void observe(), 2_000);
      return () => {
        disposed = true;
        clearTimeout(timer);
        draftQuery.reset();
      };
    },
  );

  return {
    draft,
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
      commandID = undefined;
      draftQuery.reset();
      await action(() => serverCall(beginSetupDraft({ data: [] })));
    },
    async save(fields: ProjectSetupFields, setupID: string) {
      const value = draft();
      if (!value || value.id !== setupID || value.state !== "draft")
        throw new Error(t("settingsCore.setupChangedDraftRetained"));
      const next = await serverCall(
        saveSetupDraft({ data: [{ id: value.id, version: value.version, ...fields }] }),
      );
      if (draft()?.id === next.id) draftQuery.mutate(next);
    },
    async create(token: string | undefined) {
      const value = draft();
      if (!value) return;
      commandID = value.commandID ?? commandID ?? crypto.randomUUID();
      await action(() =>
        serverCall(
          createSetupProject({
            data: [
              {
                id: value.id,
                version: value.version,
                commandID: commandID as string,
                ...(token ? { importToken: token } : {}),
              },
            ],
          }),
        ),
      );
    },
    async check() {
      const value = draft();
      if (!value) return;
      await action(() =>
        serverCall(
          value.state === "failed"
            ? retrySetupProject({ data: [value.id] })
            : checkSetupProject({ data: [value.id] }),
        ),
      );
    },
    async startAnother() {
      const value = draft();
      if (!value) return;
      await action(() => serverCall(startAnotherSetupDraft({ data: [value.id] })));
      if (draft()?.id !== value.id) commandID = undefined;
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
  // The controller outlives this panel. Cleanup must not read a <Show> accessor
  // after navigation has removed the panel that supplied it.
  const setup = props.setup;
  const [fields, setFields] = createSignal<ProjectSetupFields>({
    name: "",
    slug: "",
    kind: "starter",
    sourceURL: "",
  });
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(true);
  let tokenInput: HTMLInputElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saveChain = Promise.resolve();
  let loadedDraftID: string | undefined;

  createEffect(
    () => props.setup.draft()?.id,
    () => {
      const draft = props.setup.draft();
      if (!draft || loadedDraftID === draft.id) return;
      loadedDraftID = draft.id;
      setFields(
        projectSetupFields.parse({
          name: draft.name,
          slug: draft.slug,
          kind: draft.kind,
          sourceURL: draft.sourceURL,
        }),
      );
      setSaved(true);
    },
  );

  function flush() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const value = fields();
    const target = setup.draft();
    if (!target || saved()) return saveChain;
    setSaving(true);
    saveChain = saveChain
      .then(() => setup.save(value, target.id))
      .then(() => {
        if (setup.draft()?.id === target.id && JSON.stringify(value) === JSON.stringify(fields()))
          setSaved(true);
      })
      .catch((cause: unknown) => {
        setup.setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.setupDraftSaveFailed"),
        );
      })
      .finally(() => setSaving(false));
    return saveChain;
  }

  function update(change: Partial<ProjectSetupFields>) {
    if (props.setup.pending()) return;
    setFields({ ...fields(), ...change });
    setSaved(false);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void flush(), 500);
  }

  onCleanup(() => {
    if (timer) clearTimeout(timer);
    void flush();
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    await flush();
    if (!saved()) return;
    await props.setup.create(tokenInput?.value || undefined);
    if (props.setup.draft()?.commandID && tokenInput) tokenInput.value = "";
  }

  return (
    <section
      class="project-setup-panel p-5 overflow-auto flex-1"
      aria-label={t("settingsCore.setupPanelAria")}
    >
      <Show when={props.setup.error()}>
        <p class="form-error" role="alert">
          {props.setup.error()}
        </p>
      </Show>
      <Show
        when={props.setup.draft()}
        fallback={<p role="status">{t("settingsCore.setupOpening")}</p>}
      >
        {(draft) => (
          <>
            <Show when={draft().state === "draft"}>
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
                <div class="setup-submit flex justify-between items-center gap-2">
                  <span class="text-xs text-ink-muted" role="status">
                    {saving()
                      ? t("settingsCore.setupSavingDraft")
                      : saved()
                        ? t("settingsCore.setupDraftRetained")
                        : t("settingsCore.unsavedChanges")}
                  </span>
                  <button
                    class="primary-button"
                    type="submit"
                    disabled={props.setup.pending() || saving()}
                  >
                    {fields().kind === "import"
                      ? t("settingsCore.setupImportProject")
                      : t("settingsCore.setupCreateProject")}
                  </button>
                </div>
              </form>
            </Show>
            <Show when={draft().state !== "draft"}>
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
                <Show when={draft().state !== "created"}>
                  <button
                    class="quiet-button"
                    type="button"
                    disabled={props.setup.pending()}
                    onClick={() => void props.setup.check()}
                  >
                    {draft().state === "failed"
                      ? t("settingsCore.setupRetrySetup")
                      : t("settingsCore.setupCheckSetup")}
                  </button>
                </Show>
                <Show when={draft().state === "checking" || draft().state === "failed"}>
                  <p class={NOTE_CLASS}>{t("settingsCore.setupStartAnotherNote")}</p>
                  <button
                    class="quiet-button"
                    type="button"
                    disabled={props.setup.pending()}
                    onClick={() => void props.setup.startAnother()}
                  >
                    {t("settingsCore.setupStartAnotherButton")}
                  </button>
                </Show>
                <Show when={draft().projectID}>
                  {(id) => (
                    <button
                      class="quiet-button"
                      type="button"
                      onClick={() => props.onProject(id())}
                    >
                      {t("settingsCore.setupOpenProject")}
                    </button>
                  )}
                </Show>
              </div>
            </Show>
            <button
              class="setup-settings-link flex gap-2 items-center text-ink-muted bg-transparent border-0 mt-5 text-sm"
              type="button"
              onClick={() => {
                void flush();
                props.onSettings();
              }}
            >
              <Icon name="settings" /> {t("settingsCore.setupModelsAndProtectedSettings")}
            </button>
          </>
        )}
      </Show>
    </section>
  );
}
