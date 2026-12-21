import { For, Show } from "solid-js";
import {
  type InheritedModelSettingsView,
  type ModelRole,
  modelRoles,
  type PersonalModelSettings,
  type ProjectModelSettings as ProjectSettings,
} from "#domain/models";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { ChoiceSelect } from "../../app/ui/select";
import {
  createSettingsDraftStore,
  SETTINGS_BODY_CLASS,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsErrorBanner,
} from "../../app/ui/settings-controls";
import { rpc } from "../../platform/rpc/client";
import { createSettingsAction } from "../../shared/settings-action";
import { roleLabel } from "./connection-state";

export function ProjectModelSettings(props: { projectID: string; management: boolean }) {
  const query = createAsyncRead<InheritedModelSettingsView, string>({
    scope: () => props.projectID,
    fetch: (id, signal) => rpc.getProjectModels(id, signal),
    fallbackError: t("settingsCore.modelsLoadFailed"),
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsSaveFailed") });
  const scopeKey = () => (props.management ? "project" : "personal");
  const canEdit = () => !props.management || query.data()?.canManageProject === true;
  const form = createSettingsDraftStore({
    scope: () => props.projectID,
    source: query.data,
    toDraft: (v) => ({
      project: v ? structuredClone(v.project) : undefined,
      personal: v ? structuredClone(v.personal) : undefined,
    }),
    isDirty: (d, b) =>
      b !== undefined && JSON.stringify(d[scopeKey()]) !== JSON.stringify(b[scopeKey()]),
    onScopeChange: () => action.reset(),
  });
  const fieldOf = (r: ModelRole) => (r === "planning" ? "planningModelId" : "buildModelId");
  const sel = (r: ModelRole) => form.draft[scopeKey()]?.[fieldOf(r)];
  const select = (r: ModelRole, id: string | null) => {
    form.update((d) => {
      const target = d[scopeKey()];
      if (target) target[fieldOf(r)] = id;
    });
    action.reset();
  };

  const onSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    if (!canEdit()) return;
    const [snap, id] = [form.snapshot(), props.projectID];
    void action
      .run(
        () =>
          props.management
            ? rpc.saveProjectModels({ id, input: snap.project as ProjectSettings })
            : rpc.savePersonalModels({ id, input: snap.personal as PersonalModelSettings }),
        { notice: "saved", isCurrent: () => id === props.projectID },
      )
      .then((res) => {
        if (res.ok && !action.disposed() && id === props.projectID) {
          query.mutate(res.value);
          form.sync(res.value, id);
        }
      });
  };

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <Show
        when={query.data()}
        fallback={
          query.loading() || !(action.error() || query.error()) ? (
            <SettingsCardSkeleton rows={2} hasFooter label={t("settingsCore.modelsLoading")} />
          ) : (
            <p class="model-settings-error" role="status">
              {t("settingsCore.modelsLoadUnavailable")}
            </p>
          )
        }
      >
        {(cur) => (
          <form class="grid gap-3" onSubmit={onSubmit}>
            <SettingsCard
              title={t(
                props.management
                  ? "settingsCore.modelsProjectDefaultsTitle"
                  : "settingsCore.modelsPersonalOverridesTitle",
              )}
              description={t(
                props.management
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
                <Show when={canEdit()}>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    disabled={action.busy() || !form.dirty()}
                  >
                    {t(action.busy() ? "common.saving" : "settingsCore.modelsSaveButton")}
                  </Button>
                </Show>
              }
            >
              <div class="settings-rows">
                <For each={modelRoles} keyed={(role) => role}>
                  {(role) => (
                    <section
                      class="settings-row model-role-row"
                      aria-label={t("settingsCore.modelsRoleConfigAria", {
                        role: roleLabel(role()),
                      })}
                    >
                      <div class="settings-row-copy">
                        <label for={`${role()}-project-model`}>
                          <strong>{roleLabel(role())}</strong>
                        </label>
                        <span class="text-xs text-ink-muted">
                          {
                            (props.management ? cur().projectEffective : cur().effective)[role()]
                              .modelId
                          }
                        </span>
                      </div>
                      <div class="settings-row-control flex items-center gap-2">
                        <ChoiceSelect
                          id={`${role()}-project-model`}
                          value={sel(role()) ?? ""}
                          disabled={action.busy() || !canEdit()}
                          options={[
                            { value: "", label: t("settingsCore.modelsUseInheritedDefault") },
                            ...cur().system.models.map((id) => ({ value: id, label: id })),
                          ]}
                          onChange={(v) => select(role(), v || null)}
                        />
                        <Show when={canEdit()}>
                          <Button
                            variant="quiet"
                            size="md"
                            disabled={action.busy() || sel(role()) == null}
                            onClick={() => select(role(), null)}
                          >
                            {t("common.reset")}
                          </Button>
                        </Show>
                      </div>
                    </section>
                  )}
                </For>
              </div>
            </SettingsCard>
          </form>
        )}
      </Show>
      <SettingsErrorBanner
        error={action.error() || query.error()}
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
