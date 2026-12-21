import { createSignal, For, Show } from "solid-js";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createSettingsAction } from "../../shared/settings-action";
import { createSetupProject } from "../server-functions/platform";
import { SetupConfigurationStatus, SetupReadiness } from "./settings";

export function createProjectSetupInteraction() {
  const [visible, setVisible] = createSignal(false);
  const [created, setCreated] = createSignal<ProjectSetupView | undefined>(undefined);
  const mutation = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  return {
    created,
    visible,
    pending: mutation.busy,
    error: mutation.error,
    setError: mutation.setError,
    show: setVisible,
    open: () => {
      setVisible(true);
      if (!mutation.busy()) mutation.clearError();
    },
    clear: () => {
      setCreated(undefined);
      mutation.clearError();
    },
    async create(fields: ProjectSetupFields, token: string | undefined, commandID: string) {
      const result = await mutation.run(async () => {
        const next = await createSetupProject({
          data: {
            commandID,
            name: fields.name,
            slug: fields.slug,
            kind: fields.kind,
            ...(fields.kind === "import" ? { sourceURL: fields.sourceURL } : {}),
            ...(fields.kind === "import" && token ? { importToken: token } : {}),
          },
        });
        if (!mutation.disposed()) setCreated(next);
      });
      return result.ok;
    },
  };
}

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

export function ProjectSetupPanel(props: {
  setup: ReturnType<typeof createProjectSetupInteraction>;
  onSettings(): void;
  onProject(projectID: string): void;
  onOpenSystem?: ((projectID: string) => void) | undefined;
  onCancel?: (() => void) | undefined;
}) {
  const [fields, setFields] = createSignal<ProjectSetupFields>(emptyFields());
  let tokenInput: HTMLInputElement | undefined;
  let cmdId: string | undefined;

  const clearToken = (drop = false) => {
    if (tokenInput) tokenInput.value = "";
    if (drop) tokenInput = undefined;
  };
  const update = (change: Partial<ProjectSetupFields>) => {
    if (props.setup.pending()) return;
    cmdId = undefined;
    props.setup.setError("");
    if (change.kind && change.kind !== "import") clearToken(true);
    setFields((cur) => ({ ...cur, ...change }));
  };
  const reset = () => {
    clearToken(true);
    cmdId = undefined;
    setFields(emptyFields());
    props.setup.clear();
  };
  const leave = (projectID: string, target?: (id: string) => void) => {
    reset();
    target?.(projectID);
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
              cmdId ??= crypto.randomUUID();
              const cur = fields();
              const tok = cur.kind === "import" ? tokenInput?.value || undefined : undefined;
              if (await props.setup.create(cur, tok, cmdId)) {
                cmdId = undefined;
                clearToken();
              }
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
                  <button
                    class="quiet-button"
                    type="button"
                    disabled={props.setup.pending()}
                    onClick={() => cancel()()}
                  >
                    {t("common.cancel")}
                  </button>
                )}
              </Show>
              <button class="primary-button" type="submit" disabled={props.setup.pending()}>
                {t(
                  props.setup.pending()
                    ? "common.saving"
                    : fields().kind === "import"
                      ? "settingsCore.setupImportProject"
                      : "common.createProject",
                )}
              </button>
            </div>
          </form>
        }
      >
        {(created) => {
          const footer = (ready: () => boolean) => (
            <>
              <SetupReadiness projectID={created().projectID} />
              <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  class="quiet-button"
                  type="button"
                  disabled={props.setup.pending()}
                  onClick={reset}
                >
                  {t("settingsCore.setupStartAnotherButton")}
                </button>
                <button
                  class={ready() && !props.onOpenSystem ? "primary-button" : "quiet-button"}
                  type="button"
                  onClick={() => leave(created().projectID, props.onProject)}
                >
                  {t("settingsCore.setupOpenProject")}
                </button>
                <Show when={props.onOpenSystem && ready()}>
                  <button
                    class="primary-button"
                    type="button"
                    onClick={() => leave(created().projectID, props.onOpenSystem)}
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
              <Show when={created().kind === "import"} fallback={footer(() => true)}>
                <SetupConfigurationStatus projectID={created().projectID} expectInspection>
                  {(st) => footer(() => st() === "ready")}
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
