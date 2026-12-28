import { createSignal, For, Show } from "solid-js";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";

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
              class="setup-choice grid grid-cols-1 gap-2 border-0 m-0 p-0 sm:grid-cols-2"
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
                    class="grid gap-2 rounded-sm border border-line-default bg-input p-3 text-left text-ink aria-pressed:border-river-deep aria-pressed:bg-accent"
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
          <div class="setup-progress grid gap-4">
            <p class={NOTE_CLS}>
              {created().kind === "import"
                ? t("settingsCore.setupImportReadyNote")
                : t("settingsCore.setupStarterReadyNote")}
            </p>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <Button variant="quiet" size="md" onClick={reset}>
                {t("settingsCore.setupStartAnotherButton")}
              </Button>
              <Button
                variant="primary"
                size="md"
                onClick={() => {
                  const id = created().projectID;
                  reset();
                  props.onProject(id);
                }}
              >
                {t("settingsCore.setupOpenProject")}
              </Button>
              <Show when={props.onOpenSystem}>
                {(openSystem) => (
                  <Button
                    variant="quiet"
                    size="md"
                    onClick={() => {
                      const id = created().projectID;
                      reset();
                      openSystem()(id);
                    }}
                  >
                    {t("settingsCore.setupOpenSystem")}
                  </Button>
                )}
              </Show>
            </div>
          </div>
        )}
      </Show>
      <div class="setup-footer mt-5 flex items-center justify-end border-t border-line-subtle pt-4">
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
