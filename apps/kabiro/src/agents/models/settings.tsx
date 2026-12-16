import { createMemo, createSignal, For, Show, snapshot } from "solid-js";
import {
  type InheritedModelSettingsView,
  type ModelRole,
  type ModelSettingsView,
  modelRoles,
  type PersonalModelSettings,
  type ProjectModelSettings as ProjectSettings,
} from "#domain/models";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  createSettingsDraftStore,
  SETTINGS_BODY_CLASS,
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsErrorBanner,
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
import { createSettingsAction } from "../../shared/settings-action";
import { ModelConnectionSettings } from "./connection-settings";

type ModelScope = "system" | "project" | "personal";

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
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    return q ? props.models.filter((id) => id.toLowerCase().includes(q)) : props.models;
  });

  return (
    <div class="grid gap-2">
      <button
        type="button"
        aria-expanded={open() ? "true" : "false"}
        class="flex w-full cursor-pointer items-center justify-between rounded-sm border border-line-subtle bg-window px-3 py-1.5 text-left text-xs font-medium text-ink"
        onClick={() => setOpen((v) => !v)}
      >
        <span>
          {t("settingsCore.modelsPermittedModels")} (
          {props.models.filter((id) => props.selected.includes(id)).length}/{props.models.length})
        </span>
        <span class="text-[10px] text-ink-faint">{open() ? "▾" : "▸"}</span>
      </button>
      <Show when={open()}>
        <div class="grid gap-2 rounded-sm border border-line-subtle bg-window/70 p-2.5">
          <Input
            type="text"
            class="h-7.5 w-full text-xs"
            placeholder={t("settingsCore.modelsFilterPlaceholder")}
            value={query()}
            onValueChange={setQuery}
          />
          <div class="grid max-h-52 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
            <For each={filtered()}>
              {(id) => (
                <label class="model-checkbox flex items-center gap-2 rounded-xs px-1.5 py-1 font-mono text-xs text-ink">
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

function SystemModelSettings(props: {
  active?: boolean;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const [connectionBusySource, setConnectionBusySource] = createSignal<
    (() => boolean) | undefined
  >();
  const connectionBusy = () => connectionBusySource()?.() ?? false;
  const query = createLiveQuery<ModelSettingsView, "system">({
    scope: () => "system",
    readSource: () => null,
    fetch: (_scope, signal) => getModelSettings({ data: [], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.modelsLoadFailed"),
    staleCacheKey: () => "models:system",
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsSaveFailed") });
  const form = createSettingsDraftStore({
    scope: () => "system" as const,
    source: query.data,
    toDraft: (value) => ({ rules: value ? structuredClone(value.rules) : undefined }),
    isDirty: (draft, baseline) =>
      baseline !== undefined && JSON.stringify(draft.rules) !== JSON.stringify(baseline.rules),
  });
  const error = () => action.error() || query.error();

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const current = query.data();
    if (!current) return;
    const res = await action.run(
      () =>
        saveModelSettings({
          data: [
            {
              version: current.version,
              planningModelId: current.planningModelId,
              buildModelId: current.buildModelId,
              rules: form.snapshot().rules,
            },
          ],
        }),
      { notice: "saved" },
    );
    if (res.ok && !action.disposed()) {
      query.mutate(res.value);
      form.sync(res.value, "system");
    }
  }

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <ModelConnectionSettings
        active={props.active !== false}
        settings={query.data()}
        settingsError={error()}
        disabled={action.busy() || form.dirty()}
        onBusyAccessor={(accessor) => setConnectionBusySource(() => accessor)}
        onChange={async () => {
          await query.reload();
          if (!action.disposed()) await props.onModelsChanged?.();
        }}
      />
      <Show when={query.data()?.connection.configured ? query.data() : undefined}>
        {(current) => (
          <form class="mt-4" onSubmit={(e) => void submit(e)}>
            <SettingsCard
              title={t("settingsCore.modelsOverridePolicyTitle")}
              description={t("settingsCore.modelsOverridePolicyDescription")}
              class="model-policy-section"
              footerHint={
                <span role="status" class="text-xs text-ink-muted">
                  {t(
                    action.notice()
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
                      disabled={action.busy()}
                      onClick={() => form.sync(current(), "system")}
                    >
                      {t("common.cancel")}
                    </button>
                  </Show>
                  <button
                    type="submit"
                    class="primary-button"
                    disabled={
                      action.busy() ||
                      connectionBusy() ||
                      (!form.dirty() && current().source !== "environment") ||
                      !current().models.includes(current().planningModelId) ||
                      !current().models.includes(current().buildModelId)
                    }
                  >
                    {t(action.busy() ? "common.saving" : "settingsCore.modelsSavePermissions")}
                  </button>
                </div>
              }
            >
              <div class="model-policy grid gap-4 text-sm text-ink-muted">
                <For each={modelRoles}>
                  {(role) => {
                    const rule = () => form.draft.rules?.[role] ?? current().rules[role];
                    const busy = () => action.busy() || connectionBusy();
                    const patchRule = (patch: Partial<ModelSettingsView["rules"][ModelRole]>) => {
                      form.update((draft) => {
                        const base = draft.rules ?? current().rules;
                        draft.rules = { ...base, [role]: { ...base[role], ...patch } };
                      });
                      action.reset();
                    };
                    return (
                      <fieldset class="m-0 grid gap-2.5 rounded-sm border border-line-subtle bg-card px-4 py-3">
                        <legend class="px-1 text-xs font-semibold text-ink-muted">
                          {t("settingsCore.modelsRolePermissionsTitle", { role: roleLabel(role) })}
                        </legend>
                        <label class="model-checkbox flex items-center gap-2 text-sm">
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
      <SettingsErrorBanner
        error={error()}
        retryLabel={t("settingsCore.reloadSettings")}
        disabled={action.busy()}
        onRetry={() => {
          action.clearError();
          void query.reload().then(() => {
            const latest = query.data();
            if (latest) form.sync(latest);
          });
        }}
      />
    </div>
  );
}

function ProjectModelSettings(props: { projectID: string; management: boolean; active?: boolean }) {
  const [permissionsRole, setPermissionsRole] = createSignal<ModelRole | undefined>();
  const query = createLiveQuery<InheritedModelSettingsView, string>({
    scope: () => props.projectID,
    readSource: () => null,
    fetch: (projectID, signal) =>
      getProjectModels({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.modelsLoadFailed"),
    staleCacheKey: (projectID) => `models:project:${projectID}`,
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsSaveFailed") });
  const management = () => props.management && query.data()?.canManageProject === true;
  const form = createSettingsDraftStore({
    scope: () => props.projectID,
    source: query.data,
    toDraft: (value) => ({
      project: value ? structuredClone(value.project) : undefined,
      personal: value ? structuredClone(value.personal) : undefined,
    }),
    isDirty: (draft, baseline) =>
      baseline !== undefined &&
      JSON.stringify(management() ? draft.project : draft.personal) !==
        JSON.stringify(management() ? baseline.project : baseline.personal),
    onScopeChange: () => {
      setPermissionsRole(undefined);
      action.reset();
    },
  });
  const error = () => action.error() || query.error();

  const updateProjectRole = (
    role: ModelRole,
    updater: (cur: ProjectSettings[ModelRole]) => ProjectSettings[ModelRole],
  ) => {
    form.update((draft) => {
      if (!draft.project) return;
      draft.project = {
        ...snapshot(draft.project),
        [role]: updater(snapshot(draft.project[role])),
      };
    });
    action.reset();
  };
  const select = (role: ModelRole, id: string | null) => {
    if (management()) {
      updateProjectRole(role, (cur) => ({ ...cur, modelId: id }));
      return;
    }
    form.update((draft) => {
      if (!draft.personal) return;
      if (role === "planning") draft.personal.planningModelId = id;
      else draft.personal.buildModelId = id;
    });
    action.reset();
  };
  const selection = (role: ModelRole) =>
    management()
      ? form.draft.project?.[role].modelId
      : role === "planning"
        ? form.draft.personal?.planningModelId
        : form.draft.personal?.buildModelId;

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const snap = form.snapshot();
    const targetProject = props.projectID;
    const res = await action.run(
      () =>
        management()
          ? saveProjectModels({ data: [targetProject, snap.project as ProjectSettings] })
          : savePersonalModels({ data: [targetProject, snap.personal as PersonalModelSettings] }),
      { notice: "saved", isCurrent: () => targetProject === props.projectID },
    );
    if (res.ok && !action.disposed() && targetProject === props.projectID) {
      query.mutate(res.value);
      form.sync(res.value, targetProject);
    }
  }

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <Show
        when={query.data()}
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
          <form class="grid gap-3" onSubmit={(e) => void submit(e)}>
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
                    action.notice()
                      ? "settingsCore.modelsSettingsSaved"
                      : "settingsCore.modelsAppliesNewWork",
                  )}
                </span>
              }
              footer={
                <button
                  type="submit"
                  class="primary-button"
                  disabled={action.busy() || !form.dirty()}
                >
                  {t(action.busy() ? "common.saving" : "settingsCore.modelsSaveButton")}
                </button>
              }
            >
              <div class="settings-rows">
                <For each={modelRoles}>
                  {(role) => {
                    const effective = () =>
                      management() ? current().projectEffective[role] : current().effective[role];
                    const allowed = () =>
                      management()
                        ? current().system.rules[role].models.filter((id) =>
                            current().system.models.includes(id),
                          )
                        : current().effective[role].models;
                    const locked = () =>
                      management()
                        ? !current().system.rules[role].allowOverride
                        : !current().effective[role].allowOverride;
                    return (
                      <section
                        class="settings-row model-role-row"
                        aria-label={t("settingsCore.modelsRoleConfigAria", {
                          role: roleLabel(role),
                        })}
                      >
                        <div class="settings-row-copy">
                          <label for={`${role}-project-model`}>
                            <strong>{roleLabel(role)}</strong>
                          </label>
                          <span class="text-xs text-ink-muted">{effective().modelId}</span>
                          <Show when={locked()}>
                            <small>
                              {management()
                                ? t("settingsCore.modelsLockedByKabiro")
                                : effective().lockedReason}
                            </small>
                          </Show>
                        </div>
                        <div class="settings-row-control flex items-center gap-2">
                          <ChoiceSelect
                            id={`${role}-project-model`}
                            value={selection(role) ?? ""}
                            disabled={action.busy() || locked()}
                            options={[
                              { value: "", label: t("settingsCore.modelsUseInheritedDefault") },
                              ...allowed().map((id) => ({ value: id, label: id })),
                            ]}
                            onChange={(value) => select(role, value || null)}
                          />
                          <button
                            type="button"
                            class="quiet-button"
                            disabled={action.busy() || selection(role) == null}
                            onClick={() => select(role, null)}
                          >
                            {t("common.reset")}
                          </button>
                          <Show when={management()}>
                            <button
                              type="button"
                              class="quiet-button"
                              disabled={action.busy()}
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
                            <label class="model-checkbox flex items-center gap-2">
                              <Checkbox
                                checked={form.draft.project?.[role].allowOverride !== false}
                                disabled={action.busy() || locked()}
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
                              busy={action.busy()}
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
                              disabled={action.busy()}
                              onClick={() =>
                                updateProjectRole(role, () => ({
                                  modelId: null,
                                  models: null,
                                  allowOverride: null,
                                }))
                              }
                            >
                              {t("settingsCore.modelsResetRoleRules", { role: roleLabel(role) })}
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
      <SettingsErrorBanner
        error={error()}
        retryLabel={t("settingsCore.reloadSettings")}
        disabled={action.busy()}
        onRetry={() => {
          action.clearError();
          void query.reload().then(() => {
            const latest = query.data();
            if (latest) form.sync(latest);
          });
        }}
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
  const defaultScope = createMemo<ModelScope>(() =>
    props.scope && scopes().some((i) => i.id === props.scope)
      ? props.scope
      : (scopes()[0]?.id ?? "personal"),
  );
  const [rawScope, setSelectedScope] = createSignal<ModelScope>(() => defaultScope());
  const selectedScope = createMemo<ModelScope>(() =>
    scopes().some((i) => i.id === rawScope()) ? rawScope() : defaultScope(),
  );
  const authority = () =>
    selectedScope() === "system"
      ? { label: t("settingsCore.authorityKabiroAdmin"), tone: "system" as const }
      : selectedScope() === "project"
        ? { label: t("settingsCore.modelsAuthorityProjectLabel"), tone: "project" as const }
        : { label: t("settingsCore.modelsAuthorityPersonalLabel"), tone: "personal" as const };

  return (
    <section class="settings-configuration" aria-label={t("settingsCore.modelsAgentSettingsAria")}>
      <div class="mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-1">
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
            <SettingsAuthorityBadge label={authority().label} tone={authority().tone} />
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
