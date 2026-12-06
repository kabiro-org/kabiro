import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { DeliverySettings } from "../delivery/settings";
import { t } from "../i18n/client";
import { SettingsAuthorityBadge, SettingsCardSkeleton } from "../ui/settings-controls";
import { SettingsDialog } from "../ui/settings-dialog";
import { WorkspaceActionBar } from "../ui/workspace-actions";
import { MonitoringHookEditor } from "./settings-hook-editor";
import { MonitoringHookList } from "./settings-hook-list";
import { MonitoringSecretView } from "./settings-secret-view";
import { createMonitoringSettingsState } from "./settings-state";

export function MonitoringSettings(props: {
  active: boolean;
  embedded?: boolean | undefined;
  headerNav?: JSX.Element | undefined;
  topContent?: JSX.Element | undefined;
  project: { id: string; name: string } | undefined;
  onOpenMCP(): void;
  navigation?: JSX.Element;
  sourceRequest?: { id: string; projectId: string; connectionId: string } | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const state = createMonitoringSettingsState(props);
  const activeSecret = () => {
    const current = state.screen();
    return current.kind === "secret" && props.active && current.projectId === props.project?.id
      ? current
      : undefined;
  };
  const editorOpen = () => props.active && state.screen().kind === "edit";
  const editorTitle = () =>
    state.editState()?.draft.input.expectedVersion
      ? t("settingsOps.monitoringEditInput")
      : t("settingsOps.monitoringNewInput");

  const embeddedClasses =
    "flex h-full min-h-0 flex-col bg-window text-ink [&_.settings-card]:max-w-none [&_.settings-card]:rounded-none [&_.settings-card]:border-0 [&_.settings-card]:border-b [&_.settings-card]:border-line-subtle [&_.settings-card]:bg-transparent [&_.settings-card]:shadow-none [&_.settings-card]:mt-0 [&_.settings-card-header]:px-6 [&_.settings-card-header]:pt-4 [&_.settings-card-header]:pb-2 [&_.settings-card-header]:border-b-0 [&_.settings-card-footer]:px-6 [&_.settings-card-footer]:bg-transparent [&_.settings-card-footer]:border-t-0 [&_.settings-card-footer]:py-3 [&_.input-row]:px-6 [&_.input-event]:px-6 [&_.input-empty]:px-6 [&_.input-delivery-settings]:mt-0 [&_.input-events]:mt-0";

  return (
    <section
      class={`input-settings model-settings-body text-sm leading-[var(--leading-body)] caret-focus [scrollbar-color:var(--line-strong)_transparent] selection:bg-accent-strong selection:text-ink [&_svg]:size-4! [&_svg]:fill-none! [&_svg]:stroke-current! [&_svg]:stroke-[1.6]! [&_svg]:shrink-0 [&_[tabindex]:focus-visible]:outline-2 [&_[tabindex]:focus-visible]:outline-focus [&_[tabindex]:focus-visible]:outline-offset-[3px] [&_summary:focus-visible]:outline-2 [&_summary:focus-visible]:outline-focus [&_summary:focus-visible]:outline-offset-[3px] @max-[600px]/workspace:px-4 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_summary]:min-h-11 [&_.input-delivery-settings]:grid [&_.input-delivery-settings]:min-w-0 [&_.input-delivery-settings_p]:m-0 [&_.input-delivery-settings_p]:max-w-[70ch] [&_.input-delivery-settings_p]:wrap-anywhere [&_.input-delivery-settings_.input-help]:text-ink-muted [&_.input-delivery-settings_.input-help]:text-sm [&_.input-delivery-settings_.input-error]:text-danger ${
        props.embedded ? embeddedClasses : "[&_.input-delivery-settings]:mt-6"
      }`}
      aria-label={t("settingsOps.monitoringSectionAria")}
      aria-busy={state.loading() || state.running() ? "true" : "false"}
    >
      <Show when={props.embedded}>
        <header class="flex h-11 flex-none items-center justify-between gap-3 border-b border-line-subtle px-5">
          <div class="flex min-w-0 items-center gap-2.5">
            {props.headerNav}
            <h2 class="sr-only">{t("settingsOps.monitoringTitle")}</h2>
          </div>
          <Show when={!activeSecret()}>
            <Show
              when={state.view()}
              fallback={
                <span class="settings-skeleton-bar h-7.5 w-24 rounded-control" aria-hidden="true" />
              }
            >
              {(current) => (
                <Show when={current().canManage}>
                  <button
                    ref={(element) => {
                      state.refs.addButton = element;
                    }}
                    type="button"
                    class="primary-button h-7.5 flex-none px-3 text-xs"
                    disabled={state.blocked()}
                    onClick={() => state.edit()}
                  >
                    {t("settingsOps.monitoringAddInputBtn")}
                  </button>
                </Show>
              )}
            </Show>
          </Show>
        </header>
      </Show>

      <div class={props.embedded ? "min-h-0 flex-1 overflow-y-auto" : ""}>
        <Show when={props.embedded && !activeSecret()}>{props.topContent}</Show>
        <div class={props.embedded && activeSecret() ? "px-6 py-5" : ""}>
          <Show when={state.readError()}>
            <div class="input-message input-error mb-3 text-danger" role="alert">
              <p class="m-0 wrap-anywhere max-w-[70ch]">{state.readError()}</p>
              <button
                type="button"
                class="workspace-action mt-2"
                disabled={state.blocked()}
                onClick={() => void state.load()}
              >
                {t("settingsOps.monitoringRetryLoading")}
              </button>
            </div>
          </Show>
          <Show when={state.error() && !editorOpen()}>
            <p
              class="input-message input-error m-0 mb-3 wrap-anywhere max-w-[70ch] text-danger"
              role="alert"
            >
              {state.error()}
            </p>
          </Show>
          <Show when={(state.running() || state.notice()) && !editorOpen() && !activeSecret()}>
            <p
              class={
                props.embedded
                  ? "input-message input-help m-0 border-b border-line-subtle px-6 py-2.5 text-xs text-ink-muted"
                  : "input-message input-help m-0 mb-3 wrap-anywhere max-w-[70ch] text-ink-muted text-xs"
              }
              role="status"
            >
              {state.running() ? t("settingsOps.monitoringSaving") : state.notice()}
            </p>
          </Show>
          <Show when={!state.running() && !editorOpen() && state.retryable()}>
            {(operation) => (
              <div class="input-confirmation my-3 py-3 border-y border-line-subtle [&>:not(:first-child)]:mt-2">
                <p class="m-0 wrap-anywhere max-w-[70ch]">
                  {t("settingsOps.monitoringUnconfirmedRetryDesc", {
                    project: operation().projectName,
                  })}
                </p>
                <button
                  type="button"
                  class="workspace-action"
                  disabled={operation().projectId !== props.project?.id}
                  onClick={() => void state.execute(operation())}
                >
                  {t("settingsOps.monitoringRetrySameCommand")}
                </button>
              </div>
            )}
          </Show>
          <Show when={Boolean(activeSecret())}>
            <MonitoringSecretView secret={activeSecret} state={state} />
          </Show>
          <Show when={!activeSecret()}>
            <Show when={!props.embedded}>
              <header class="input-overview-heading workspace-heading mb-5">
                <div class="workspace-heading-title basis-auto">
                  <h2 class="input-wide-title m-0 text-xl font-semibold tracking-[var(--tracking-tight)] text-ink">
                    {t("settingsOps.monitoringTitle")}
                  </h2>
                  <div class="workspace-action-leading">{props.navigation}</div>
                </div>
                <WorkspaceActionBar label={t("settingsOps.monitoringActionsAria")}>
                  <Show
                    when={state.view()}
                    fallback={
                      <span
                        class="settings-skeleton-bar h-8 w-28 rounded-control"
                        aria-hidden="true"
                      />
                    }
                  >
                    {(current) => (
                      <Show when={current().canManage}>
                        <button
                          ref={(element) => {
                            state.refs.addButton = element;
                          }}
                          type="button"
                          class="primary-button h-8 px-3.5 text-xs"
                          disabled={state.blocked()}
                          onClick={() => state.edit()}
                        >
                          {t("settingsOps.monitoringAddInputBtn")}
                        </button>
                      </Show>
                    )}
                  </Show>
                </WorkspaceActionBar>
                <div class="workspace-heading-meta input-heading-meta mt-2 flex flex-wrap items-center justify-between gap-y-2 gap-x-3 border-b border-line-subtle pb-3">
                  <p class="m-0 max-w-[68ch] wrap-anywhere text-xs text-ink-muted">
                    {t("settingsOps.monitoringSubtitle")}
                  </p>
                  <Show
                    when={state.view()}
                    fallback={
                      <span
                        class="settings-skeleton-bar h-6 w-28 rounded-pill"
                        aria-hidden="true"
                      />
                    }
                  >
                    {(current) => (
                      <SettingsAuthorityBadge
                        label={
                          current().canManage
                            ? t("settingsOps.monitoringBadgeManager")
                            : t("settingsOps.monitoringBadgeReadOnly")
                        }
                        tone={current().canManage ? "project" : "readonly"}
                        detail={
                          current().canManage
                            ? t("settingsOps.monitoringBadgeManagerDetail")
                            : t("settingsOps.monitoringBadgeReadOnlyDetail")
                        }
                      />
                    )}
                  </Show>
                </div>
              </header>
            </Show>
            <Show
              when={state.view()}
              fallback={
                <Show when={state.loading()}>
                  <SettingsCardSkeleton
                    rows={2}
                    showHeader={false}
                    label={t("settingsOps.monitoringLoading")}
                  />
                </Show>
              }
            >
              {(current) => (
                <MonitoringHookList
                  active={props.active}
                  view={current}
                  projectId={props.project?.id}
                  state={state}
                  onOpenTicket={props.onOpenTicket}
                />
              )}
            </Show>
            <Show when={props.project?.id}>
              {(projectID) => <DeliverySettings projectID={projectID()} active={props.active} />}
            </Show>
          </Show>
        </div>
      </div>

      <SettingsDialog
        open={editorOpen()}
        title={editorTitle()}
        subtitle={t("settingsOps.monitoringEditorSubtitle")}
        wide
        closeDisabled={state.blocked()}
        onClose={() => state.cancelEdit()}
      >
        <MonitoringHookEditor state={state} onOpenMCP={props.onOpenMCP} />
      </SettingsDialog>
    </section>
  );
}
