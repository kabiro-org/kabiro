import type { JSX } from "@solidjs/web";
import {
  children,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  onSettled,
  Show,
} from "solid-js";
import type {
  EnvironmentSettingsView,
  EnvironmentWrite,
  ProjectEnvironment,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { createSettingsDraftStore, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { getEnvironment, saveEnvironment } from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  EnvironmentActionsMenu,
  type EnvironmentActionsMenuHandle,
  EnvironmentFilterToolbar,
  EnvironmentHeader,
  EnvironmentImportPanel,
} from "./controls";
import {
  type ActionMenuState,
  defaultVariableFilters,
  type EnvImportState,
  type EnvironmentVariable,
  filterAndSortVariables,
  isEnvironmentDirty,
  isVariableChanged,
  mergeImportedVariables,
  previewEnvironmentImport,
  type VariableEditorState,
  type VariableFilters,
} from "./settings-state";
import { EnvironmentVariableList } from "./variable-row";

type EnvironmentScope = {
  readonly projectID: string;
  readonly environment: ProjectEnvironment;
};

export function EnvironmentSettings(props: { projectID: string; navigation?: JSX.Element }) {
  const navigation = children(() => props.navigation);
  const [environment, setEnvironment] = createSignal<ProjectEnvironment>("development");
  const [sort, setSort] = createSignal("name-asc");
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
      getEnvironment({ data: [projectID, environment], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.envLoadError"),
    formatError: (cause) =>
      cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsCore.envLoadError"),
  });
  const view = query.data;
  const saveAction = createSettingsAction({ fallbackError: t("settingsCore.envSaveError") });
  const [menuState, setMenuState] = createStore<ActionMenuState>({
    open: false,
    index: undefined,
  });
  const uid = createUniqueId();
  const [importID, variableAccessID, filtersID] = [
    `environment-import-${uid}`,
    `environment-access-${uid}`,
    `environment-filters-${uid}`,
  ];
  let menuHandle: EnvironmentActionsMenuHandle | undefined;
  let importButton: HTMLButtonElement | undefined;
  let generation = 0;

  onSettled(() => () => {
    generation += 1;
  });

  const form = createSettingsDraftStore({
    scope: queryScope,
    source: view,
    toDraft: (
      next,
    ): {
      variables: EnvironmentVariable[];
      importState: EnvImportState;
      filters: VariableFilters;
      editor: VariableEditorState;
      pendingSwitch: ProjectEnvironment | undefined;
    } => ({
      variables: next ? next.variables.map((item) => ({ ...item })) : [],
      importState: { kind: "closed" },
      filters: defaultVariableFilters(false),
      editor: { kind: "idle" },
      pendingSwitch: undefined,
    }),
    isDirty: (draft, baseline) =>
      saveAction.busy() ||
      draft.editor.kind === "editing" ||
      draft.importState.kind === "open" ||
      draft.filters.open ||
      draft.filters.search !== "" ||
      draft.filters.usage !== "all" ||
      draft.filters.state !== "all" ||
      isEnvironmentDirty(draft.variables, baseline),
    onScopeChange: () => {
      ++generation;
      saveAction.reset();
      menuHandle?.close();
    },
  });

  const busy = () => saveAction.busy() || query.loading();
  const error = () => saveAction.error() || query.error();
  const editable = () => view()?.canManage === true && view()?.storeConfigured === true && !busy();
  const dirty = () => isEnvironmentDirty(form.draft.variables, view());
  const visibleVariables = () =>
    filterAndSortVariables(
      form.draft.variables,
      view(),
      form.draft.filters,
      sort(),
      form.draft.editor,
    );
  const clearFilters = () =>
    form.patch({ filters: defaultVariableFilters(form.draft.filters.open) });

  function editVariable(index: number) {
    const variable = form.draft.variables[index];
    if (!editable() || !variable) return;
    form.patch({
      editor: {
        kind: "editing",
        index,
        sortAnchor: { name: variable.name, changed: isVariableChanged(variable, view()) },
      },
    });
  }

  function quickAddVariable(name: string, value: string) {
    if (!editable()) return;
    menuHandle?.close();
    form.update((d) => {
      d.variables = mergeImportedVariables(d.variables, [{ name, value }]);
    });
    saveAction.setNotice("");
  }

  function pasteEnvInline(text: string): boolean {
    if (!editable()) return false;
    const preview = previewEnvironmentImport({
      kind: "open",
      text,
      shown: false,
      result: { kind: "idle" },
    });
    if (
      preview.kind !== "open" ||
      preview.result.kind !== "preview" ||
      !preview.result.entries.length
    )
      return false;
    const entries = preview.result.entries;
    form.update((d) => {
      d.variables = mergeImportedVariables(d.variables, entries);
    });
    saveAction.setNotice(t("settingsCore.envQuickPastedNotice", { count: entries.length }));
    return true;
  }

  function removeVariable(index: number) {
    if (!editable()) return;
    menuHandle?.close();
    form.update((d) => {
      d.editor = { kind: "idle" };
      d.variables = d.variables.filter((_, position) => position !== index);
    });
    saveAction.setNotice(t("settingsCore.envVariableRemovedNotice"));
  }

  function changeVariable(index: number, patch: Partial<EnvironmentVariable>) {
    form.update((d) => {
      const target = d.variables[index];
      if (target) Object.assign(target, patch);
    });
    saveAction.setNotice("");
  }

  function publish(value: EnvironmentSettingsView) {
    menuHandle?.close();
    query.mutate(value);
    form.sync(value);
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = view();
    if (!editable() || !current || !dirty()) return;
    const epoch = generation;
    const isCurrent = () => epoch === generation;
    const scope = environment();
    const input: EnvironmentWrite = {
      commandID: crypto.randomUUID(),
      version: current.version,
      variables: form.snapshot().variables,
    };
    await saveAction.run(
      async () => {
        const saved = await saveEnvironment({ data: [props.projectID, scope, input] });
        if (isCurrent()) publish(saved);
        return saved;
      },
      {
        isCurrent,
        notice: t("settingsCore.envSaveNotice"),
        onError: () => {
          void getEnvironment({ data: [props.projectID, scope] })
            .then((latest) => {
              if (isCurrent()) query.mutate(latest);
            })
            .catch(() => undefined);
        },
      },
    );
  }

  function closeImport() {
    form.patch({ importState: { kind: "closed" } });
    importButton?.focus({ preventScroll: true });
  }

  function applyImport(entries: Array<{ name: string; value: string }>) {
    form.update((d) => {
      d.variables = mergeImportedVariables(d.variables, entries);
    });
    closeImport();
    clearFilters();
    saveAction.setNotice(t("settingsCore.envVariablesAddedNotice"));
  }

  return (
    <section
      class="environment-settings model-settings-body"
      aria-label={t("settingsCore.envSectionAria")}
    >
      <EnvironmentHeader
        navigation={navigation()}
        environment={environment()}
        loaded={Boolean(view())}
        canManage={Boolean(view()?.canManage)}
        canEditDraft={editable()}
        busy={busy()}
        importID={importID}
        importOpen={form.draft.importState.kind === "open"}
        importButtonRef={(button) => {
          importButton = button;
        }}
        onOpenImport={() =>
          form.patch({
            importState: { kind: "open", text: "", shown: false, result: { kind: "idle" } },
          })
        }
        onEnvironmentChange={(next) => {
          if (next !== environment() && dirty()) form.patch({ pendingSwitch: next });
          else setEnvironment(next);
        }}
      />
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
            <EnvironmentFilterToolbar
              filtersID={filtersID}
              filters={form.draft.filters}
              sort={sort()}
              onFiltersChange={(updater) =>
                form.update((d) => {
                  d.filters = typeof updater === "function" ? updater(d.filters) : updater;
                })
              }
              onSortChange={setSort}
            />
            <form class="grid gap-3" onSubmit={(event) => void save(event)}>
              <EnvironmentImportPanel
                id={importID}
                open={current().canManage && form.draft.importState.kind === "open"}
                state={
                  form.draft.importState.kind === "open"
                    ? (form.draft.importState as Extract<EnvImportState, { kind: "open" }>)
                    : undefined
                }
                canEditDraft={editable()}
                onTextChange={(text) =>
                  form.update((d) => {
                    if (d.importState.kind === "open") {
                      d.importState.text = text;
                      d.importState.result = { kind: "idle" };
                    }
                  })
                }
                onShownChange={(shown) =>
                  form.update((d) => {
                    if (d.importState.kind === "open") d.importState.shown = shown;
                  })
                }
                onPreview={() =>
                  form.update((d) => {
                    d.importState = previewEnvironmentImport(d.importState);
                  })
                }
                onApply={applyImport}
                onClose={closeImport}
              />
              <EnvironmentVariableList
                environment={environment()}
                current={current()}
                totalCount={form.draft.variables.length}
                visibleVariables={visibleVariables()}
                editor={form.draft.editor}
                menuState={menuState}
                canEditDraft={editable()}
                variableAccessID={variableAccessID}
                onQuickAdd={quickAddVariable}
                onPasteEnv={pasteEnvInline}
                onOpenMenu={(index, button) => {
                  setMenuState((m) => {
                    m.index = index;
                  });
                  menuHandle?.open(button);
                }}
                onOpenEdit={editVariable}
                onChangeVariable={changeVariable}
                onDoneEditing={() => form.patch({ editor: { kind: "idle" } })}
                onClearFilters={clearFilters}
              />
              <Show when={current().canManage && dirty()}>
                <footer class="environment-savebar flex items-center justify-between flex-wrap gap-2">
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
      <EnvironmentActionsMenu
        open={menuState.open}
        canEditDraft={editable()}
        ref={(handle) => {
          menuHandle = handle;
        }}
        onToggle={(open) =>
          setMenuState((m) => {
            m.open = open;
          })
        }
        onEdit={() => {
          const index = menuState.index;
          if (index !== undefined) editVariable(index);
        }}
        onRemove={() => {
          const index = menuState.index;
          if (index !== undefined) removeVariable(index);
        }}
      />
      <SettingsDialog
        open={Boolean(form.draft.pendingSwitch)}
        title={t("settingsCore.envConfirmSwitchTitle")}
        onClose={() => form.patch({ pendingSwitch: undefined })}
        footer={
          <>
            <button
              type="button"
              class="quiet-button"
              onClick={() => form.patch({ pendingSwitch: undefined })}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="danger-button"
              onClick={() => {
                const next = form.draft.pendingSwitch;
                form.patch({ pendingSwitch: undefined });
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
