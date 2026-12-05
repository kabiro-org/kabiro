import { createEffect, createSignal, For, Show, untrack } from "solid-js";
import type { MCPDefinition, MCPRole } from "#domain/conversation/mcp-library";
import { t } from "../i18n/client";
import { Checkbox } from "../ui/checkbox";
import { ChoiceSelect } from "../ui/select";
import { Icon } from "../icon";
import type { MCPDraft, MCPScope } from "./library-shared";

function localizedMCPRole(role: MCPRole) {
  return role === "planning" ? t("settingsOps.rolePlanning") : t("settingsOps.roleBuild");
}

export function MCPLibraryEditor(props: {
  open: boolean;
  draft: MCPDraft | undefined;
  monitoringSetup: boolean;
  draftForMonitoring: boolean;
  projectId: string | undefined;
  canManageProject: boolean;
  canManageSystem: boolean;
  busy: boolean;
  setupBlocked: boolean;
  onBack: () => void;
  onHeadingRef: (element: HTMLHeadingElement) => void;
  onUpdateContent: (value: Partial<MCPDefinition>) => void;
  onChangeScope: (scope: MCPScope) => void;
  onSubmit: (event: SubmitEvent) => void;
  onDiscard: () => void;
}) {
  const [showConnectionSettings, setShowConnectionSettings] = createSignal(false);
  let wasOpen = false;
  createEffect(
    () => props.open,
    (open) => {
      if (open && !wasOpen) {
        setShowConnectionSettings(
          untrack(() => !props.monitoringSetup || props.draft?.content.provider === "custom"),
        );
      }
      wasOpen = open;
    },
  );
  return (
    <div
      class="skill-editor-screen min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
      hidden={!props.open}
    >
      <Show when={props.draft}>
        {(current) => (
          <form
            class="skill-editor mcp-editor grid max-w-[680px] gap-3"
            onSubmit={(event) => void props.onSubmit(event)}
          >
            <button
              type="button"
              class="quiet-button skill-back mb-4 inline-flex items-center justify-self-start gap-2 border-transparent bg-transparent [background-image:none] pl-0 text-river-deep shadow-none [backdrop-filter:none] [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:rotate-90"
              onClick={props.onBack}
            >
              <Icon name="chevron" />
              {t("settingsOps.backToLibrary")}
            </button>
            <h3 tabindex="-1" ref={props.onHeadingRef}>
              {props.monitoringSetup && props.draftForMonitoring
                ? t("settingsOps.mcpEditorSetupHeading", {
                    name: current().content.name || t("settingsOps.mcpEditorDefaultSource"),
                  })
                : current().entry
                  ? t("settingsOps.mcpEditorEditTitle")
                  : t("settingsOps.mcpEditorAddTitle")}
            </h3>
            <p>
              {props.monitoringSetup && props.draftForMonitoring
                ? t("settingsOps.mcpEditorSetupDesc")
                : t("settingsOps.mcpEditorDefaultDesc")}
            </p>
            <Show when={props.monitoringSetup && !props.draftForMonitoring}>
              <p role="alert">{t("settingsOps.mcpEditorOtherDraftAlert")}</p>
            </Show>
            <Show when={current().scope === "project" && current().projectId !== props.projectId}>
              <p>
                {t("settingsOps.mcpEditorDraftWrongProject", {
                  project: current().projectName ?? t("settingsOps.mcpEditorOriginalProject"),
                })}
              </p>
            </Show>
            <label>
              {t("settingsOps.fieldName")}
              <input
                required
                maxlength="100"
                value={current().content.name}
                onInput={(event) => props.onUpdateContent({ name: event.currentTarget.value })}
              />
            </label>
            <Show when={props.monitoringSetup && current().content.provider !== "custom"}>
              <button
                type="button"
                class="quiet-button"
                aria-expanded={showConnectionSettings() ? "true" : "false"}
                onClick={() => setShowConnectionSettings((value) => !value)}
              >
                {showConnectionSettings()
                  ? t("settingsOps.mcpEditorHideSettings")
                  : t("settingsOps.mcpEditorShowSettings")}
              </button>
            </Show>
            <div
              class="mcp-definition-settings grid gap-3 [&>:is(label,p)]:mt-3 [&>summary]:cursor-pointer [&>summary]:font-medium [&[hidden]]:hidden!"
              hidden={!showConnectionSettings()}
            >
              <label>
                {t("settingsOps.fieldWhenToUse")}
                <textarea
                  rows="3"
                  maxlength="2000"
                  value={current().content.description}
                  onInput={(event) =>
                    props.onUpdateContent({ description: event.currentTarget.value })
                  }
                />
              </label>
              <label>
                {t("settingsOps.mcpEditorEndpointLabel")}
                <input
                  required
                  type="url"
                  placeholder="https://example.com/mcp"
                  value={current().content.endpoint}
                  onInput={(event) =>
                    props.onUpdateContent({ endpoint: event.currentTarget.value })
                  }
                />
              </label>
              <p class="skill-help mt-4 text-ink-muted">{t("settingsOps.mcpEditorEndpointHelp")}</p>
              <div class="grid gap-1">
                <span class="text-sm font-medium">{t("settingsOps.mcpEditorAuthLabel")}</span>
                <ChoiceSelect
                  class="w-full"
                  aria-label={t("settingsOps.mcpEditorAuthLabel")}
                  value={current().content.authentication}
                  options={[
                    { value: "oauth", label: t("settingsOps.mcpEditorAuthOAuth") },
                    { value: "bearer", label: t("settingsOps.mcpReadOnlyTokenLabel") },
                    { value: "none", label: t("settingsOps.mcpEditorAuthNone") },
                  ]}
                  onChange={(value) =>
                    props.onUpdateContent({
                      authentication: value as MCPDefinition["authentication"],
                    })
                  }
                />
              </div>
            </div>
            <Show when={!props.monitoringSetup || current().entry}>
              <fieldset>
                <legend>{t("settingsOps.mcpEditorAvailableFor")}</legend>
                <For each={["planning", "build"] as const}>
                  {(role) => (
                    <label class="mcp-checkbox flex! items-start gap-2 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center">
                      <Checkbox
                        checked={current().content.roles.includes(role)}
                        onCheckedChange={(checked) =>
                          props.onUpdateContent({
                            roles:
                              checked === true
                                ? [...current().content.roles, role]
                                : current().content.roles.filter((item) => item !== role),
                          })
                        }
                      />
                      {localizedMCPRole(role)}
                    </label>
                  )}
                </For>
              </fieldset>
            </Show>
            <Show when={!props.monitoringSetup || !props.draftForMonitoring}>
              <div class="grid gap-1">
                <span class="text-sm font-medium">{t("settingsOps.mcpEditorSaveIn")}</span>
                <ChoiceSelect
                  class="w-full"
                  aria-label={t("settingsOps.mcpEditorSaveIn")}
                  value={current().scope}
                  disabled={Boolean(current().entry) || Boolean(props.monitoringSetup)}
                  options={[
                    { value: "personal", label: t("settingsOps.skillsPersonalLibrary") },
                    ...(props.canManageProject && current().projectId
                      ? [
                          {
                            value: "project",
                            label: t("settingsOps.skillsScopeLibrary", {
                              scope: current().projectName ?? t("settingsOps.scopeProject"),
                            }),
                          },
                        ]
                      : []),
                    ...(props.canManageSystem
                      ? [{ value: "system", label: t("settingsOps.mcpEditorKabiroLibrary") }]
                      : []),
                  ]}
                  onChange={(value) => props.onChangeScope(value as MCPScope)}
                />
              </div>
            </Show>
            <Show when={props.monitoringSetup && props.draftForMonitoring}>
              <p>
                {t("settingsOps.mcpEditorMonitoringSharedHelp", {
                  project: current().projectName ?? t("settingsOps.scopeThisProjectLower"),
                })}
              </p>
            </Show>
            <div class="mcp-actions flex flex-wrap items-center gap-3 @max-[540px]/skill-library:[&>button]:flex-auto">
              <button
                type="submit"
                class="primary-button"
                disabled={
                  props.busy ||
                  props.setupBlocked ||
                  (props.monitoringSetup && !props.draftForMonitoring)
                }
              >
                {props.monitoringSetup && props.draftForMonitoring
                  ? t("settingsOps.mcpEditorSaveConnection")
                  : t("settingsOps.mcpEditorSaveDefinition")}
              </button>
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy}
                onClick={props.onDiscard}
              >
                {t("settingsOps.discardDraft")}
              </button>
            </div>
          </form>
        )}
      </Show>
    </div>
  );
}
