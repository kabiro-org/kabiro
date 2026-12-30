import type { JSX } from "@solidjs/web";
import { children, createMemo, createSignal, For, Show, untrack } from "solid-js";
import {
  type EnvironmentSettingsView,
  type ProjectEnvironment,
  parseEnvironmentPaste,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import {
  createSettingsDraftStore,
  SettingsAuthorityBadge,
  SettingsCardSkeleton,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import {
  consumeEnvironmentSecretPrefill,
  type DraftEnvironmentVariable,
  filterVariables,
  grantLabel,
  grants,
  isEnvironmentDirty,
  isVariableChanged,
  mergeImportedVariables,
} from "./settings-state";

type Scope = { readonly projectID: string; readonly environment: ProjectEnvironment };

export function EnvironmentSettings(props: { projectID: string; navigation?: JSX.Element }) {
  const navigation = children(() => props.navigation);
  const [environment, setEnvironment] = createSignal<ProjectEnvironment>("development");
  const [search, setSearch] = createSignal("");
  const [editingID, setEditingID] = createSignal<string | undefined>();
  const [showValue, setShowValue] = createSignal(false);
  const [quick, setQuick] = createSignal({ name: "", value: "" });

  const queryScope = createMemo<Scope | undefined>(() =>
    props.projectID ? { projectID: props.projectID, environment: environment() } : undefined,
  );
  const query = createAsyncRead<EnvironmentSettingsView, Scope>({
    scope: queryScope,
    readSource: ({ projectID }) => ({
      projectId: projectID,
      scope: "environments",
      resourceId: projectID,
    }),
    fetch: ({ projectID, environment }, signal) =>
      rpc.getEnvironment({ id: projectID, input: environment }, signal),
    fallbackError: t("settingsCore.envLoadError"),
    formatError: (cause) =>
      cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsCore.envLoadError"),
  });
  const view = query.data;
  const saveAction = createSettingsAction({
    fallbackError: t("settingsCore.envSaveError"),
    scope: () => `${props.projectID}:${environment()}`,
  });
  const form = createSettingsDraftStore({
    scope: queryScope,
    source: view,
    toDraft: (next): { version: number; variables: DraftEnvironmentVariable[] } => ({
      version: next?.version ?? 0,
      variables: next ? next.variables.map((item) => ({ ...item, id: crypto.randomUUID() })) : [],
    }),
    isDirty: (draft, baseline) =>
      saveAction.busy() || isEnvironmentDirty(draft.variables, baseline),
    onScopeChange: () => {
      setSearch("");
      setEditingID(undefined);
      setShowValue(false);
      saveAction.reset();
    },
  });

  const busy = () => saveAction.busy() || query.loading();
  const error = () => saveAction.error() || query.error();
  const editable = () => view()?.canManage === true && view()?.storeConfigured === true && !busy();
  const dirty = () => isEnvironmentDirty(form.draft.variables, form.baseline());
  const visible = createMemo(() => filterVariables(form.draft.variables, search(), editingID()));

  createChangeEffect(
    () => (environment() === "development" && view()?.canManage ? view() : undefined),
    (current) => {
      if (!current?.storeConfigured) return;
      const staged = consumeEnvironmentSecretPrefill(props.projectID);
      if (!staged.length) return;
      const existing = new Set(untrack(() => form.draft.variables.map((v) => v.name)));
      const toAdd = staged.filter((name) => !existing.has(name));
      if (!toAdd.length) return;
      let firstAddedID: string | undefined;
      form.update((d) => {
        const merged = mergeImportedVariables(
          d.variables,
          toAdd.map((name) => ({ name, value: "" })),
          true,
        );
        firstAddedID = merged.find((v) => v.name === toAdd[0])?.id;
        d.variables = merged;
      });
      if (firstAddedID) setEditingID(firstAddedID);
      saveAction.setError("");
      saveAction.setNotice(t("settingsCore.envPrefilledNotice", { count: toAdd.length }));
    },
  );

  const patchVar = (id: string, patch: Partial<DraftEnvironmentVariable>) => {
    form.update((d) => {
      const target = d.variables.find((v) => v.id === id);
      if (target) Object.assign(target, patch);
    });
    saveAction.setNotice("");
  };
  const removeVar = (id: string) => {
    if (!editable()) return;
    if (editingID() === id) setEditingID(undefined);
    form.update((d) => {
      d.variables = d.variables.filter((v) => v.id !== id);
    });
    saveAction.setNotice(t("settingsCore.envVariableRemovedNotice"));
  };
  const addQuick = () => {
    const trimmed = quick().name.trim();
    if (!trimmed || !editable()) return;
    form.update((d) => {
      d.variables = mergeImportedVariables(d.variables, [{ name: trimmed, value: quick().value }]);
    });
    setQuick({ name: "", value: "" });
    saveAction.setNotice("");
  };
  const onQuickKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addQuick();
    }
  };
  const onPaste = (e: ClipboardEvent) => {
    const text = e.clipboardData?.getData("text") ?? "";
    if (!editable() || (!text.includes("\n") && !text.includes("="))) return;
    try {
      const entries = parseEnvironmentPaste(text);
      if (!entries.length) return;
      e.preventDefault();
      form.update((d) => {
        d.variables = mergeImportedVariables(d.variables, entries);
      });
      setQuick({ name: "", value: "" });
      saveAction.setError("");
      saveAction.setNotice(t("settingsCore.envQuickPastedNotice", { count: entries.length }));
    } catch (cause) {
      saveAction.setError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsCore.envSaveError"),
      );
    }
  };
  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = view();
    if (!editable() || !current || !dirty()) return;
    const startScope = untrack(queryScope);
    const draft = form.snapshot();
    const isCurrent = () => !saveAction.disposed() && untrack(queryScope) === startScope;
    await saveAction.run(
      async () => {
        const saved = await rpc.saveEnvironment({
          projectId: props.projectID,
          environment: environment(),
          input: {
            version: draft.version,
            variables: draft.variables.map(({ id: _id, ...v }) => v),
          },
        });
        if (isCurrent()) {
          query.mutate(saved);
          form.sync(saved);
          setEditingID(undefined);
        }
        return saved;
      },
      { isCurrent, notice: t("settingsCore.envSaveNotice"), onError: () => void query.reload() },
    );
  }

  return (
    <section
      class="environment-settings model-settings-body"
      aria-label={t("settingsCore.envSectionAria")}
    >
      <header class="workspace-heading">
        <div class="workspace-heading-title basis-auto">
          <h2 class="m-0 text-xl font-semibold tracking-[var(--tracking-tight)]">
            {t("settingsCore.navEnvironments")}
          </h2>
          {navigation() && (
            <div class="workspace-action-leading hidden @max-[760px]/workspace:flex">
              {navigation()}
            </div>
          )}
        </div>
        <div class="workspace-heading-meta mt-2 mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line-subtle pb-3">
          <SettingsScopeTabs
            label={t("common.environment")}
            options={[
              { id: "development" as const, label: t("common.development") },
              { id: "main-preview" as const, label: t("settingsCore.envMainPreview") },
            ]}
            value={environment()}
            disabled={busy()}
            onChange={setEnvironment}
          />
          {view() && (
            <SettingsAuthorityBadge
              label={t(view()?.canManage ? "settingsCore.envAuthorityManager" : "common.viewOnly")}
              tone={view()?.canManage ? "project" : "readonly"}
              detail={t(
                view()?.canManage
                  ? "settingsCore.envAuthorityManagerDetail"
                  : "settingsCore.envAuthorityViewOnlyDetail",
              )}
            />
          )}
        </div>
      </header>
      <Show
        when={view()}
        fallback={
          query.loading() || (!query.error() && Boolean(props.projectID)) ? (
            <SettingsCardSkeleton
              rows={3}
              showHeader={false}
              label={t("settingsCore.envLoading")}
            />
          ) : (
            <div class="grid gap-3">
              <p role="status" class="m-0 text-sm text-ink-muted">
                {t("settingsCore.envUnavailable")}
              </p>
              {error() && (
                <Button
                  variant="quiet"
                  size="md"
                  class="justify-self-start"
                  disabled={busy()}
                  onClick={() => {
                    saveAction.reset();
                    void query.reload();
                  }}
                >
                  {t("common.retryLoading")}
                </Button>
              )}
            </div>
          )
        }
      >
        {(current) => (
          <>
            {!current().canManage && (
              <p class="model-settings-note my-2!">{t("settingsCore.envReadOnlyNotice")}</p>
            )}
            {!current().storeConfigured && (
              <p role="status">{t("settingsCore.envStoreNotConfigured")}</p>
            )}
            <Show when={form.draft.variables.length > 0}>
              <search class="mb-3" aria-label={t("settingsCore.envFilterSearchAria")}>
                <label class="relative flex min-w-0 items-center gap-2 text-xs [&>svg]:pointer-events-none [&>svg]:absolute [&>svg]:left-3 [&>svg]:text-ink-muted">
                  <Icon name="search" />
                  <Input
                    type="search"
                    class="h-auto pl-10"
                    aria-label={t("settingsCore.envSearchAria")}
                    placeholder={t("settingsCore.envSearchPlaceholder")}
                    value={search()}
                    onValueChange={setSearch}
                  />
                </label>
              </search>
            </Show>
            <form class="grid gap-3" onSubmit={(e) => void save(e)}>
              <fieldset
                class="m-0 min-w-0 divide-y divide-line-subtle border-y border-line-subtle p-0"
                aria-label={t("settingsCore.envVariablesListAria")}
              >
                <Show when={current().canManage}>
                  <div class="grid gap-1.5 bg-subpane px-3 py-3">
                    <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-center gap-2 max-[640px]:grid-cols-1">
                      <Input
                        autocomplete="off"
                        spellcheck={false}
                        disabled={!editable()}
                        aria-label={t("common.name")}
                        placeholder={t("settingsCore.envQuickAddKeyPlaceholder")}
                        value={quick().name}
                        onValueChange={(name) => setQuick((q) => ({ ...q, name }))}
                        onKeyDown={onQuickKey}
                        onPaste={onPaste}
                      />
                      <Input
                        type="password"
                        autocomplete="new-password"
                        spellcheck={false}
                        disabled={!editable()}
                        aria-label={t("settingsCore.envValueLabel")}
                        placeholder={t("settingsCore.envValueLabel")}
                        value={quick().value}
                        onValueChange={(value) => setQuick((q) => ({ ...q, value }))}
                        onKeyDown={onQuickKey}
                      />
                      <Button
                        variant="quiet"
                        size="md"
                        disabled={!editable() || !quick().name.trim()}
                        onClick={addQuick}
                      >
                        {t("common.add")}
                      </Button>
                    </div>
                    <small class="text-xs text-ink-muted">
                      {t("settingsCore.envQuickAddHint")}
                    </small>
                  </div>
                </Show>
                <For each={visible()} keyed={(v) => v.id}>
                  {(entry) => {
                    const isEditing = () => editingID() === entry().id && current().canManage;
                    const saved = () => current().variables.some((i) => i.name === entry().name);
                    const label = () => entry().name || t("settingsCore.envNewVariable");
                    return (
                      <div>
                        <article
                          class="grid min-h-10 grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-x-3 gap-y-1.5 px-4 py-2 text-sm data-[editing=true]:bg-subpane max-[600px]:grid-cols-[minmax(0,1fr)_auto]"
                          aria-label={label()}
                          data-editing={isEditing() ? "true" : undefined}
                        >
                          <div class="flex min-w-0 flex-wrap items-baseline gap-x-3">
                            <Show
                              when={current().canManage}
                              fallback={<span class="wrap-anywhere font-mono">{label()}</span>}
                            >
                              <button
                                type="button"
                                class="environment-variable-name justify-self-start wrap-anywhere font-mono"
                                disabled={!editable()}
                                onClick={() => {
                                  setShowValue(false);
                                  setEditingID(isEditing() ? undefined : entry().id);
                                }}
                              >
                                {label()}
                              </button>
                            </Show>
                            {isVariableChanged(entry(), current()) && (
                              <span class="text-xs text-ink-muted">
                                {t("settingsCore.envVariableUnsaved")}
                              </span>
                            )}
                          </div>
                          <span
                            class="text-ink-muted"
                            role="img"
                            aria-label={t("settingsCore.envValueHiddenAria")}
                          >
                            <span aria-hidden="true">••••••••••••</span>
                          </span>
                          <span class="wrap-anywhere text-ink-muted">
                            {grants
                              .filter((g) => entry()[g])
                              .map(grantLabel)
                              .join(" · ") || t("settingsCore.envNoAccess")}
                          </span>
                          <Show when={current().canManage}>
                            <Menu>
                              <MenuTrigger
                                class="inline-grid size-7 min-h-0 cursor-pointer place-items-center justify-self-end rounded-sm border border-transparent bg-transparent p-0 text-ink-muted transition-colors hover:bg-row-hover hover:text-ink pointer-coarse:size-[var(--touch-target)] [&_svg]:size-4"
                                aria-label={t("common.actionsForNamed", { name: label() })}
                                disabled={!editable()}
                              >
                                <Icon name="more" />
                              </MenuTrigger>
                              <MenuContent
                                class="w-[180px]"
                                align="end"
                                aria-label={t("common.actionsForNamed", { name: label() })}
                              >
                                <MenuItem
                                  value="edit"
                                  disabled={!editable()}
                                  onSelect={() => {
                                    setShowValue(false);
                                    setEditingID(isEditing() ? undefined : entry().id);
                                  }}
                                >
                                  {t("settingsCore.envEditVariable")}
                                </MenuItem>
                                <MenuItem
                                  value="remove"
                                  data-danger="true"
                                  disabled={!editable()}
                                  onSelect={() => removeVar(entry().id)}
                                >
                                  {t("settingsCore.envRemoveVariable")}
                                </MenuItem>
                              </MenuContent>
                            </Menu>
                          </Show>
                        </article>
                        <Show when={isEditing()}>
                          <fieldset
                            class="m-0 grid min-w-0 gap-3 border-0 border-t border-line-subtle bg-subpane px-4 py-3.5"
                            disabled={!editable()}
                            aria-label={t("settingsCore.envEditVariable")}
                          >
                            <div class="grid grid-cols-2 gap-3 @max-[580px]/workspace:grid-cols-1">
                              <label class="control-field grid min-w-0 gap-1.5 text-xs">
                                {t("common.name")}
                                <Input
                                  autocomplete="off"
                                  spellcheck={false}
                                  placeholder="API_KEY"
                                  value={entry().name}
                                  onValueChange={(name) => patchVar(entry().id, { name })}
                                />
                              </label>
                              <div class="grid min-w-0 gap-1.5">
                                <label class="control-field grid min-w-0 gap-1.5 text-xs">
                                  {t(
                                    saved()
                                      ? "settingsCore.envReplaceValue"
                                      : "settingsCore.envValueLabel",
                                  )}
                                  <Input
                                    type={showValue() ? "text" : "password"}
                                    class="font-mono"
                                    autocomplete="off"
                                    spellcheck={false}
                                    placeholder={t(
                                      saved()
                                        ? "settingsCore.envReplaceValuePlaceholder"
                                        : "settingsCore.envEnterValuePlaceholder",
                                    )}
                                    value={entry().value ?? ""}
                                    onValueChange={(value) => patchVar(entry().id, { value })}
                                  />
                                </label>
                                <label class="control-check flex items-center gap-2 text-xs">
                                  <Checkbox
                                    checked={showValue()}
                                    onCheckedChange={(c) => setShowValue(c === true)}
                                  />
                                  {t("settingsCore.envShowValue")}
                                </label>
                              </div>
                            </div>
                            <div class="flex flex-wrap items-center justify-between gap-3">
                              <div class="flex flex-wrap items-center gap-3">
                                <For each={grants}>
                                  {(grant) => (
                                    <label class="control-check flex items-center gap-2 text-xs">
                                      <Checkbox
                                        checked={entry()[grant]}
                                        onCheckedChange={(c) =>
                                          patchVar(entry().id, { [grant]: c === true })
                                        }
                                      />
                                      {grantLabel(grant)}
                                    </label>
                                  )}
                                </For>
                              </div>
                              <Button
                                variant="quiet"
                                size="md"
                                onClick={() => setEditingID(undefined)}
                              >
                                {t("settingsCore.envDoneEditing")}
                              </Button>
                            </div>
                            <p class="model-settings-note m-0 max-w-[70ch]">
                              {t("settingsCore.envAccessNote")}
                            </p>
                          </fieldset>
                        </Show>
                      </div>
                    );
                  }}
                </For>
                <Show when={visible().length === 0}>
                  <div class="grid justify-items-start gap-2 px-5 py-6 text-sm">
                    <Show
                      when={form.draft.variables.length === 0}
                      fallback={
                        <>
                          <p class="m-0">{t("settingsCore.envNoFilterMatch")}</p>
                          <Button variant="quiet" size="md" onClick={() => setSearch("")}>
                            {t("common.clearFilters")}
                          </Button>
                        </>
                      }
                    >
                      <p class="m-0">
                        {t("settingsCore.envEmptyTitle", {
                          environment: t(
                            environment() === "development"
                              ? "common.development"
                              : "settingsCore.envMainPreview",
                          ),
                        })}
                      </p>
                      <p class="model-settings-note m-0">
                        {t(
                          current().canManage
                            ? "settingsCore.envEmptyManagerHint"
                            : "settingsCore.envEmptyViewerHint",
                        )}
                      </p>
                    </Show>
                  </div>
                </Show>
              </fieldset>
              <Show when={current().canManage && dirty()}>
                <footer class="flex flex-wrap items-center justify-between gap-2">
                  <span class="model-settings-note m-0">{t("settingsCore.unsavedChanges")}</span>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    class="ms-auto"
                    disabled={!editable()}
                  >
                    {t(busy() ? "common.saving" : "settingsCore.envSaveButton")}
                  </Button>
                </footer>
              </Show>
            </form>
          </>
        )}
      </Show>
      {error() && (
        <p role="alert" class="model-settings-error">
          {error()}
        </p>
      )}
      {saveAction.notice() && <p role="status">{saveAction.notice()}</p>}
    </section>
  );
}
