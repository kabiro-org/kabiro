import type { JSX } from "@solidjs/web";
import {
  children,
  createMemo,
  createSignal,
  createUniqueId,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import type {
  EnvironmentSettingsView,
  EnvironmentWrite,
  ProjectEnvironment,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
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
    readSource: () => null,
    staleCacheKey: ({ projectID, environment }) => `env:${projectID}:${environment}`,
    fetch: ({ projectID, environment }, signal) =>
      getEnvironment({ data: [projectID, environment], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.envLoadError"),
    formatError: (cause) =>
      cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsCore.envLoadError"),
  });
  const view = query.data;
  const initialView = untrack(view);
  const [variables, setVariables] = createSignal<EnvironmentVariable[]>(
    initialView ? initialView.variables.map((item) => ({ ...item })) : [],
  );
  const saveAction = createSettingsAction({ fallbackError: t("settingsCore.envSaveError") });
  const [importState, setImportState] = createSignal<EnvImportState>({ kind: "closed" });
  const [filters, setFilters] = createSignal<VariableFilters>(defaultVariableFilters());
  const [editor, setEditor] = createSignal<VariableEditorState>({ kind: "idle" });
  const [pendingSwitch, setPendingSwitch] = createSignal<ProjectEnvironment | undefined>();
  const [menuState, setMenuState] = createSignal<ActionMenuState>({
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
  let lastSyncedScope = initialView
    ? `${untrack(() => props.projectID)}:${untrack(environment)}`
    : "";
  let lastSyncedView: EnvironmentSettingsView | undefined = initialView;

  onSettled(() => () => {
    generation += 1;
  });

  const busy = () => saveAction.busy() || query.loading();
  const error = () => saveAction.error() || query.error();
  const notice = saveAction.notice;
  const editable = () => view()?.canManage === true && view()?.storeConfigured === true && !busy();
  const dirty = () => isEnvironmentDirty(variables(), view());
  const visibleVariables = () =>
    filterAndSortVariables(variables(), view(), filters(), sort(), editor());

  const clearFilters = () => setFilters((current) => defaultVariableFilters(current.open));

  function editVariable(index: number) {
    const variable = variables()[index];
    if (!editable() || !variable) return;
    setEditor({
      kind: "editing",
      index,
      sortAnchor: { name: variable.name, changed: isVariableChanged(variable, view()) },
    });
  }

  function quickAddVariable(name: string, value: string) {
    if (!editable()) return;
    menuHandle?.close();
    setVariables((items) => mergeImportedVariables(items, [{ name, value }]));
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
    setVariables((items) => mergeImportedVariables(items, entries));
    saveAction.setNotice(t("settingsCore.envQuickPastedNotice", { count: entries.length }));
    return true;
  }

  function removeVariable(index: number) {
    if (!editable()) return;
    menuHandle?.close();
    setEditor({ kind: "idle" });
    setVariables((items) => items.filter((_, position) => position !== index));
    saveAction.setNotice(t("settingsCore.envVariableRemovedNotice"));
  }

  function changeVariable(index: number, patch: Partial<EnvironmentVariable>) {
    setVariables((items) =>
      items.map((item, position) => (position === index ? { ...item, ...patch } : item)),
    );
    saveAction.setNotice("");
  }

  function publish(value: EnvironmentSettingsView) {
    menuHandle?.close();
    setEditor({ kind: "idle" });
    lastSyncedScope = `${untrack(() => props.projectID)}:${untrack(environment)}`;
    lastSyncedView = value;
    query.mutate(value);
    setVariables(value.variables.map((item) => ({ ...item })));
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
      variables: variables(),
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
            .catch(() => {
              // Best-effort refresh of latest server state after a save conflict/failure.
            });
        },
      },
    );
  }

  function closeImport() {
    setImportState({ kind: "closed" });
    importButton?.focus({ preventScroll: true });
  }

  function applyImport(entries: Array<{ name: string; value: string }>) {
    setVariables((items) => mergeImportedVariables(items, entries));
    closeImport();
    clearFilters();
    saveAction.setNotice(t("settingsCore.envVariablesAddedNotice"));
  }

  createChangeEffect(
    () => [props.projectID, environment()] as const,
    () => {
      ++generation;
      lastSyncedScope = "";
      lastSyncedView = undefined;
      saveAction.reset();
      setImportState({ kind: "closed" });
      setFilters(defaultVariableFilters(false));
      setEditor({ kind: "idle" });
      setPendingSwitch(undefined);
      menuHandle?.close();
    },
    { defer: true },
  );

  createChangeEffect(
    () => [props.projectID, environment(), view()] as const,
    ([projectID, env, next]) => {
      const scopeKey = `${projectID}:${env}`;
      if (!next) {
        if (lastSyncedScope !== scopeKey) {
          setVariables([]);
          lastSyncedView = undefined;
        }
        return;
      }
      const hasDraftEdits =
        lastSyncedScope === scopeKey &&
        (untrack(saveAction.busy) ||
          untrack(editor).kind === "editing" ||
          isEnvironmentDirty(untrack(variables), lastSyncedView));
      if (hasDraftEdits) return;
      lastSyncedScope = scopeKey;
      lastSyncedView = next;
      setVariables(next.variables.map((item) => ({ ...item })));
    },
  );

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
        importOpen={importState().kind === "open"}
        importButtonRef={(button) => {
          importButton = button;
        }}
        onOpenImport={() =>
          setImportState({ kind: "open", text: "", shown: false, result: { kind: "idle" } })
        }
        onEnvironmentChange={(next) => {
          if (next !== environment() && dirty()) setPendingSwitch(next);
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
              filters={filters()}
              sort={sort()}
              onFiltersChange={setFilters}
              onSortChange={setSort}
            />
            <form class="grid gap-3" onSubmit={(event) => void save(event)}>
              <EnvironmentImportPanel
                id={importID}
                open={current().canManage && importState().kind === "open"}
                state={
                  importState().kind === "open"
                    ? (importState() as Extract<EnvImportState, { kind: "open" }>)
                    : undefined
                }
                canEditDraft={editable()}
                onTextChange={(text) =>
                  setImportState((s) =>
                    s.kind === "open" ? { ...s, text, result: { kind: "idle" } } : s,
                  )
                }
                onShownChange={(shown) =>
                  setImportState((s) => (s.kind === "open" ? { ...s, shown } : s))
                }
                onPreview={() => setImportState(previewEnvironmentImport)}
                onApply={applyImport}
                onClose={closeImport}
              />
              <EnvironmentVariableList
                environment={environment()}
                current={current()}
                totalCount={variables().length}
                visibleVariables={visibleVariables()}
                editor={editor()}
                menuState={menuState()}
                canEditDraft={editable()}
                variableAccessID={variableAccessID}
                onQuickAdd={quickAddVariable}
                onPasteEnv={pasteEnvInline}
                onOpenMenu={(index, button) => {
                  setMenuState((m) => ({ ...m, index }));
                  menuHandle?.open(button);
                }}
                onOpenEdit={editVariable}
                onChangeVariable={changeVariable}
                onDoneEditing={() => setEditor({ kind: "idle" })}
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
      <Show when={notice()}>
        <p role="status">{notice()}</p>
      </Show>
      <EnvironmentActionsMenu
        open={menuState().open}
        canEditDraft={editable()}
        ref={(handle) => {
          menuHandle = handle;
        }}
        onToggle={(open) => setMenuState((m) => ({ ...m, open }))}
        onEdit={() => {
          const index = menuState().index;
          if (index !== undefined) editVariable(index);
        }}
        onRemove={() => {
          const index = menuState().index;
          if (index !== undefined) removeVariable(index);
        }}
      />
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
