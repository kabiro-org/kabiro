import { createEffect, createSignal, For, Show, untrack } from "solid-js";
import {
  type InheritedModelSettingsView,
  type ModelRole,
  modelRoles,
  type PersonalModelSettings,
  type ProjectModelSettings as ProjectSettings,
} from "#domain/conversation/model-inheritance";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Checkbox } from "../ui/checkbox";
import { ChoiceSelect } from "../ui/select";
import {
  getProjectModels,
  savePersonalModels,
  saveProjectModels,
} from "../server-functions/models";
import { serverCall } from "../server-functions/result";
import { SettingsCard, SettingsCardSkeleton } from "../ui/settings-controls";
import { SettingsDialog } from "../ui/settings-dialog";

export function ProjectModelSettings(props: {
  projectID: string;
  management: boolean;
  active?: boolean;
}) {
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
  function select(role: ModelRole, id: string | null) {
    if (management())
      setProject((previous) =>
        previous ? { ...previous, [role]: { ...previous[role], modelId: id } } : previous,
      );
    else
      setPersonal((previous) =>
        previous
          ? { ...previous, [role === "planning" ? "planningModelId" : "buildModelId"]: id }
          : previous,
      );
    setSaved(false);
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
                                onClick={() => setPermissionsRole(role)}
                              >
                                {t("settingsCore.modelsPermissionsButton")}
                              </button>
                            </Show>
                          </div>
                        </section>
                      );
                    }}
                  </For>
                </div>
              </SettingsCard>
            </form>

            <SettingsDialog
              open={props.active !== false && Boolean(permissionsRole()) && management()}
              title={(() => {
                const role = permissionsRole();
                return role
                  ? t("settingsCore.modelsRolePermissionsTitle", { role: roleLabel(role) })
                  : t("settingsCore.modelsPermissionsButton");
              })()}
              subtitle={t("settingsCore.modelsProjectPermissionsSubtitle")}
              onClose={() => setPermissionsRole(undefined)}
              footer={
                <button
                  type="button"
                  class="primary-button"
                  onClick={() => setPermissionsRole(undefined)}
                >
                  {t("settingsCore.applyToDraft")}
                </button>
              }
            >
              <Show when={permissionsRole()}>
                {(role) => {
                  const allowed = () => allowedFor(current(), role());
                  const locked = () => lockedFor(current(), role());
                  return (
                    <div class="model-policy grid gap-3 text-sm text-ink-muted">
                      <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere] pointer-coarse:min-h-[var(--touch-target)]">
                        <Checkbox
                          checked={project()?.[role()].allowOverride !== false}
                          disabled={busy() || locked()}
                          onCheckedChange={(checked) => {
                            const allowOverride = checked === true ? null : false;
                            setProject((previous) =>
                              previous
                                ? { ...previous, [role()]: { ...previous[role()], allowOverride } }
                                : previous,
                            );
                            setSaved(false);
                          }}
                        />
                        {t("settingsCore.modelsAllowPersonalOverrides")}
                      </label>
                      <fieldset class="m-0 grid gap-2 rounded-sm border border-line-subtle bg-card px-4 py-3">
                        <legend class="px-1 text-xs font-semibold text-ink-muted">
                          {t("settingsCore.modelsPermittedModels")}
                        </legend>
                        <For each={allowed()}>
                          {(id) => (
                            <label class="model-checkbox flex items-center gap-2 font-sans text-sm tracking-normal normal-case [overflow-wrap:anywhere] pointer-coarse:min-h-[var(--touch-target)]">
                              <Checkbox
                                disabled={busy()}
                                checked={project()?.[role()].models?.includes(id) ?? true}
                                onCheckedChange={(next) => {
                                  const checked = next === true;
                                  setProject((previous) => {
                                    if (!previous) return previous;
                                    const ids = previous[role()].models ?? allowed();
                                    return {
                                      ...previous,
                                      [role()]: {
                                        ...previous[role()],
                                        models: checked
                                          ? [...new Set([...ids, id])]
                                          : ids.filter((model) => model !== id),
                                      },
                                    };
                                  });
                                  setSaved(false);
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
                        onClick={() => {
                          setProject((previous) =>
                            previous
                              ? {
                                  ...previous,
                                  [role()]: { modelId: null, models: null, allowOverride: null },
                                }
                              : previous,
                          );
                          setSaved(false);
                        }}
                      >
                        {t("settingsCore.modelsResetRoleRules", { role: roleLabel(role()) })}
                      </button>
                    </div>
                  );
                }}
              </Show>
            </SettingsDialog>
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
