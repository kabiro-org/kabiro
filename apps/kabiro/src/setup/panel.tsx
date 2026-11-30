import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import {
  type ProjectSetupFields,
  type ProjectSetupView,
  projectSetupFields,
} from "#project-domain/setup";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Icon } from "../icon";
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
import { SetupInspection } from "./inspection-panel";
import { SetupReadiness } from "./readiness-panel";

export function createProjectSetupInteraction(userID: string, openPanel: () => void) {
  const [draft, setDraft] = createSignal<ProjectSetupView>();
  const [visible, setVisible] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  const visibilityKey = `project-setup:${userID}:visible`;
  let navigation = 0;
  function show(value: boolean) {
    setVisible(value);
    try {
      sessionStorage.setItem(visibilityKey, String(value));
    } catch {
      /* Server draft remains retained. */
    }
    if (value) openPanel();
  }
  async function action(work: () => Promise<ProjectSetupView | null>) {
    if (pending()) return;
    setPending(true);
    setError("");
    const admittedNavigation = navigation;
    try {
      const value = await work();
      if (value && navigation === admittedNavigation) setDraft(value);
    } catch (error) {
      setError(
        error instanceof Error
          ? plainErrorMessage(error.message)
          : t("settingsCore.setupUnavailableDraftRetained"),
      );
    } finally {
      setPending(false);
    }
  }
  createEffect(
    () => undefined,
    () => {
      const loadedNavigation = navigation;
      void serverCall(getSetupDraft({ data: [] }))
        .then((value) => {
          if (loadedNavigation !== navigation) return;
          if (value) setDraft(value);
          try {
            if (value && sessionStorage.getItem(visibilityKey) === "true") show(true);
          } catch {
            /* Navigation remains usable. */
          }
        })
        .catch(() => {
          /* Opening setup exposes a retryable error. */
        });
    },
  );
  createEffect(
    () => [visible(), draft()?.id, draft()?.state] as const,
    ([shown, setupID, state]) => {
      if (!shown || !setupID || !["creating", "checking"].includes(state ?? "")) return;
      const admittedNavigation = navigation;
      const abort = new AbortController();
      let disposed = false;
      let timer: ReturnType<typeof setTimeout>;
      const observe = async () => {
        try {
          const value = await serverCall(getSetupDraft({ ...{ signal: abort.signal }, data: [] }));
          if (
            !disposed &&
            navigation === admittedNavigation &&
            draft()?.id === setupID &&
            value?.id === setupID
          )
            setDraft(value);
        } catch {
          // Status reads neither repeat creation nor discard the retained draft.
        } finally {
          if (!disposed) timer = setTimeout(() => void observe(), 2_000);
        }
      };
      timer = setTimeout(() => void observe(), 2_000);
      return () => {
        disposed = true;
        clearTimeout(timer);
        abort.abort();
      };
    },
  );
  async function open() {
    show(true);
    if (pending()) return;
    navigation++;
    commandID = undefined;
    await action(() => serverCall(beginSetupDraft({ data: [] })));
  }
  async function save(fields: ProjectSetupFields, setupID: string) {
    const value = draft();
    if (!value || value.id !== setupID || value.state !== "draft")
      throw new Error(t("settingsCore.setupChangedDraftRetained"));
    const next = await serverCall(
      saveSetupDraft({ data: [{ id: value.id, version: value.version, ...fields }] }),
    );
    if (draft()?.id === next.id) setDraft(next);
  }
  let commandID: string | undefined;
  async function create(token: string | undefined) {
    const value = draft();
    if (!value) return;
    const submittedCommandID = value.commandID ?? commandID ?? crypto.randomUUID();
    commandID = submittedCommandID;
    await action(() =>
      serverCall(
        createSetupProject({
          data: [
            {
              id: value.id,
              version: value.version,
              commandID: submittedCommandID,
              ...(token ? { importToken: token } : {}),
            },
          ],
        }),
      ),
    );
  }
  async function check() {
    const value = draft();
    if (value)
      await action(() =>
        serverCall(
          value.state === "failed"
            ? retrySetupProject({ data: [value.id] })
            : checkSetupProject({ data: [value.id] }),
        ),
      );
  }
  async function startAnother() {
    const value = draft();
    if (!value) return;
    await action(() => serverCall(startAnotherSetupDraft({ data: [value.id] })));
    if (draft()?.id !== value.id) commandID = undefined;
  }
  return {
    draft,
    visible,
    pending,
    error,
    setError,
    open,
    save,
    create,
    check,
    startAnother,
    show,
    draftStorageKey: `project-setup:${userID}:draft`,
  };
}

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
    includeDemoTickets: true,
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
      if (draft) {
        if (loadedDraftID === draft.id) return;
        loadedDraftID = draft.id;
        const serverFields = projectSetupFields.parse({
          name: draft.name,
          slug: draft.slug,
          kind: draft.kind,
          includeDemoTickets: draft.includeDemoTickets === true,
          sourceURL: draft.sourceURL,
        });
        setFields(serverFields);
        setSaved(true);
        try {
          const retained = JSON.parse(localStorage.getItem(props.setup.draftStorageKey) ?? "null");
          const parsed = projectSetupFields.safeParse(retained?.fields);
          if (draft.state === "draft" && retained?.id === draft.id && parsed.success) {
            setFields(parsed.data);
            setSaved(JSON.stringify(parsed.data) === JSON.stringify(serverFields));
            if (
              retained.version !== draft.version &&
              JSON.stringify(retained.baseFields) !== JSON.stringify(serverFields) &&
              JSON.stringify(parsed.data) !== JSON.stringify(serverFields)
            )
              props.setup.setError(t("settingsCore.setupEditedElsewhere"));
          }
        } catch {
          /* Server draft remains available. */
        }
      }
    },
  );
  function flush() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const value = fields();
    const target = setup.draft();
    if (!target) return saveChain;
    if (saved()) return saveChain;
    setSaving(true);
    saveChain = saveChain
      .then(() => setup.save(value, target.id))
      .then(() => {
        if (setup.draft()?.id === target.id && JSON.stringify(value) === JSON.stringify(fields())) {
          setSaved(true);
          try {
            localStorage.removeItem(setup.draftStorageKey);
          } catch {
            /* Optional local storage. */
          }
        } else remember();
      })
      .catch((error: unknown) => {
        setup.setError(
          error instanceof Error
            ? plainErrorMessage(error.message)
            : t("settingsCore.setupDraftSaveFailed"),
        );
      })
      .finally(() => {
        setSaving(false);
      });
    return saveChain;
  }
  function update(change: Partial<ProjectSetupFields>) {
    if (props.setup.pending()) return;
    const next = { ...fields(), ...change };
    setFields(next);
    setSaved(false);
    remember(next);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void flush(), 500);
  }
  function remember(value = fields()) {
    const draft = setup.draft();
    if (draft?.state !== "draft") return;
    // Persist only validated nonsecret fields, never the token DOM input or a
    // pasted URL containing credentials. Partial URLs are not retained.
    const parsed = projectSetupFields.safeParse(value);
    if (!parsed.success) return;
    try {
      localStorage.setItem(
        setup.draftStorageKey,
        JSON.stringify({
          id: draft.id,
          version: draft.version,
          baseFields: {
            name: draft.name,
            slug: draft.slug,
            kind: draft.kind,
            includeDemoTickets: draft.includeDemoTickets === true,
            sourceURL: draft.sourceURL,
          },
          fields: parsed.data,
        }),
      );
    } catch {
      /* Autosave still uses the server draft. */
    }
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
                  class="setup-choice grid grid-cols-2 gap-2 p-0 border-0 m-0"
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
                <label class="grid gap-2 text-sm font-sans tracking-normal normal-case">
                  {t("settingsCore.setupProjectNameLabel")}
                  <input
                    class="w-full p-3 border border-line-default rounded-sm bg-input text-ink"
                    disabled={props.setup.pending()}
                    required
                    maxlength={200}
                    value={fields().name}
                    onInput={(event) => {
                      const name = event.currentTarget.value;
                      const prior = fields();
                      update({
                        name,
                        ...(!prior.slug ||
                        prior.slug ===
                          prior.name
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/g, "-")
                            .replace(/^-|-$/g, "")
                          ? {
                              slug: name
                                .toLowerCase()
                                .replace(/[^a-z0-9]+/g, "-")
                                .replace(/^-|-$/g, "")
                                .slice(0, 63),
                            }
                          : {}),
                      });
                    }}
                  />
                </label>
                <label class="grid gap-2 text-sm font-sans tracking-normal normal-case">
                  {t("settingsCore.setupRepoNameLabel")}
                  <input
                    class="w-full p-3 border border-line-default rounded-sm bg-input text-ink"
                    disabled={props.setup.pending()}
                    required
                    pattern="[a-z](?:[a-z0-9]|-){1,62}"
                    value={fields().slug}
                    onInput={(event) => update({ slug: event.currentTarget.value })}
                  />
                </label>
                <Show when={fields().kind === "import"}>
                  <label class="grid gap-2 text-sm font-sans tracking-normal normal-case">
                    {t("settingsCore.setupGitUrlLabel")}
                    <input
                      class="w-full p-3 border border-line-default rounded-sm bg-input text-ink"
                      disabled={props.setup.pending()}
                      required
                      type="url"
                      placeholder="https://github.com/team/project.git"
                      value={fields().sourceURL}
                      onInput={(event) => update({ sourceURL: event.currentTarget.value })}
                    />
                  </label>
                  <label class="grid gap-2 text-sm font-sans tracking-normal normal-case">
                    {t("settingsCore.setupAccessTokenLabel")}{" "}
                    <span class="setup-optional text-xs text-ink-muted">
                      {t("settingsCore.setupAccessTokenHint")}
                    </span>
                    <input
                      class="w-full p-3 border border-line-default rounded-sm bg-input text-ink"
                      type="password"
                      autocomplete="off"
                      ref={tokenInput}
                      disabled={props.setup.pending()}
                    />
                  </label>
                  <p class="setup-note text-ink-muted text-sm leading-[var(--leading-body)]">
                    {t("settingsCore.setupImportNote")}
                  </p>
                </Show>
                <Show when={fields().kind === "starter"}>
                  <p class="setup-note text-ink-muted text-sm leading-[var(--leading-body)]">
                    {t("settingsCore.setupStarterNote")}
                  </p>
                  <label class="flex items-start gap-2.5 p-3 border border-line-default rounded-sm bg-input text-sm font-sans tracking-normal normal-case cursor-pointer">
                    <input
                      type="checkbox"
                      class="mt-0.5 size-4 accent-[var(--color-river-deep)] shrink-0"
                      disabled={props.setup.pending()}
                      checked={fields().includeDemoTickets === true}
                      onChange={(event) =>
                        update({ includeDemoTickets: event.currentTarget.checked })
                      }
                    />
                    <span class="grid gap-1">
                      <strong class="font-medium text-ink">
                        {t("settingsCore.setupIncludeDemoTicketsLabel")}
                      </strong>
                      <span class="text-xs text-ink-muted leading-[var(--leading-body)]">
                        {t("settingsCore.setupIncludeDemoTicketsHint")}
                      </span>
                    </span>
                  </label>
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
                    {fields().kind === "starter"
                      ? t("settingsCore.setupCreateProject")
                      : t("settingsCore.setupImportProject")}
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
                  <p class="setup-note text-ink-muted text-sm leading-[var(--leading-body)]">
                    {t("settingsCore.setupStartAnotherNote")}
                  </p>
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
