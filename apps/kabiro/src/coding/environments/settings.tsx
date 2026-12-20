import type { JSX } from "@solidjs/web";
import { children, createMemo, createSignal, createUniqueId, Show, untrack } from "solid-js";
import {
  type EnvironmentSettingsView,
  type EnvironmentWrite,
  type ProjectEnvironment,
  parseEnvironmentPaste,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import {
  createSettingsDraftStore,
  SettingsAuthorityBadge,
  SettingsCardSkeleton,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { getEnvironment, saveEnvironment } from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  type EnvironmentVariable,
  filterVariables,
  isEnvironmentDirty,
  mergeImportedVariables,
} from "./settings-state";
import { EnvironmentEditor } from "./variable-row";

type EnvironmentScope = {
  readonly projectID: string;
  readonly environment: ProjectEnvironment;
};

export function EnvironmentSettings(props: { projectID: string; navigation?: JSX.Element }) {
  const navigation = children(() => props.navigation);
  const [environment, setEnvironment] = createSignal<ProjectEnvironment>("development");
  const [search, setSearch] = createSignal("");
  const [editingIndex, setEditingIndex] = createSignal<number | undefined>(undefined);
  const [pendingSwitch, setPendingSwitch] = createSignal<ProjectEnvironment | undefined>(undefined);

  const queryScope = createMemo<EnvironmentScope | undefined>(() =>
    props.projectID ? { projectID: props.projectID, environment: environment() } : undefined,
  );
  const query = createLiveQuery<EnvironmentSettingsView, EnvironmentScope>({
    scope: queryScope,
    readSource: ({ projectID }) => ({
      projectId: projectID,
      scope: "lifecycle",
      resourceId: projectID,
    }),
    staleCacheKey: ({ projectID, environment }) => `env:${projectID}:${environment}`,
    fetch: ({ projectID, environment }, signal) =>
      getEnvironment({
        data: { id: projectID, input: environment },
        ...(signal ? { signal } : {}),
      }),
    fallbackError: t("settingsCore.envLoadError"),
    formatError: (cause) =>
      cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsCore.envLoadError"),
  });
  const view = query.data;
  const saveAction = createSettingsAction({
    fallbackError: t("settingsCore.envSaveError"),
    scope: () => `${props.projectID}:${environment()}`,
  });
  const variableAccessID = `environment-access-${createUniqueId()}`;

  const form = createSettingsDraftStore({
    scope: queryScope,
    source: view,
    toDraft: (next): { variables: EnvironmentVariable[] } => ({
      variables: next ? next.variables.map((item) => ({ ...item })) : [],
    }),
    isDirty: (draft, baseline) =>
      saveAction.busy() || isEnvironmentDirty(draft.variables, baseline),
    onScopeChange: () => {
      setSearch("");
      setEditingIndex(undefined);
      setPendingSwitch(undefined);
      saveAction.reset();
    },
  });

  const busy = () => saveAction.busy() || query.loading();
  const error = () => saveAction.error() || query.error();
  const editable = () => view()?.canManage === true && view()?.storeConfigured === true && !busy();
  const dirty = () => isEnvironmentDirty(form.draft.variables, view());

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = view();
    if (!editable() || !current || !dirty()) return;
    const startScope = untrack(queryScope);
    const isCurrent = () => !saveAction.disposed() && untrack(queryScope) === startScope;
    const env = environment();
    const input: EnvironmentWrite = {
      commandID: crypto.randomUUID(),
      version: current.version,
      variables: form.snapshot().variables,
    };
    await saveAction.run(
      async () => {
        const saved = await saveEnvironment({
          data: { projectId: props.projectID, environment: env, input },
        });
        if (isCurrent()) {
          query.mutate(saved);
          form.sync(saved);
          setEditingIndex(undefined);
        }
        return saved;
      },
      {
        isCurrent,
        notice: t("settingsCore.envSaveNotice"),
        onError: () => {
          void getEnvironment({ data: { id: props.projectID, input: env } })
            .then((latest) => {
              if (isCurrent()) query.mutate(latest);
            })
            .catch(() => undefined);
        },
      },
    );
  }

  return (
    <section
      class="environment-settings model-settings-body"
      aria-label={t("settingsCore.envSectionAria")}
    >
      <header class="environment-heading workspace-heading">
        <div class="workspace-heading-title basis-auto">
          <h2 class="environment-wide-title m-0 text-xl font-semibold tracking-[var(--tracking-tight)] max-[760px]:in-[.environment-heading:has(.settings-navigation-title)]:hidden">
            {t("settingsCore.navEnvironments")}
          </h2>
          <Show when={navigation()}>
            <div class="workspace-action-leading hidden max-[760px]:flex">{navigation()}</div>
          </Show>
        </div>
        <div class="workspace-heading-meta environment-header-meta mt-2 mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line-subtle pb-3">
          <SettingsScopeTabs
            label={t("common.environment")}
            options={[
              { id: "development" as const, label: t("common.development") },
              { id: "main-preview" as const, label: t("settingsCore.envMainPreview") },
            ]}
            value={environment()}
            disabled={busy()}
            onChange={(next) =>
              next !== environment() && dirty() ? setPendingSwitch(next) : setEnvironment(next)
            }
          />
          <Show when={Boolean(view())}>
            <SettingsAuthorityBadge
              label={t(view()?.canManage ? "settingsCore.envAuthorityManager" : "common.viewOnly")}
              tone={view()?.canManage ? "project" : "readonly"}
              detail={t(
                view()?.canManage
                  ? "settingsCore.envAuthorityManagerDetail"
                  : "settingsCore.envAuthorityViewOnlyDetail",
              )}
            />
          </Show>
        </div>
      </header>
      <Show
        when={view()}
        fallback={
          <Show
            when={query.loading() || (!query.error() && Boolean(props.projectID))}
            fallback={
              <div class="grid gap-3">
                <p role="status" class="m-0 text-sm text-ink-muted">
                  {t("settingsCore.envUnavailable")}
                </p>
                <Show when={error()}>
                  <button
                    type="button"
                    class="quiet-button justify-self-start"
                    disabled={busy()}
                    onClick={() => {
                      saveAction.reset();
                      void query.reload();
                    }}
                  >
                    {t("common.retryLoading")}
                  </button>
                </Show>
              </div>
            }
          >
            <SettingsCardSkeleton
              rows={3}
              showHeader={false}
              label={t("settingsCore.envLoading")}
            />
          </Show>
        }
      >
        {(current) => (
          <>
            <Show when={!current().canManage}>
              <p class="model-settings-note my-2!">{t("settingsCore.envReadOnlyNotice")}</p>
            </Show>
            <Show when={!current().storeConfigured}>
              <p role="status">{t("settingsCore.envStoreNotConfigured")}</p>
            </Show>
            <search
              class="environment-toolbar mb-3"
              aria-label={t("settingsCore.envFilterSearchAria")}
            >
              <label class="environment-search relative flex min-w-0 items-center gap-2 text-xs [&>svg]:pointer-events-none [&>svg]:absolute [&>svg]:left-3 [&>svg]:text-ink-muted">
                <Icon name="search" />
                <Input
                  type="search"
                  class="h-auto pl-10 max-[600px]:min-h-11"
                  aria-label={t("settingsCore.envSearchAria")}
                  placeholder={t("settingsCore.envSearchPlaceholder")}
                  value={search()}
                  onValueChange={setSearch}
                />
              </label>
            </search>
            <form class="grid gap-3" onSubmit={(event) => void save(event)}>
              <EnvironmentEditor
                mode="settings"
                environment={environment()}
                current={current()}
                totalCount={form.draft.variables.length}
                visibleVariables={filterVariables(form.draft.variables, search(), editingIndex())}
                editingIndex={editingIndex()}
                canEditDraft={editable()}
                variableAccessID={variableAccessID}
                onQuickAdd={(name, value) => {
                  if (!editable()) return;
                  form.update((d) => {
                    d.variables = mergeImportedVariables(d.variables, [{ name, value }]);
                  });
                  saveAction.setNotice("");
                }}
                onPasteEnv={(text) => {
                  if (!editable()) return false;
                  try {
                    const entries = parseEnvironmentPaste(text);
                    if (!entries.length) return false;
                    form.update((d) => {
                      d.variables = mergeImportedVariables(d.variables, entries);
                    });
                    saveAction.setNotice(
                      t("settingsCore.envQuickPastedNotice", { count: entries.length }),
                    );
                    return true;
                  } catch {
                    return false;
                  }
                }}
                onOpenEdit={(i) => {
                  if (editable() && form.draft.variables[i]) setEditingIndex(i);
                }}
                onRemove={(i) => {
                  if (!editable()) return;
                  setEditingIndex(undefined);
                  form.update((d) => {
                    d.variables = d.variables.filter((_, pos) => pos !== i);
                  });
                  saveAction.setNotice(t("settingsCore.envVariableRemovedNotice"));
                }}
                onChangeVariable={(i, patch) => {
                  form.update((d) => {
                    const target = d.variables[i];
                    if (target) Object.assign(target, patch);
                  });
                  saveAction.setNotice("");
                }}
                onDoneEditing={() => setEditingIndex(undefined)}
                onClearSearch={() => setSearch("")}
              />
              <Show when={current().canManage && dirty()}>
                <footer class="environment-savebar flex flex-wrap items-center justify-between gap-2">
                  <span class="model-settings-note m-0">{t("settingsCore.unsavedChanges")}</span>
                  <button
                    type="submit"
                    class="primary-button ms-auto justify-self-start"
                    disabled={!editable()}
                  >
                    {t(busy() ? "common.saving" : "settingsCore.envSaveButton")}
                  </button>
                </footer>
              </Show>
            </form>
          </>
        )}
      </Show>
      <Show when={error()}>
        <p role="alert" class="model-settings-error">
          {error()}
        </p>
      </Show>
      <Show when={saveAction.notice()}>
        <p role="status">{saveAction.notice()}</p>
      </Show>
      <SettingsDialog
        open={Boolean(pendingSwitch())}
        title={t("settingsCore.envConfirmSwitchTitle")}
        onClose={() => setPendingSwitch(undefined)}
        footer={
          <>
            <button type="button" class="quiet-button" onClick={() => setPendingSwitch(undefined)}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="danger-button"
              onClick={() => {
                const next = pendingSwitch();
                setPendingSwitch(undefined);
                if (next) setEnvironment(next);
              }}
            >
              {t("settingsCore.envConfirmSwitchAction")}
            </button>
          </>
        }
      >
        <p class="m-0 text-sm text-ink-muted">{t("settingsCore.envConfirmSwitch")}</p>
      </SettingsDialog>
    </section>
  );
}
