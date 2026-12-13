import {
  createMemo,
  createSignal,
  createStore,
  For,
  onCleanup,
  Show,
  snapshot,
  untrack,
} from "solid-js";
import {
  type InheritedModelSettingsView,
  type ModelRole,
  type ModelSettingsView,
  modelRoles,
  type PersonalModelSettings,
  type ProjectModelSettings as ProjectSettings,
} from "#domain/models";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import {
  getModelSettings,
  getProjectModels,
  saveModelSettings,
  savePersonalModels,
  saveProjectModels,
} from "../../platform/server-functions/agents";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { ModelConnectionSettings } from "./connection-settings";

type ModelScope = "system" | "project" | "personal";

const SETTINGS_BODY_CLASS =
  "model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 max-[760px]:px-4 max-[760px]:pt-3 max-[760px]:pb-5";

const roleLabel = (role: ModelRole) =>
  role === "planning" ? t("common.planning") : t("common.build");

const toggleModelId = (ids: readonly string[], id: string, checked: boolean) =>
  checked ? [...new Set([...ids, id])] : ids.filter((model) => model !== id);

function PermittedModelPicker(props: {
  models: readonly string[];
  selected: readonly string[];
  busy: boolean;
  onToggle: (id: string, checked: boolean) => void;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    return q ? props.models.filter((id) => id.toLowerCase().includes(q)) : props.models;
  });
  const selectedCount = () => props.models.filter((id) => props.selected.includes(id)).length;

  return (
    <div class="grid gap-2">
      <button
        type="button"
        aria-expanded={expanded() ? "true" : "false"}
        class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm border border-line-subtle bg-window px-3 py-1.5 text-left text-xs font-medium text-ink transition-colors hover:border-line-accent"
        onClick={() => setExpanded((v) => !v)}
      >
        <span>
          {t("settingsCore.modelsPermittedModels")} ({selectedCount()}/{props.models.length})
        </span>
        <span class="text-[10px] text-ink-faint">{expanded() ? "▾" : "▸"}</span>
      </button>
      <Show when={expanded()}>
        <div class="grid gap-2 rounded-sm border border-line-subtle bg-window/70 p-2.5">
          <Input
            type="text"
            class="h-7.5 w-full rounded-sm border border-line-subtle bg-card px-2.5 text-xs text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
            placeholder={t("settingsCore.modelsFilterPlaceholder")}
            value={query()}
            onValueChange={setQuery}
          />
          <div class="grid max-h-52 grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
            <For each={filtered()}>
              {(id) => (
                <label class="model-checkbox flex items-center gap-2 rounded-xs px-1.5 py-1 font-mono text-xs text-ink hover:bg-code [overflow-wrap:anywhere]">
                  <Checkbox
                    checked={props.selected.includes(id)}
                    disabled={props.busy}
                    onCheckedChange={(checked) => props.onToggle(id, checked === true)}
                  />
                  <span class="truncate">{id}</span>
                </label>
              )}
            </For>
          </div>
        </div>
      </Show>
    </div>
  );
}

function createModelSettingsForm<
  View,
  Draft extends object,
  Scope = string,
  ReopenKey = undefined,
>(options: {
  scope: () => Scope;
  active: () => boolean;
  reopenKey?: () => ReopenKey;
  staleCacheKey: (scope: Scope) => string;
  fetch: (scope: Scope, signal?: AbortSignal) => Promise<View>;
  toDraft: (view: View | undefined) => Draft;
  isDirty: (draft: Draft, baseline: View, reopenKey: ReopenKey) => boolean;
  save: (input: { view: View; draft: Draft; scope: Scope }) => Promise<View>;
  onScopeChange?: () => void;
}) {
  const query = createLiveQuery<View, Scope>({
    scope: options.scope,
    readSource: () => null,
    fetch: options.fetch,
    fallbackError: t("settingsCore.modelsLoadFailed"),
    staleCacheKey: options.staleCacheKey,
  });
  const initialView = untrack(query.data);
  let baselineScope: Scope | undefined = initialView ? untrack(options.scope) : undefined;
  const [store, setStore] = createStore<{ baseline: View | undefined; draft: Draft }>({
    baseline: initialView,
    draft: options.toDraft(initialView),
  });
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [saveError, setSaveError] = createSignal("");
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const error = () => saveError() || query.error();
  const currentReopenKey = () => options.reopenKey?.() as ReopenKey;
  const dirty = (key: ReopenKey = currentReopenKey()) =>
    store.baseline !== undefined && options.isDirty(store.draft, store.baseline, key);

  function publish(value: View, scope: Scope = options.scope()) {
    baselineScope = scope;
    setStore((next) => {
      next.baseline = value;
      next.draft = options.toDraft(value);
    });
  }

  function updateDraft(updater: (draft: Draft) => void) {
    setStore((next) => updater(next.draft));
    setSaved(false);
  }

  createChangeEffect(
    options.scope,
    () => {
      options.onScopeChange?.();
      setSaved(false);
      setSaveError("");
    },
    { defer: true },
  );
  createChangeEffect(
    () => [options.scope(), query.data()] as const,
    ([scope, value]) => {
      if (value && (baselineScope !== scope || !untrack(() => dirty()))) publish(value, scope);
    },
  );

  let wasActive = untrack(options.active);
  let lastReopenKey = untrack(currentReopenKey);
  createChangeEffect(
    () => ({ active: options.active(), reopenKey: currentReopenKey() }),
    ({ active, reopenKey }) => {
      const refresh = active && (!wasActive || !Object.is(reopenKey, lastReopenKey));
      wasActive = active;
      lastReopenKey = reopenKey;
      if (refresh && untrack(() => query.data() && !saving() && !dirty(reopenKey))) {
        void query.reload();
      }
    },
  );

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const current = query.data();
    if (!current || saving()) return;
    const targetScope = options.scope();
    const draftSnapshot = snapshot(store.draft) as Draft;
    setSaving(true);
    setSaved(false);
    setSaveError("");
    try {
      const value = await options.save({ view: current, draft: draftSnapshot, scope: targetScope });
      if (!disposed && targetScope === options.scope()) {
        query.mutate(value);
        publish(value, targetScope);
        setSaved(true);
      }
    } catch (cause) {
      if (!disposed && targetScope === options.scope()) {
        setSaveError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.modelsSaveFailed"),
        );
      }
    } finally {
      if (!disposed) setSaving(false);
    }
  }

  return {
    query,
    data: query.data,
    get draft(): Draft {
      return store.draft;
    },
    saving,
    saved,
    error,
    dirty,
    isDisposed: () => disposed,
    publish,
    updateDraft,
    submit,
    reloadFromError() {
      const targetScope = options.scope();
      setSaveError("");
      void query.reload().then(() => {
        const fresh = query.data();
        if (!disposed && fresh && !query.error() && options.scope() === targetScope) {
          publish(fresh, targetScope);
        }
      });
    },
  };
}

function ModelSettingsErrorBanner(props: {
  error: string;
  disabled: boolean;
  onReload: () => void;
}) {
  return (
    <Show when={props.error}>
      <div class="model-settings-error mt-4 text-sm text-danger">
        <p role="alert">{props.error}</p>
        <button
          type="button"
          class="quiet-button"
          disabled={props.disabled}
          onClick={props.onReload}
        >
          {t("settingsCore.reloadSettings")}
        </button>
      </div>
    </Show>
  );
}

function SystemModelSettings(props: {
  active?: boolean;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const [connectionBusy, setConnectionBusy] = createSignal(false);
  const form = createModelSettingsForm<
    ModelSettingsView,
    { rules: ModelSettingsView["rules"] | undefined },
    "system"
  >({
    scope: () => "system",
    active: () => props.active !== false,
    staleCacheKey: () => "models:system",
    fetch: (_scope, signal) =>
      serverCall(getModelSettings({ data: [], ...(signal ? { signal } : {}) })),
    toDraft: (value) => ({ rules: value ? structuredClone(value.rules) : undefined }),
    isDirty: (draft, baseline) => JSON.stringify(draft.rules) !== JSON.stringify(baseline.rules),
    save: ({ view, draft }) =>
      serverCall(
        saveModelSettings({
          data: [
            {
              version: view.version,
              planningModelId: view.planningModelId,
              buildModelId: view.buildModelId,
              rules: draft.rules,
            },
          ],
        }),
      ),
  });

  const configuredSettings = createMemo(() => {
    const current = form.data();
    return current?.connection.configured ? current : undefined;
  });

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <ModelConnectionSettings
        active={props.active !== false}
        settings={form.data()}
        settingsError={form.error()}
        disabled={form.saving() || form.dirty()}
        onBusy={setConnectionBusy}
        onChange={async () => {
          await form.query.reload();
          if (!form.isDisposed()) await props.onModelsChanged?.();
        }}
      />
      <Show when={configuredSettings()}>
        {(current) => (
          <form class="mt-4" onSubmit={(event) => void form.submit(event)}>
            <SettingsCard
              title={t("settingsCore.modelsOverridePolicyTitle")}
              description={t("settingsCore.modelsOverridePolicyDescription")}
              class="model-policy-section"
              footerHint={
                <span role="status" class="text-xs text-ink-muted">
                  {t(
                    form.saved()
                      ? "settingsCore.modelsDefaultsSaved"
                      : current().source === "environment"
                        ? "settingsCore.modelsUsingEnvDefaults"
                        : "settingsCore.modelsAdminDefaults",
                  )}
                </span>
              }
              footer={
                <div class="control-actions">
                  <Show when={form.dirty()}>
                    <button
                      type="button"
                      class="quiet-button"
                      disabled={form.saving()}
                      onClick={() => form.publish(current())}
                    >
                      {t("common.cancel")}
                    </button>
                  </Show>
                  <button
                    type="submit"
                    class="primary-button"
                    disabled={
                      form.saving() ||
                      connectionBusy() ||
                      (!form.dirty() && current().source !== "environment") ||
                      !current().models.includes(current().planningModelId) ||
                      !current().models.includes(current().buildModelId)
                    }
                  >
                    {t(form.saving() ? "common.saving" : "settingsCore.modelsSavePermissions")}
                  </button>
                </div>
              }
            >
              <div class="model-policy grid gap-4 text-sm text-ink-muted">
                <For each={modelRoles}>
                  {(role) => {
                    const rule = () => form.draft.rules?.[role] ?? current().rules[role];
                    const busy = () => form.saving() || connectionBusy();
                    const patchRule = (patch: Partial<ModelSettingsView["rules"][ModelRole]>) =>
                      form.updateDraft((draft) => {
                        const base = draft.rules ?? current().rules;
                        draft.rules = { ...base, [role]: { ...base[role], ...patch } };
                      });
                    return (
                      <fieldset class="m-0 grid gap-2.5 rounded-sm border border-line-subtle bg-card px-4 py-3">
                        <legend class="px-1 text-xs font-semibold text-ink-muted">
                          {t("settingsCore.modelsRolePermissionsTitle", { role: roleLabel(role) })}
                        </legend>
                        <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere] pointer-coarse:min-h-[var(--touch-target)]">
                          <Checkbox
                            checked={rule().allowOverride}
                            disabled={busy()}
                            onCheckedChange={(checked) =>
                              patchRule({ allowOverride: checked === true })
                            }
                          />
                          {t("settingsCore.modelsAllowProjectPersonalOverrides")}
                        </label>
                        <PermittedModelPicker
                          models={current().models}
                          selected={rule().models}
                          busy={busy()}
                          onToggle={(id, checked) =>
                            patchRule({ models: toggleModelId(rule().models, id, checked) })
                          }
                        />
                      </fieldset>
                    );
                  }}
                </For>
              </div>
            </SettingsCard>
          </form>
        )}
      </Show>
      <ModelSettingsErrorBanner
        error={form.error()}
        disabled={form.saving()}
        onReload={form.reloadFromError}
      />
    </div>
  );
}

export function ModelSettings(props: {
  active?: boolean;
  systemManager: boolean;
  projectManager: boolean;
  developer?: boolean;
  project: { id: string; name: string } | undefined;
  scope?: ModelScope | undefined;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const scopes = createMemo((): SettingsScopeOption<ModelScope>[] => [
    ...(props.systemManager
      ? [
          {
            id: "system" as const,
            label: t("settingsCore.modelsScopeKabiroDefaults"),
            hint: t("settingsCore.modelsScopeKabiroDefaultsHint"),
          },
        ]
      : []),
    ...(props.project && props.projectManager
      ? [
          {
            id: "project" as const,
            label: t("common.projectNamed", { name: props.project.name }),
            hint: t("common.projectScopeHint"),
          },
        ]
      : []),
    ...(props.project && props.developer !== false
      ? [
          {
            id: "personal" as const,
            label: t("settingsCore.modelsScopePersonal"),
            hint: t("settingsCore.modelsScopePersonalHint", { name: props.project.name }),
          },
        ]
      : []),
  ]);

  const [selectedScope, setSelectedScope] = createSignal<ModelScope>(
    untrack(() =>
      props.scope && scopes().some((i) => i.id === props.scope)
        ? props.scope
        : (scopes()[0]?.id ?? "personal"),
    ),
  );

  createChangeEffect(
    () => ({ available: scopes(), requested: props.scope }),
    ({ available, requested }) => {
      if (requested && available.some((i) => i.id === requested)) setSelectedScope(requested);
      else if (!available.some((i) => i.id === untrack(selectedScope)))
        setSelectedScope(available[0]?.id ?? "personal");
    },
  );

  const authority = () =>
    selectedScope() === "system"
      ? {
          label: t("settingsCore.authorityKabiroAdmin"),
          tone: "system" as const,
          detail: t("settingsCore.modelsAuthorityKabiroDetail"),
        }
      : selectedScope() === "project"
        ? {
            label: t("settingsCore.modelsAuthorityProjectLabel"),
            tone: "project" as const,
            detail: t("settingsCore.modelsAuthorityProjectDetail", {
              name: props.project?.name ?? t("common.thisProjectLower"),
            }),
          }
        : {
            label: t("settingsCore.modelsAuthorityPersonalLabel"),
            tone: "personal" as const,
            detail: t("settingsCore.modelsAuthorityPersonalDetail"),
          };

  return (
    <section class="settings-configuration" aria-label={t("settingsCore.modelsAgentSettingsAria")}>
      <div class="model-settings-scope-wrap mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-1 pb-0 max-[760px]:px-4">
        <div class="settings-scope-bar mb-0!">
          <Show when={scopes().length > 1}>
            <SettingsScopeTabs
              label={t("settingsCore.modelsScopeLabel")}
              options={scopes()}
              value={selectedScope()}
              onChange={setSelectedScope}
            />
          </Show>
          <div class="settings-scope-bar-controls">
            <SettingsAuthorityBadge
              label={authority().label}
              tone={authority().tone}
              detail={authority().detail}
            />
          </div>
        </div>
      </div>
      <Show
        when={selectedScope() === "system" && props.systemManager}
        fallback={
          <Show when={props.project}>
            {(project) => (
              <ProjectModelSettings
                active={props.active ?? true}
                projectID={project().id}
                management={selectedScope() === "project"}
              />
            )}
          </Show>
        }
      >
        <SystemModelSettings
          active={props.active ?? true}
          onModelsChanged={props.onModelsChanged}
        />
      </Show>
    </section>
  );
}

type ProjectModelDraft = {
  project: ProjectSettings | undefined;
  personal: PersonalModelSettings | undefined;
};

function ProjectModelSettings(props: { projectID: string; management: boolean; active?: boolean }) {
  const [permissionsRole, setPermissionsRole] = createSignal<ModelRole | undefined>(undefined);
  const form = createModelSettingsForm<
    InheritedModelSettingsView,
    ProjectModelDraft,
    string,
    boolean
  >({
    scope: () => props.projectID,
    active: () => props.active !== false,
    reopenKey: () => props.management,
    staleCacheKey: (projectID) => `models:project:${projectID}`,
    fetch: (projectID, signal) =>
      serverCall(getProjectModels({ data: [projectID], ...(signal ? { signal } : {}) })),
    toDraft: (value) => ({
      project: value ? structuredClone(value.project) : undefined,
      personal: value ? structuredClone(value.personal) : undefined,
    }),
    isDirty: (draft, baseline, manageFlag) => {
      const manage = manageFlag && baseline.canManageProject === true;
      return (
        JSON.stringify(manage ? draft.project : draft.personal) !==
        JSON.stringify(manage ? baseline.project : baseline.personal)
      );
    },
    save: ({ draft, scope }) => {
      if (management()) {
        if (!draft.project) return Promise.reject(new Error(t("settingsCore.modelsSaveFailed")));
        return serverCall(saveProjectModels({ data: [scope, draft.project] }));
      }
      if (!draft.personal) return Promise.reject(new Error(t("settingsCore.modelsSaveFailed")));
      return serverCall(savePersonalModels({ data: [scope, draft.personal] }));
    },
    onScopeChange: () => setPermissionsRole(undefined),
  });
  const management = () => props.management && form.data()?.canManageProject === true;

  const updateProjectRole = (
    role: ModelRole,
    updater: (current: ProjectSettings[ModelRole]) => ProjectSettings[ModelRole],
  ) =>
    form.updateDraft((draft) => {
      if (!draft.project) return;
      draft.project = {
        ...snapshot(draft.project),
        [role]: updater(snapshot(draft.project[role])),
      };
    });

  const select = (role: ModelRole, id: string | null) =>
    management()
      ? updateProjectRole(role, (current) => ({ ...current, modelId: id }))
      : form.updateDraft((draft) => {
          if (!draft.personal) return;
          if (role === "planning") draft.personal.planningModelId = id;
          else draft.personal.buildModelId = id;
        });

  const selection = (role: ModelRole) =>
    management()
      ? form.draft.project?.[role].modelId
      : role === "planning"
        ? form.draft.personal?.planningModelId
        : form.draft.personal?.buildModelId;

  const allowedFor = (current: InheritedModelSettingsView, role: ModelRole) =>
    management()
      ? current.system.rules[role].models.filter((id) => current.system.models.includes(id))
      : current.effective[role].models;
  const lockedFor = (current: InheritedModelSettingsView, role: ModelRole) =>
    management()
      ? !current.system.rules[role].allowOverride
      : !current.effective[role].allowOverride;

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <Show
        when={form.data()}
        fallback={
          <Show
            when={form.query.loading() || !form.error()}
            fallback={
              <p class="model-settings-error" role="status">
                {t("settingsCore.modelsLoadUnavailable")}
              </p>
            }
          >
            <SettingsCardSkeleton rows={2} hasFooter label={t("settingsCore.modelsLoading")} />
          </Show>
        }
      >
        {(current) => (
          <form class="grid gap-3" onSubmit={(event) => void form.submit(event)}>
            <SettingsCard
              title={t(
                management()
                  ? "settingsCore.modelsProjectDefaultsTitle"
                  : "settingsCore.modelsPersonalOverridesTitle",
              )}
              description={t(
                management()
                  ? "settingsCore.modelsProjectDefaultsDescription"
                  : "settingsCore.modelsPersonalOverridesDescription",
              )}
              footerHint={
                <span role="status">
                  {t(
                    form.saved()
                      ? "settingsCore.modelsSettingsSaved"
                      : "settingsCore.modelsAppliesNewWork",
                  )}
                </span>
              }
              footer={
                <button
                  type="submit"
                  class="primary-button"
                  disabled={form.saving() || !form.dirty()}
                >
                  {t(form.saving() ? "common.saving" : "settingsCore.modelsSaveButton")}
                </button>
              }
            >
              <div class="settings-rows">
                <For each={modelRoles}>
                  {(role) => {
                    const label = () => roleLabel(role);
                    const effective = () =>
                      management() ? current().projectEffective[role] : current().effective[role];
                    const allowed = () => allowedFor(current(), role);
                    const locked = () => lockedFor(current(), role);
                    const sourceLabel = () =>
                      t(
                        effective().source === "personal"
                          ? "settingsCore.modelsSourcePersonal"
                          : effective().source === "project"
                            ? "common.projectDefault"
                            : "settingsCore.modelsSourceKabiro",
                      );
                    return (
                      <section
                        class="settings-row model-role-row"
                        aria-label={t("settingsCore.modelsRoleConfigAria", { role: label() })}
                      >
                        <div class="settings-row-copy">
                          <label for={`${role}-project-model`}>
                            <strong>{label()}</strong>
                          </label>
                          <div class="model-effective flex flex-wrap items-baseline gap-2 [overflow-wrap:anywhere]">
                            <span class="text-xs text-ink-muted">{effective().modelId}</span>
                            <small class="text-xs text-ink-muted">
                              {t(
                                effective().available
                                  ? "settingsCore.modelsSourceLine"
                                  : "settingsCore.modelsSourceUnavailableLine",
                                { source: sourceLabel() },
                              )}
                            </small>
                          </div>
                          <Show when={locked()}>
                            <small>
                              {management()
                                ? t("settingsCore.modelsLockedByKabiro")
                                : effective().lockedReason}
                            </small>
                          </Show>
                          <Show when={effective().ignoredReason}>
                            <small>{effective().ignoredReason}</small>
                          </Show>
                        </div>
                        <div class="settings-row-control model-selection flex items-center gap-2">
                          <ChoiceSelect
                            id={`${role}-project-model`}
                            value={selection(role) ?? ""}
                            disabled={form.saving() || locked()}
                            options={[
                              { value: "", label: t("settingsCore.modelsUseInheritedDefault") },
                              ...(selection(role) && !allowed().includes(selection(role) ?? "")
                                ? [
                                    {
                                      value: selection(role) ?? "",
                                      label: t("settingsCore.modelsNoLongerPermitted", {
                                        model: selection(role) ?? "",
                                      }),
                                    },
                                  ]
                                : []),
                              ...allowed().map((id) => ({ value: id, label: id })),
                            ]}
                            onChange={(value) => select(role, value || null)}
                          />
                          <button
                            type="button"
                            class="quiet-button"
                            disabled={form.saving() || selection(role) == null}
                            onClick={() => select(role, null)}
                            aria-label={t("settingsCore.modelsResetRoleAria", { role: label() })}
                          >
                            {t("common.reset")}
                          </button>
                          <Show when={management()}>
                            <button
                              type="button"
                              class="quiet-button"
                              disabled={form.saving()}
                              aria-expanded={permissionsRole() === role ? "true" : "false"}
                              onClick={() =>
                                setPermissionsRole((cur) => (cur === role ? undefined : role))
                              }
                            >
                              {t("settingsCore.modelsPermissionsButton")}
                            </button>
                          </Show>
                        </div>
                        <Show when={management() && permissionsRole() === role}>
                          <div class="mt-3 grid basis-full gap-3 border-t border-line-subtle pt-3 text-sm text-ink-muted">
                            <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere]">
                              <Checkbox
                                checked={form.draft.project?.[role].allowOverride !== false}
                                disabled={form.saving() || locked()}
                                onCheckedChange={(checked) =>
                                  updateProjectRole(role, (cur) => ({
                                    ...cur,
                                    allowOverride: checked === true ? null : false,
                                  }))
                                }
                              />
                              {t("settingsCore.modelsAllowPersonalOverrides")}
                            </label>
                            <PermittedModelPicker
                              models={allowed()}
                              selected={form.draft.project?.[role].models ?? allowed()}
                              busy={form.saving()}
                              onToggle={(id, checked) =>
                                updateProjectRole(role, (cur) => ({
                                  ...cur,
                                  models: toggleModelId(cur.models ?? allowed(), id, checked),
                                }))
                              }
                            />
                            <button
                              type="button"
                              class="quiet-button justify-self-start"
                              disabled={form.saving()}
                              onClick={() =>
                                updateProjectRole(role, () => ({
                                  modelId: null,
                                  models: null,
                                  allowOverride: null,
                                }))
                              }
                            >
                              {t("settingsCore.modelsResetRoleRules", { role: label() })}
                            </button>
                          </div>
                        </Show>
                      </section>
                    );
                  }}
                </For>
              </div>
            </SettingsCard>
          </form>
        )}
      </Show>
      <ModelSettingsErrorBanner
        error={form.error()}
        disabled={form.saving()}
        onReload={form.reloadFromError}
      />
    </div>
  );
}
