import { createSignal, For, Show } from "solid-js";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createSettingsAction } from "../../shared/settings-action";
import { createSetupProject } from "../server-functions/platform";
import { SetupConfigurationStatus, SetupReadiness } from "./settings";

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

export function createProjectSetupInteraction() {
  const [visible, setVisible] = createSignal(false);
  const [created, setCreated] = createSignal<ProjectSetupView | undefined>(undefined);
  const mutation = createSettingsAction({
    fallbackError: t("settingsCore.setupUnavailable"),
  });

  return {
    created,
    visible,
    pending: mutation.busy,
    error: mutation.error,
    setError: mutation.setError,
    show: setVisible,
    open() {
      setVisible(true);
      if (!mutation.busy()) mutation.clearError();
    },
    clear() {
      setCreated(undefined);
      mutation.clearError();
    },
    async create(fields: ProjectSetupFields, token: string | undefined, commandID: string) {
      const result = await mutation.run(async () => {
        const next = await createSetupProject({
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
        });
        if (!mutation.disposed()) setCreated(next);
      });
      return result.ok;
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
  onOpenSystem?: ((projectID: string) => void) | undefined;
}) {
  const [fields, setFields] = createSignal<ProjectSetupFields>(emptyFields());
  let tokenInput: HTMLInputElement | undefined;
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
    const ok = await props.setup.create(current, token, commandID);
    if (ok) {
      submitCommandID = undefined;
      if (tokenInput) tokenInput.value = "";
    }
  }

  function handleStartAnother() {
    if (tokenInput) {
      tokenInput.value = "";
      tokenInput = undefined;
    }
    submitCommandID = undefined;
    setFields(emptyFields());
    props.setup.clear();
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
        when={props.setup.created()}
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
                keyed={(choice) => choice.kind}
              >
                {(choice) => (
                  <button
                    type="button"
                    class="grid gap-2 text-left p-3 border border-line-default rounded-sm bg-input text-ink aria-pressed:border-river-deep aria-pressed:bg-accent"
                    aria-pressed={fields().kind === choice().kind ? "true" : "false"}
                    onClick={() => update({ kind: choice().kind })}
                  >
                    <strong>{choice().label}</strong>
                    <span class="text-xs text-ink-muted">{choice().detail}</span>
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
        {(created) => {
          const renderProgressFooter = (setupReady: () => boolean) => (
            <>
              <SetupReadiness projectID={created().projectID} />
              <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  class="quiet-button"
                  type="button"
                  disabled={props.setup.pending()}
                  onClick={handleStartAnother}
                >
                  {t("settingsCore.setupStartAnotherButton")}
                </button>
                <button
                  class={setupReady() && !props.onOpenSystem ? "primary-button" : "quiet-button"}
                  type="button"
                  onClick={() => {
                    const projectID = created().projectID;
                    handleStartAnother();
                    props.onProject(projectID);
                  }}
                >
                  {t("settingsCore.setupOpenProject")}
                </button>
                <Show when={props.onOpenSystem && setupReady()}>
                  <button
                    class="primary-button"
                    type="button"
                    onClick={() => {
                      const projectID = created().projectID;
                      handleStartAnother();
                      props.onOpenSystem?.(projectID);
                    }}
                  >
                    {t("settingsCore.setupOpenSystem")}
                  </button>
                </Show>
              </div>
            </>
          );
          return (
            <div
              class="setup-progress grid gap-3 py-3 [&_p]:text-ink-muted [&_p]:text-sm [&_p]:leading-[var(--leading-body)]"
              aria-live="polite"
            >
              <Show when={created().kind === "import"} fallback={renderProgressFooter(() => true)}>
                <SetupConfigurationStatus projectID={created().projectID} expectInspection>
                  {(configState) => renderProgressFooter(() => configState() === "ready")}
                </SetupConfigurationStatus>
              </Show>
            </div>
          );
        }}
      </Show>
      <div class="setup-footer mt-5 pt-4 border-t border-line-subtle flex items-center justify-end">
        <button
          class="quiet-button inline-flex items-center gap-1.5"
          type="button"
          onClick={() => props.onSettings()}
        >
          <Icon name="settings" />
          {t("settingsCore.setupModelsAndProtectedSettings")}
        </button>
      </div>
    </section>
  );
}
