import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import { t } from "../i18n/client";
import {
  SettingsAuthorityBadge,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../ui/settings-controls";
import { ProjectModelSettings } from "./project-settings";
import { SystemModelSettings } from "./system-settings";

type ModelScope = "system" | "project" | "personal";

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
        label: t("settingsCore.modelsScopeFactoryDefaults"),
        hint: t("settingsCore.modelsScopeFactoryDefaultsHint"),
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
          label: t("settingsCore.authorityFactoryAdmin"),
          tone: "system" as const,
          detail: t("settingsCore.modelsAuthorityFactoryDetail"),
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
