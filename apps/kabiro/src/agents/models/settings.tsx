import {
  createEffect,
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
} from "../../platform/server-functions/models";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { ModelConnectionSettings } from "./connection-settings";

type ModelScope = "system" | "project" | "personal";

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

function SystemRoleRules(props: {
  role: ModelRole;
  models: string[];
  rule: ModelSettingsView["rules"][ModelRole];
  busy: boolean;
  onChange: (value: ModelSettingsView["rules"][ModelRole]) => void;
}) {
  const label = () =>
    props.role === "planning"
      ? t("settingsCore.modelsRolePlanningShort")
      : t("settingsCore.modelsRoleBuild");
  return (
    <fieldset class="m-0 grid gap-2.5 rounded-sm border border-line-subtle bg-card px-4 py-3">
      <legend class="px-1 text-xs font-semibold text-ink-muted">
        {t("settingsCore.modelsRolePermissionsTitle", { role: label() })}
      </legend>
      <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere] pointer-coarse:min-h-[var(--touch-target)]">
        <Checkbox
          checked={props.rule.allowOverride}
          disabled={props.busy}
          onCheckedChange={(checked) =>
            props.onChange({ ...props.rule, allowOverride: checked === true })
          }
        />
        {t("settingsCore.modelsAllowProjectPersonalOverrides")}
      </label>
      <PermittedModelPicker
        models={props.models}
        selected={props.rule.models}
        busy={props.busy}
        onToggle={(id, checked) =>
          props.onChange({
            ...props.rule,
            models: checked
              ? [...new Set([...props.rule.models, id])]
              : props.rule.models.filter((model) => model !== id),
          })
        }
      />
    </fieldset>
  );
}

type SaveActionStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "saved" }
  | { readonly kind: "error"; readonly message: string };

type SystemModelFormState = {
  baseline: ModelSettingsView | undefined;
  planning: string;
  build: string;
  rules: ModelSettingsView["rules"] | undefined;
};

function SystemModelSettings(props: {
  active?: boolean;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const query = createLiveQuery<ModelSettingsView, "system">({
    scope: () => "system",
    readSource: () => null,
    fetch: (_scope, signal) =>
      serverCall(getModelSettings({ data: [], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.modelsLoadFailed"),
    staleCacheKey: () => "models:system",
  });
  const settings = query.data;
  const initial = untrack(settings);
  const [form, setForm] = createStore<SystemModelFormState>({
    baseline: initial,
    planning: initial?.planningModelId ?? "",
    build: initial?.buildModelId ?? "",
    rules: initial ? structuredClone(initial.rules) : undefined,
  });
  const [saveStatus, setSaveStatus] = createSignal<SaveActionStatus>({ kind: "idle" });
  const [connectionBusy, setConnectionBusy] = createSignal(false);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const saving = () => saveStatus().kind === "saving";
  const saved = () => saveStatus().kind === "saved";
  const saveError = () => {
    const status = saveStatus();
    return status.kind === "error" ? status.message : "";
  };
  const error = () => saveError() || query.error();
  const dirty = () => {
    const currentBaseline = form.baseline;
    if (!currentBaseline) return false;
    return (
      form.planning !== currentBaseline.planningModelId ||
      form.build !== currentBaseline.buildModelId ||
      JSON.stringify(form.rules) !== JSON.stringify(currentBaseline.rules)
    );
  };

  function publish(value: ModelSettingsView) {
    setForm((draft) => {
      draft.baseline = value;
      draft.planning = value.planningModelId;
      draft.build = value.buildModelId;
      draft.rules = structuredClone(value.rules);
    });
  }

  createEffect(settings, (value) => {
    if (!value) return;
    if (!untrack(() => form.baseline) || !untrack(dirty)) publish(value);
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = settings();
    if (!current || saving()) return;
    setSaveStatus({ kind: "saving" });
    try {
      const value = await serverCall(
        saveModelSettings({
          data: [
            {
              version: current.version,
              planningModelId: form.planning,
              buildModelId: form.build,
              rules: form.rules ? snapshot(form.rules) : undefined,
            },
          ],
        }),
      );
      if (!disposed) {
        query.mutate(value);
        publish(value);
        setSaveStatus({ kind: "saved" });
      }
    } catch (cause) {
      if (!disposed) {
        setSaveStatus({
          kind: "error",
          message:
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("settingsCore.modelsSaveFailed"),
        });
      }
    }
  }

  let wasActive = untrack(() => props.active !== false);
  createEffect(
    () => props.active !== false,
    (active) => {
      const reopened = active && !wasActive;
      wasActive = active;
      // Form edits and read results must not retrigger this reopen observation.
      if (reopened && untrack(() => settings() && !saving() && !dirty())) void query.reload();
    },
  );

  const configuredSettings = createMemo(() => {
    const current = settings();
    return current?.connection.configured ? current : undefined;
  });

  return (
    <div class="model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 max-[760px]:px-4 max-[760px]:pt-3 max-[760px]:pb-5">
      <ModelConnectionSettings
        active={props.active !== false}
        settings={settings()}
        settingsError={error()}
        disabled={saving() || dirty()}
        onBusy={setConnectionBusy}
        onChange={async () => {
          await query.reload();
          if (!disposed) await props.onModelsChanged?.();
        }}
      />
      <Show when={configuredSettings()}>
        {(current) => (
          <form class="mt-4" onSubmit={(event) => void save(event)}>
            <SettingsCard
              title={t("settingsCore.modelsOverridePolicyTitle")}
              description={t("settingsCore.modelsOverridePolicyDescription")}
              class="model-policy-section"
              footerHint={
                <span role="status" class="text-xs text-ink-muted">
                  {saved()
                    ? t("settingsCore.modelsDefaultsSaved")
                    : current().source === "environment"
                      ? t("settingsCore.modelsUsingEnvDefaults")
                      : t("settingsCore.modelsAdminDefaults")}
                </span>
              }
              footer={
                <div class="control-actions">
                  <Show when={dirty()}>
                    <button
                      type="button"
                      class="quiet-button"
                      disabled={saving()}
                      onClick={() => publish(current())}
                    >
                      {t("common.cancel")}
                    </button>
                  </Show>
                  <button
                    type="submit"
                    class="primary-button"
                    disabled={
                      saving() ||
                      connectionBusy() ||
                      (!dirty() && current().source !== "environment") ||
                      !current().models.includes(form.planning) ||
                      !current().models.includes(form.build)
                    }
                  >
                    {saving() ? t("common.saving") : t("settingsCore.modelsSavePermissions")}
                  </button>
                </div>
              }
            >
              <div class="model-policy grid gap-4 text-sm text-ink-muted">
                <For each={modelRoles}>
                  {(role) => (
                    <SystemRoleRules
                      role={role}
                      models={current().models}
                      rule={form.rules?.[role] ?? current().rules[role]}
                      busy={saving() || connectionBusy()}
                      onChange={(value) => {
                        setForm((draft) => {
                          const base = draft.rules ?? current().rules;
                          draft.rules = {
                            ...base,
                            [role]: { ...base[role], ...value },
                          };
                        });
                        if (saveStatus().kind === "saved") setSaveStatus({ kind: "idle" });
                      }}
                    />
                  )}
                </For>
              </div>
            </SettingsCard>
          </form>
        )}
      </Show>
      <Show when={error()}>
        <div class="model-settings-error mt-4 text-sm text-danger">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={saving()}
            onClick={() => {
              if (saveStatus().kind === "error") setSaveStatus({ kind: "idle" });
              void query.reload().then(() => {
                const fresh = query.data();
                if (!disposed && fresh && !query.error()) publish(fresh);
              });
            }}
          >
            {t("settingsCore.reloadSettings")}
          </button>
        </div>
      </Show>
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
  const scopes = createMemo((): SettingsScopeOption<ModelScope>[] => {
    const items: SettingsScopeOption<ModelScope>[] = [];
    if (props.systemManager)
      items.push({
        id: "system",
        label: t("settingsCore.modelsScopeKabiroDefaults"),
        hint: t("settingsCore.modelsScopeKabiroDefaultsHint"),
      });
    if (props.project && props.projectManager)
      items.push({
        id: "project",
        label: t("settingsCore.navGroupProject", { name: props.project.name }),
        hint: t("settingsCore.modelsScopeProjectHint"),
      });
    if (props.project && props.developer !== false)
      items.push({
        id: "personal",
        label: t("settingsCore.modelsScopePersonal"),
        hint: t("settingsCore.modelsScopePersonalHint", { name: props.project.name }),
      });
    return items;
  });

  const defaultScope = (): ModelScope => {
    if (props.scope && scopes().some((item) => item.id === props.scope)) return props.scope;
    return scopes()[0]?.id ?? "personal";
  };

  const [selectedScope, setSelectedScope] = createSignal<ModelScope>(untrack(defaultScope));

  createChangeEffect(
    () => ({ available: scopes(), requested: props.scope }),
    ({ available, requested }) => {
      if (requested && available.some((item) => item.id === requested)) {
        setSelectedScope(requested);
        return;
      }
      if (!available.some((item) => item.id === untrack(selectedScope))) {
        setSelectedScope(available[0]?.id ?? "personal");
      }
    },
  );

  const activeScope = () => selectedScope();

  const authority = () =>
    activeScope() === "system"
      ? {
          label: t("settingsCore.authorityKabiroAdmin"),
          tone: "system" as const,
          detail: t("settingsCore.modelsAuthorityKabiroDetail"),
        }
      : activeScope() === "project"
        ? {
            label: t("settingsCore.modelsAuthorityProjectLabel"),
            tone: "project" as const,
            detail: t("settingsCore.modelsAuthorityProjectDetail", {
              name: props.project?.name ?? t("settingsCore.thisProjectFallback"),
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
              value={activeScope()}
              onChange={(next) => setSelectedScope(next)}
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
        when={activeScope() === "system" && props.systemManager}
        fallback={
          <Show when={props.project}>
            {(project) => (
              <ProjectModelSettings
                active={props.active ?? true}
                projectID={project().id}
                management={activeScope() === "project"}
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

type ProjectModelFormState = {
  baseline: InheritedModelSettingsView | undefined;
  baselineProjectID: string | undefined;
  project: ProjectSettings | undefined;
  personal: PersonalModelSettings | undefined;
  permissionsRole: ModelRole | undefined;
};

function ProjectModelSettings(props: { projectID: string; management: boolean; active?: boolean }) {
  const query = createLiveQuery<InheritedModelSettingsView, string>({
    scope: () => props.projectID,
    readSource: () => null,
    fetch: (projectID, signal) =>
      serverCall(getProjectModels({ data: [projectID], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.modelsLoadFailed"),
    staleCacheKey: (projectID) => `models:project:${projectID}`,
  });
  const view = query.data;
  const initialView = untrack(view);
  const [form, setForm] = createStore<ProjectModelFormState>({
    baseline: initialView,
    baselineProjectID: initialView ? untrack(() => props.projectID) : undefined,
    project: initialView ? structuredClone(initialView.project) : undefined,
    personal: initialView ? structuredClone(initialView.personal) : undefined,
    permissionsRole: undefined,
  });
  const management = () => props.management && view()?.canManageProject === true;
  const [saveStatus, setSaveStatus] = createSignal<SaveActionStatus>({ kind: "idle" });
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const saving = () => saveStatus().kind === "saving";
  const saved = () => saveStatus().kind === "saved";
  const saveError = () => {
    const status = saveStatus();
    return status.kind === "error" ? status.message : "";
  };
  const error = () => saveError() || query.error();
  const dirty = (manage = management()) => {
    const currentBaseline = form.baseline;
    if (!currentBaseline) return false;
    return (
      JSON.stringify(manage ? form.project : form.personal) !==
      JSON.stringify(manage ? currentBaseline.project : currentBaseline.personal)
    );
  };
  function publish(value: InheritedModelSettingsView, projectID = props.projectID) {
    setForm((draft) => {
      draft.baseline = value;
      draft.baselineProjectID = projectID;
      draft.project = structuredClone(value.project);
      draft.personal = structuredClone(value.personal);
    });
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving() || !view()) return;
    const projectInput = form.project ? snapshot(form.project) : undefined;
    const personalInput = form.personal ? snapshot(form.personal) : undefined;
    if (!projectInput || !personalInput) return;
    const targetProjectID = props.projectID;
    setSaveStatus({ kind: "saving" });
    try {
      const value = await serverCall(
        management()
          ? saveProjectModels({ data: [targetProjectID, projectInput] })
          : savePersonalModels({ data: [targetProjectID, personalInput] }),
      );
      if (!disposed && targetProjectID === props.projectID) {
        query.mutate(value);
        publish(value, targetProjectID);
        setSaveStatus({ kind: "saved" });
      }
    } catch (cause) {
      if (!disposed && targetProjectID === props.projectID) {
        setSaveStatus({
          kind: "error",
          message:
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("settingsCore.modelsSaveFailed"),
        });
      }
    }
  }
  function updateProjectRole(
    role: ModelRole,
    updater: (current: ProjectSettings[ModelRole]) => ProjectSettings[ModelRole],
  ) {
    setForm((draft) => {
      if (!draft.project) return;
      draft.project = {
        ...snapshot(draft.project),
        [role]: updater(snapshot(draft.project[role])),
      };
    });
    if (saveStatus().kind === "saved") setSaveStatus({ kind: "idle" });
  }
  function select(role: ModelRole, id: string | null) {
    if (management()) updateProjectRole(role, (current) => ({ ...current, modelId: id }));
    else {
      setForm((draft) => {
        if (!draft.personal) return;
        if (role === "planning") draft.personal.planningModelId = id;
        else draft.personal.buildModelId = id;
      });
      if (saveStatus().kind === "saved") setSaveStatus({ kind: "idle" });
    }
  }
  function selection(role: ModelRole) {
    return management()
      ? form.project?.[role].modelId
      : role === "planning"
        ? form.personal?.planningModelId
        : form.personal?.buildModelId;
  }
  createChangeEffect(
    () => props.projectID,
    () => {
      setForm((draft) => {
        draft.permissionsRole = undefined;
      });
      setSaveStatus({ kind: "idle" });
    },
  );
  createChangeEffect(
    () => [props.projectID, view()] as const,
    ([projectID, value]) => {
      if (!value) return;
      const sameProject = untrack(() => form.baselineProjectID) === projectID;
      if (sameProject && untrack(() => dirty())) return;
      publish(value, projectID);
    },
  );
  let wasActive = untrack(() => props.active !== false);
  let lastManagement = untrack(() => props.management);
  createChangeEffect(
    () => ({ active: props.active !== false, management: props.management }),
    ({ active, management: nextManagement }) => {
      const reopened = active && !wasActive;
      const switchedRole = active && nextManagement !== lastManagement;
      wasActive = active;
      lastManagement = nextManagement;
      // Reopening may refresh a clean form, not subscribe the read to its own result.
      const clean = untrack(
        () => view() && !saving() && !dirty(nextManagement && view()?.canManageProject === true),
      );
      if ((reopened || switchedRole) && clean) void query.reload();
    },
  );
  const roleLabel = (role: ModelRole) =>
    role === "planning"
      ? t("settingsCore.modelsRoleInvestigatePlan")
      : t("settingsCore.modelsRoleBuild");
  const allowedFor = (current: InheritedModelSettingsView, role: ModelRole) =>
    management()
      ? current.system.rules[role].models.filter((id) => current.system.models.includes(id))
      : current.effective[role].models;
  const lockedFor = (current: InheritedModelSettingsView, role: ModelRole) =>
    management()
      ? !current.system.rules[role].allowOverride
      : !current.effective[role].allowOverride;

  return (
    <div class="model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 max-[760px]:px-4 max-[760px]:pt-3 max-[760px]:pb-5">
      <Show
        when={view()}
        fallback={
          <Show
            when={query.loading() || !error()}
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
          <>
            <form class="grid gap-3" onSubmit={(event) => void save(event)}>
              <SettingsCard
                title={
                  management()
                    ? t("settingsCore.modelsProjectDefaultsTitle")
                    : t("settingsCore.modelsPersonalOverridesTitle")
                }
                description={
                  management()
                    ? t("settingsCore.modelsProjectDefaultsDescription")
                    : t("settingsCore.modelsPersonalOverridesDescription")
                }
                footerHint={
                  <span role="status">
                    {saved()
                      ? t("settingsCore.modelsSettingsSaved")
                      : t("settingsCore.modelsAppliesNewWork")}
                  </span>
                }
                footer={
                  <button type="submit" class="primary-button" disabled={saving() || !dirty()}>
                    {saving() ? t("common.saving") : t("settingsCore.modelsSaveButton")}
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
                        effective().source === "personal"
                          ? t("settingsCore.modelsSourcePersonal")
                          : effective().source === "project"
                            ? t("settingsCore.modelsSourceProject")
                            : t("settingsCore.modelsSourceKabiro");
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
                                {effective().available
                                  ? t("settingsCore.modelsSourceLine", { source: sourceLabel() })
                                  : t("settingsCore.modelsSourceUnavailableLine", {
                                      source: sourceLabel(),
                                    })}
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
                              disabled={saving() || locked()}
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
                              disabled={saving() || selection(role) == null}
                              onClick={() => select(role, null)}
                              aria-label={t("settingsCore.modelsResetRoleAria", { role: label() })}
                            >
                              {t("common.reset")}
                            </button>
                            <Show when={management()}>
                              <button
                                type="button"
                                class="quiet-button"
                                disabled={saving()}
                                aria-expanded={form.permissionsRole === role ? "true" : "false"}
                                onClick={() =>
                                  setForm((draft) => {
                                    draft.permissionsRole =
                                      draft.permissionsRole === role ? undefined : role;
                                  })
                                }
                              >
                                {t("settingsCore.modelsPermissionsButton")}
                              </button>
                            </Show>
                          </div>
                          <Show when={management() && form.permissionsRole === role}>
                            <div class="basis-full mt-3 pt-3 border-t border-line-subtle grid gap-3 text-sm text-ink-muted">
                              <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere]">
                                <Checkbox
                                  checked={form.project?.[role].allowOverride !== false}
                                  disabled={saving() || locked()}
                                  onCheckedChange={(checked) =>
                                    updateProjectRole(role, (current) => ({
                                      ...current,
                                      allowOverride: checked === true ? null : false,
                                    }))
                                  }
                                />
                                {t("settingsCore.modelsAllowPersonalOverrides")}
                              </label>
                              <PermittedModelPicker
                                models={allowed()}
                                selected={form.project?.[role].models ?? allowed()}
                                busy={saving()}
                                onToggle={(id, checked) =>
                                  updateProjectRole(role, (current) => {
                                    const ids = current.models ?? allowed();
                                    return {
                                      ...current,
                                      models: checked
                                        ? [...new Set([...ids, id])]
                                        : ids.filter((model) => model !== id),
                                    };
                                  })
                                }
                              />
                              <button
                                type="button"
                                class="quiet-button justify-self-start"
                                disabled={saving()}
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
          </>
        )}
      </Show>
      <Show when={error()}>
        <div class="model-settings-error mt-4 text-sm text-danger">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={saving()}
            onClick={() => {
              const projectID = props.projectID;
              if (saveStatus().kind === "error") setSaveStatus({ kind: "idle" });
              void query.reload().then(() => {
                const fresh = query.data();
                if (!disposed && fresh && !query.error() && props.projectID === projectID) {
                  publish(fresh, projectID);
                }
              });
            }}
          >
            {t("settingsCore.reloadSettings")}
          </button>
        </div>
      </Show>
    </div>
  );
}
