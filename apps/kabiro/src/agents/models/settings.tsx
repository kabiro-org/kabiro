import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import {
  type InheritedModelSettingsView,
  type ModelRole,
  type ModelSettingsView,
  modelRoles,
  type PersonalModelSettings,
  type ProjectModelSettings as ProjectSettings,
} from "#domain/models";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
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
    <fieldset class="m-0 grid gap-2 rounded-sm border border-line-subtle bg-card px-4 py-3">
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
      <For each={props.models}>
        {(id) => (
          <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere] pointer-coarse:min-h-[var(--touch-target)]">
            <Checkbox
              checked={props.rule.models.includes(id)}
              disabled={props.busy}
              onCheckedChange={(checked) =>
                props.onChange({
                  ...props.rule,
                  models:
                    checked === true
                      ? [...props.rule.models, id]
                      : props.rule.models.filter((model) => model !== id),
                })
              }
            />
            {id}
          </label>
        )}
      </For>
    </fieldset>
  );
}

function SystemModelSettings(props: {
  active?: boolean;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const [settings, setSettings] = createSignal<ModelSettingsView>();
  const [planning, setPlanning] = createSignal("");
  const [build, setBuild] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [connectionBusy, setConnectionBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [saved, setSaved] = createSignal(false);
  const [rules, setRules] = createSignal<ModelSettingsView["rules"]>();
  let disposed = false;
  const dirty = () =>
    planning() !== settings()?.planningModelId ||
    build() !== settings()?.buildModelId ||
    JSON.stringify(rules()) !== JSON.stringify(settings()?.rules);

  function publish(value: ModelSettingsView) {
    setSettings(value);
    setPlanning(value.planningModelId);
    setBuild(value.buildModelId);
    setRules(value.rules);
  }
  async function load() {
    setBusy(true);
    setError("");
    try {
      const value = await serverCall(getModelSettings({ data: [] }));
      if (!disposed) publish(value);
    } catch (cause) {
      if (!disposed)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.modelsLoadFailed"),
        );
    } finally {
      if (!disposed) setBusy(false);
    }
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = settings();
    if (!current || busy()) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const value = await serverCall(
        saveModelSettings({
          data: [
            {
              version: current.version,
              planningModelId: planning(),
              buildModelId: build(),
              rules: rules(),
            },
          ],
        }),
      );
      if (!disposed) {
        publish(value);
        setSaved(true);
      }
    } catch (cause) {
      if (!disposed)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.modelsSaveFailed"),
        );
    } finally {
      if (!disposed) setBusy(false);
    }
  }
  createEffect(
    () => props.active,
    (active) => {
      // Form edits and read results must not retrigger this reopen observation.
      if (active && untrack(() => settings() && !busy() && !dirty())) void load();
    },
  );
  createEffect(
    () => true,
    () => {
      void load();
      return () => {
        disposed = true;
      };
    },
  );

  return (
    <div class="model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 max-[760px]:px-4 max-[760px]:pt-3 max-[760px]:pb-5">
      <Show
        when={settings()}
        fallback={
          <Show
            when={busy()}
            fallback={
              <p class="model-settings-error" role="status">
                {t("settingsCore.modelsLoadUnavailable")}
              </p>
            }
          >
            <SettingsCardSkeleton rows={3} hasFooter label={t("settingsCore.modelsLoading")} />
          </Show>
        }
      >
        {(current) => (
          <>
            <ModelConnectionSettings
              active={props.active !== false}
              settings={current()}
              disabled={busy() || dirty()}
              onBusy={setConnectionBusy}
              onChange={async () => {
                await load();
                if (!disposed) await props.onModelsChanged?.();
              }}
            />
            <Show when={current().connection.configured}>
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
                          disabled={busy()}
                          onClick={() => publish(current())}
                        >
                          {t("common.cancel")}
                        </button>
                      </Show>
                      <button
                        type="submit"
                        class="primary-button"
                        disabled={
                          busy() ||
                          connectionBusy() ||
                          (!dirty() && current().source !== "environment") ||
                          !current().models.includes(planning()) ||
                          !current().models.includes(build())
                        }
                      >
                        {busy() ? t("common.saving") : t("settingsCore.modelsSavePermissions")}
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
                          rule={rules()?.[role] ?? current().rules[role]}
                          busy={busy() || connectionBusy()}
                          onChange={(value) => {
                            setRules((previous) => ({
                              ...(previous ?? current().rules),
                              [role]: { ...(previous ?? current().rules)[role], ...value },
                            }));
                            setSaved(false);
                          }}
                        />
                      )}
                    </For>
                  </div>
                </SettingsCard>
              </form>
            </Show>
          </>
        )}
      </Show>
      <Show when={error()}>
        <div class="model-settings-error mt-4 text-sm text-danger">
          <p role="alert">{error()}</p>
          <button type="button" class="quiet-button" disabled={busy()} onClick={() => void load()}>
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

  createEffect(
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

function ProjectModelSettings(props: { projectID: string; management: boolean; active?: boolean }) {
  const [view, setView] = createSignal<InheritedModelSettingsView>();
  const [project, setProject] = createSignal<ProjectSettings>();
  const [personal, setPersonal] = createSignal<PersonalModelSettings>();
  const [permissionsRole, setPermissionsRole] = createSignal<ModelRole | undefined>();
  const management = () => props.management && view()?.canManageProject === true;
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [saved, setSaved] = createSignal(false);
  let disposed = false;
  const dirty = (manage = management()) =>
    JSON.stringify(manage ? project() : personal()) !==
    JSON.stringify(manage ? view()?.project : view()?.personal);
  function publish(value: InheritedModelSettingsView) {
    setView(value);
    setProject(value.project);
    setPersonal(value.personal);
  }
  async function load(projectID = props.projectID) {
    setBusy(true);
    setError("");
    try {
      const value = await serverCall(getProjectModels({ data: [projectID] }));
      if (!disposed && projectID === props.projectID) publish(value);
    } catch (cause) {
      if (!disposed)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.modelsLoadFailed"),
        );
    } finally {
      if (!disposed) setBusy(false);
    }
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy() || !view()) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const projectInput = project();
      const personalInput = personal();
      if (!projectInput || !personalInput) return;
      const value = await serverCall(
        management()
          ? saveProjectModels({ data: [props.projectID, projectInput] })
          : savePersonalModels({ data: [props.projectID, personalInput] }),
      );
      if (!disposed) {
        publish(value);
        setSaved(true);
      }
    } catch (cause) {
      if (!disposed)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.modelsSaveFailed"),
        );
    } finally {
      if (!disposed) setBusy(false);
    }
  }
  function updateProjectRole(
    role: ModelRole,
    updater: (current: ProjectSettings[ModelRole]) => ProjectSettings[ModelRole],
  ) {
    setProject((previous) =>
      previous ? { ...previous, [role]: updater(previous[role]) } : previous,
    );
    setSaved(false);
  }
  function select(role: ModelRole, id: string | null) {
    if (management()) updateProjectRole(role, (current) => ({ ...current, modelId: id }));
    else {
      setPersonal((previous) =>
        previous
          ? { ...previous, [role === "planning" ? "planningModelId" : "buildModelId"]: id }
          : previous,
      );
      setSaved(false);
    }
  }
  function selection(role: ModelRole) {
    return management()
      ? project()?.[role].modelId
      : role === "planning"
        ? personal()?.planningModelId
        : personal()?.buildModelId;
  }
  createEffect(
    () => ({ active: props.active, management: props.management, projectID: props.projectID }),
    ({ active, management, projectID }) => {
      // Reopening may refresh a clean form, not subscribe the read to its own result.
      const clean = untrack(
        () => view() && !busy() && !dirty(management && view()?.canManageProject === true),
      );
      if (active && clean) void load(projectID);
    },
  );
  createEffect(
    () => props.projectID,
    (projectID) => {
      disposed = false;
      setView(undefined);
      setPermissionsRole(undefined);
      void load(projectID);
      return () => {
        disposed = true;
      };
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
            when={busy()}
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
                  <button type="submit" class="primary-button" disabled={busy() || !dirty()}>
                    {busy() ? t("common.saving") : t("settingsCore.modelsSaveButton")}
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
                              disabled={busy() || locked()}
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
                              disabled={busy() || selection(role) == null}
                              onClick={() => select(role, null)}
                              aria-label={t("settingsCore.modelsResetRoleAria", { role: label() })}
                            >
                              {t("common.reset")}
                            </button>
                            <Show when={management()}>
                              <button
                                type="button"
                                class="quiet-button"
                                disabled={busy()}
                                aria-expanded={permissionsRole() === role ? "true" : "false"}
                                onClick={() =>
                                  setPermissionsRole((prev) => (prev === role ? undefined : role))
                                }
                              >
                                {t("settingsCore.modelsPermissionsButton")}
                              </button>
                            </Show>
                          </div>
                          <Show when={management() && permissionsRole() === role}>
                            <div class="basis-full mt-3 pt-3 border-t border-line-subtle grid gap-3 text-sm text-ink-muted">
                              <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere]">
                                <Checkbox
                                  checked={project()?.[role].allowOverride !== false}
                                  disabled={busy() || locked()}
                                  onCheckedChange={(checked) =>
                                    updateProjectRole(role, (current) => ({
                                      ...current,
                                      allowOverride: checked === true ? null : false,
                                    }))
                                  }
                                />
                                {t("settingsCore.modelsAllowPersonalOverrides")}
                              </label>
                              <fieldset class="m-0 grid gap-2 rounded-sm border border-line-subtle bg-card px-4 py-3">
                                <legend class="px-1 text-xs font-semibold text-ink-muted">
                                  {t("settingsCore.modelsPermittedModels")}
                                </legend>
                                <For each={allowed()}>
                                  {(id) => (
                                    <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere]">
                                      <Checkbox
                                        disabled={busy()}
                                        checked={project()?.[role].models?.includes(id) ?? true}
                                        onCheckedChange={(next) => {
                                          const checked = next === true;
                                          updateProjectRole(role, (current) => {
                                            const ids = current.models ?? allowed();
                                            return {
                                              ...current,
                                              models: checked
                                                ? [...new Set([...ids, id])]
                                                : ids.filter((model) => model !== id),
                                            };
                                          });
                                        }}
                                      />
                                      {id}
                                    </label>
                                  )}
                                </For>
                              </fieldset>
                              <button
                                type="button"
                                class="quiet-button justify-self-start"
                                disabled={busy()}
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
          <button type="button" class="quiet-button" disabled={busy()} onClick={() => void load()}>
            {t("settingsCore.reloadSettings")}
          </button>
        </div>
      </Show>
    </div>
  );
}
