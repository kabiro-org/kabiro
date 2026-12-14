import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { MCPDefinition } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { localizedMCPRole, type MCPDraft, type MCPScope } from "./library-state";

function editorHeading(draft: MCPDraft, isMonitoringDraft: boolean) {
  if (isMonitoringDraft) {
    return t("settingsOps.mcpEditorSetupHeading", {
      name: draft.content.name || t("settingsOps.mcpEditorDefaultSource"),
    });
  }
  return draft.entry ? t("settingsOps.mcpEditorEditTitle") : t("settingsOps.mcpEditorAddTitle");
}

function buildScopeOptions(draft: MCPDraft, canManageProject: boolean, canManageSystem: boolean) {
  return [
    { value: "personal", label: t("settingsOps.skillsPersonalLibrary") },
    ...(canManageProject && draft.projectId
      ? [
          {
            value: "project",
            label: t("settingsOps.skillsScopeLibrary", {
              scope: draft.projectName ?? t("common.project"),
            }),
          },
        ]
      : []),
    ...(canManageSystem
      ? [{ value: "system", label: t("settingsOps.mcpEditorKabiroLibrary") }]
      : []),
  ];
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
  const isOpen = createMemo(() => props.open);
  const [showConnectionSettings, setShowConnectionSettings] = createSignal(() =>
    isOpen()
      ? untrack(() => !props.monitoringSetup || props.draft?.content.provider === "custom")
      : false,
  );
  const isMonitoringDraft = () => props.monitoringSetup && props.draftForMonitoring;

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
              {editorHeading(current(), isMonitoringDraft())}
            </h3>
            <p>
              {isMonitoringDraft()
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
              {t("common.name")}
              <Input
                required
                maxlength={100}
                value={current().content.name}
                onValueChange={(name) => props.onUpdateContent({ name })}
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
                <Textarea
                  rows={3}
                  maxlength={2000}
                  value={current().content.description}
                  onValueChange={(description) => props.onUpdateContent({ description })}
                />
              </label>
              <label>
                {t("settingsOps.mcpEditorEndpointLabel")}
                <Input
                  required
                  type="url"
                  placeholder="https://example.com/mcp"
                  value={current().content.endpoint}
                  onValueChange={(endpoint) => props.onUpdateContent({ endpoint })}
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
            <Show
              when={!isMonitoringDraft()}
              fallback={
                <p>
                  {t("settingsOps.mcpEditorMonitoringSharedHelp", {
                    project: current().projectName ?? t("common.thisProjectLower"),
                  })}
                </p>
              }
            >
              <div class="grid gap-1">
                <span class="text-sm font-medium">{t("settingsOps.mcpEditorSaveIn")}</span>
                <ChoiceSelect
                  class="w-full"
                  aria-label={t("settingsOps.mcpEditorSaveIn")}
                  value={current().scope}
                  disabled={Boolean(current().entry) || Boolean(props.monitoringSetup)}
                  options={buildScopeOptions(
                    current(),
                    props.canManageProject,
                    props.canManageSystem,
                  )}
                  onChange={(value) => props.onChangeScope(value as MCPScope)}
                />
              </div>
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
                {isMonitoringDraft()
                  ? t("common.saveConnection")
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
