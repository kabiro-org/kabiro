import type { JSX } from "@solidjs/web";
import { children, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import type {
  EnvironmentSettingsView,
  EnvironmentWrite,
  ProjectEnvironment,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import {
  discardEnvironmentSave,
  getEnvironment,
  saveEnvironment,
} from "../../platform/server-functions/environments";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import {
  EnvironmentActionsMenu,
  type EnvironmentActionsMenuHandle,
  EnvironmentFilterToolbar,
  EnvironmentHeader,
  EnvironmentImportPanel,
  EnvironmentSaveBar,
  EnvironmentStatusNotices,
} from "./controls";
import {
  type ActionMenuState,
  defaultVariableFilters,
  type EnvImportState,
  type EnvironmentPhase,
  type EnvironmentVariable,
  environmentError,
  environmentNotice,
  filterAndSortVariables,
  isEnvironmentBusy,
  isEnvironmentDirty,
  isVariableChanged,
  mergeImportedVariables,
  pendingEnvironmentRetry,
  previewEnvironmentImport,
  type VariableEditorState,
  type VariableFilters,
} from "./settings-state";
import { EnvironmentVariableList } from "./variable-row";

async function runDiscardEnvironmentSave(
  projectID: string,
  scope: EnvironmentSettingsView["environment"],
  commandID: string,
  currentRetry: EnvironmentWrite | undefined,
): Promise<
  | { ok: true; value: EnvironmentSettingsView; phase: EnvironmentPhase }
  | { ok: false; phase: EnvironmentPhase }
> {
  try {
    const value = await serverCall(discardEnvironmentSave({ data: [projectID, scope, commandID] }));
    return {
      ok: true,
      value,
      phase: { kind: "ready", notice: t("settingsCore.envDiscardNotice") },
    };
  } catch {
    return {
      ok: false,
      phase: {
        kind: "ready",
        pendingRetry: currentRetry,
        error: t("settingsCore.envDiscardError"),
      },
    };
  }
}

async function runSaveEnvironment(
  projectID: string,
  scope: EnvironmentSettingsView["environment"],
  input: EnvironmentWrite,
): Promise<
  | { ok: true; value: EnvironmentSettingsView; phase: EnvironmentPhase }
  | { ok: false; latest?: EnvironmentSettingsView | undefined; phase: EnvironmentPhase }
> {
  try {
    const value = await serverCall(saveEnvironment({ data: [projectID, scope, input] }));
    return {
      ok: true,
      value,
      phase: {
        kind: "ready",
        notice: t("settingsCore.envSaveNotice"),
      },
    };
  } catch (cause) {
    const latest = await serverCall(getEnvironment({ data: [projectID, scope] })).catch(
      () => undefined,
    );
    const keepRetry = !latest || (latest.pending && latest.pendingCommandID === input.commandID);
    return {
      ok: false,
      latest,
      phase: {
        kind: "ready",
        pendingRetry: keepRetry ? input : undefined,
        error:
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.envSaveError"),
      },
    };
  }
}

type EnvironmentScope = {
  readonly projectID: string;
  readonly environment: ProjectEnvironment;
};

type EnvironmentSettingsProps = { projectID: string; navigation?: JSX.Element };

export function EnvironmentSettings(props: EnvironmentSettingsProps) {
  const [environment, setEnvironment] = createSignal<ProjectEnvironment>("development");
  const [sort, setSort] = createSignal("name-asc");
  return (
    <EnvironmentDocument
      projectID={props.projectID}
      environment={environment()}
      navigation={props.navigation}
      onEnvironmentChange={setEnvironment}
      sort={sort()}
      onSortChange={setSort}
    />
  );
}

function EnvironmentDocument(
  props: EnvironmentSettingsProps & {
    environment: ProjectEnvironment;
    onEnvironmentChange(scope: ProjectEnvironment): void;
    sort: string;
    onSortChange(value: string): void;
  },
) {
  const navigation = children(() => props.navigation);
  const environment = () => props.environment;
  const queryScope = createMemo<EnvironmentScope | undefined>(() =>
    props.projectID ? { projectID: props.projectID, environment: environment() } : undefined,
  );
  const query = createLiveQuery<EnvironmentSettingsView, EnvironmentScope>({
    scope: queryScope,
    readSource: () => null,
    staleCacheKey: ({ projectID, environment }) => `env:${projectID}:${environment}`,
    fetch: ({ projectID, environment }, signal) =>
      serverCall(getEnvironment({ data: [projectID, environment], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.envLoadError"),
    formatError: (cause) =>
      cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsCore.envLoadError"),
  });
  const view = query.data;
  const initialView = untrack(view);
  const [variables, setVariables] = createSignal<EnvironmentVariable[]>(
    initialView ? initialView.variables.map((item) => ({ ...item })) : [],
  );
  const [phase, setPhase] = createSignal<EnvironmentPhase>({ kind: "ready" });
  const [importState, setImportState] = createSignal<EnvImportState>({ kind: "closed" });
  const [filters, setFilters] = createSignal<VariableFilters>(defaultVariableFilters());
  const [editor, setEditor] = createSignal<VariableEditorState>({ kind: "idle" });
  const [pendingEnvironmentSwitch, setPendingEnvironmentSwitch] = createSignal<
    ProjectEnvironment | undefined
  >();
  const [menuState, setMenuState] = createSignal<ActionMenuState>({
    open: false,
    index: undefined,
  });
  const importID = `environment-import-${crypto.randomUUID()}`;
  const variableAccessID = `environment-access-${crypto.randomUUID()}`;
  const filtersID = `environment-filters-${crypto.randomUUID()}`;
  let menuHandle: EnvironmentActionsMenuHandle | undefined;
  let addButton: HTMLButtonElement | undefined;
  let importButton: HTMLButtonElement | undefined;
  let generation = 0;
  let lastSyncedScope = initialView
    ? `${untrack(() => props.projectID)}:${untrack(environment)}`
    : "";
  let lastSyncedView: EnvironmentSettingsView | undefined = initialView;

  onCleanup(() => {
    generation += 1;
  });

  const busy = () => isEnvironmentBusy(phase()) || query.loading();
  const saving = () => phase().kind === "saving";
  const retry = () => pendingEnvironmentRetry(phase());
  const unconfirmed = () => !saving() && (Boolean(retry()) || Boolean(view()?.pending));
  const error = () => environmentError(phase()) || query.error();
  const notice = () => environmentNotice(phase());
  const editable = () =>
    view()?.canManage === true &&
    view()?.storeConfigured === true &&
    !busy() &&
    (!view()?.pending || Boolean(retry()));
  const canEditDraft = () => editable() && !retry();
  const dirty = () => isEnvironmentDirty(variables(), view());
  const visibleVariables = () =>
    filterAndSortVariables(variables(), view(), filters(), props.sort, editor());

  function setDraftNotice(message: string, clearRetry = false) {
    setPhase((current) =>
      current.kind === "ready"
        ? {
            ...current,
            pendingRetry: clearRetry ? undefined : current.pendingRetry,
            notice: message,
          }
        : current,
    );
  }
  function clearFilters() {
    setFilters((current) => defaultVariableFilters(current.open));
  }
  function editVariable(index: number) {
    const variable = variables()[index];
    if (!canEditDraft() || !variable) return;
    setEditor({
      kind: "editing",
      index,
      sortAnchor: { name: variable.name, changed: isVariableChanged(variable, view()) },
    });
  }
  function addVariable() {
    if (!canEditDraft()) return;
    clearFilters();
    const index = variables().length;
    setEditor({ kind: "editing", index, sortAnchor: { name: "", changed: true } });
    setVariables((items) => [
      ...items,
      { name: "", value: "", runtime: true, verification: false },
    ]);
    setDraftNotice("");
  }
  function quickAddVariable(name: string, value: string) {
    if (!canEditDraft()) return;
    menuHandle?.close();
    setVariables((items) => {
      const existing = items.findIndex((item) => item.name === name);
      if (existing >= 0) {
        return items.map((item, position) => (position === existing ? { ...item, value } : item));
      }
      return [...items, { name, value, runtime: true, verification: false }];
    });
    setDraftNotice("");
  }
  function pasteEnvInline(text: string): boolean {
    if (!canEditDraft()) return false;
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
    ) {
      return false;
    }
    const entries = preview.result.entries;
    setVariables((items) => mergeImportedVariables(items, entries));
    setDraftNotice(t("settingsCore.envQuickPastedNotice", { count: entries.length }));
    return true;
  }
  function removeVariable(index: number) {
    if (!canEditDraft()) return;
    menuHandle?.close();
    setEditor({ kind: "idle" });
    setVariables((items) => items.filter((_, position) => position !== index));
    setDraftNotice(t("settingsCore.envVariableRemovedNotice"));
    addButton?.focus({ preventScroll: true });
  }
  function changeVariable(index: number, patch: Partial<EnvironmentVariable>) {
    if (retry()) return;
    setVariables((items) =>
      items.map((item, position) => (position === index ? { ...item, ...patch } : item)),
    );
    setDraftNotice("");
  }
  function publish(value: EnvironmentSettingsView) {
    menuHandle?.close();
    setEditor({ kind: "idle" });
    lastSyncedScope = `${untrack(() => props.projectID)}:${untrack(environment)}`;
    lastSyncedView = value;
    query.mutate(value);
    setVariables(value.variables.map((item) => ({ ...item })));
  }
  async function reload() {
    setPhase({ kind: "ready" });
    await query.reload();
  }
  async function discardPending() {
    const currentRetry = retry();
    const commandID = view()?.pendingCommandID ?? currentRetry?.commandID;
    if (!commandID || !view()?.canManage || busy()) return;
    const epoch = generation;
    setPhase({ kind: "discarding", pendingRetry: currentRetry });
    const outcome = await runDiscardEnvironmentSave(
      props.projectID,
      environment(),
      commandID,
      currentRetry,
    );
    if (epoch !== generation) return;
    if (outcome.ok) publish(outcome.value);
    setPhase(outcome.phase);
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = view();
    const currentRetry = retry();
    if (!editable() || !current || (!dirty() && !currentRetry)) return;
    const epoch = generation;
    const input = currentRetry ?? {
      commandID: crypto.randomUUID(),
      version: current.version,
      variables: variables(),
    };
    setPhase({ kind: "saving", retry: input });
    const outcome = await runSaveEnvironment(props.projectID, environment(), input);
    if (epoch !== generation) return;
    if (outcome.ok) publish(outcome.value);
    else if (outcome.latest) query.mutate(outcome.latest);
    setPhase(outcome.phase);
  }
  function closeImport() {
    setImportState({ kind: "closed" });
    importButton?.focus({ preventScroll: true });
  }
  function applyImport(entries: Array<{ name: string; value: string }>) {
    setVariables((items) => mergeImportedVariables(items, entries));
    closeImport();
    clearFilters();
    setDraftNotice(t("settingsCore.envVariablesAddedNotice"), true);
  }
  createChangeEffect(
    () => [props.projectID, environment()] as const,
    () => {
      ++generation;
      lastSyncedScope = "";
      lastSyncedView = undefined;
      setPhase({ kind: "ready" });
      setImportState({ kind: "closed" });
      setFilters(defaultVariableFilters(false));
      setEditor({ kind: "idle" });
      setPendingEnvironmentSwitch(undefined);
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
      const scopeChanged = lastSyncedScope !== scopeKey;
      const currentPhase = untrack(phase);
      const hasDraftEdits =
        !scopeChanged &&
        (currentPhase.kind !== "ready" ||
          Boolean(pendingEnvironmentRetry(currentPhase)) ||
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
        canEditDraft={canEditDraft()}
        busy={busy()}
        importID={importID}
        importOpen={importState().kind === "open"}
        importButtonRef={(button) => {
          importButton = button;
        }}
        addButtonRef={(button) => {
          addButton = button;
        }}
        onOpenImport={() =>
          setImportState({ kind: "open", text: "", shown: false, result: { kind: "idle" } })
        }
        onAddVariable={addVariable}
        onEnvironmentChange={(next) => {
          if (next !== environment() && dirty()) {
            setPendingEnvironmentSwitch(next);
            return;
          }
          props.onEnvironmentChange(next);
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
                    onClick={() => void reload()}
                  >
                    {t("settingsCore.envRetryLoading")}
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
            <EnvironmentStatusNotices
              current={saving() ? { ...current(), pending: false } : current()}
              hasRetry={Boolean(retry()) && !saving()}
              busy={busy()}
              onDiscardPending={() => void discardPending()}
            />
            <EnvironmentFilterToolbar
              filtersID={filtersID}
              filters={filters()}
              sort={props.sort}
              onFiltersChange={setFilters}
              onSortChange={props.onSortChange}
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
                canEditDraft={canEditDraft()}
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
                variables={variables()}
                totalCount={variables().length}
                visibleVariables={visibleVariables()}
                editor={editor()}
                menuState={menuState()}
                canEditDraft={canEditDraft()}
                variableAccessID={variableAccessID}
                onQuickAdd={quickAddVariable}
                onPasteEnv={pasteEnvInline}
                onOpenMenu={(index, button) => {
                  setMenuState((m) => ({ ...m, index }));
                  menuHandle?.open(button);
                }}
                onOpenEdit={editVariable}
                onChangeVariable={changeVariable}
                onDoneEditing={() => {
                  setEditor({ kind: "idle" });
                  addButton?.focus({ preventScroll: true });
                }}
                onClearFilters={clearFilters}
              />
              <EnvironmentSaveBar
                visible={current().canManage && (dirty() || Boolean(retry()) || current().pending)}
                unconfirmed={unconfirmed()}
                editable={editable()}
                busy={busy()}
                hasRetry={Boolean(retry()) && !saving()}
              />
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
        canEditDraft={canEditDraft()}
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
        open={Boolean(pendingEnvironmentSwitch())}
        title={t("settingsCore.envConfirmSwitchTitle")}
        onClose={() => setPendingEnvironmentSwitch(undefined)}
        footer={
          <>
            <button
              type="button"
              class="quiet-button"
              onClick={() => setPendingEnvironmentSwitch(undefined)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="danger-button"
              onClick={() => {
                const next = pendingEnvironmentSwitch();
                setPendingEnvironmentSwitch(undefined);
                if (next) props.onEnvironmentChange(next);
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
