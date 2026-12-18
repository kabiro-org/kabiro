import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { CopyButton } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { MonitoringHookList } from "./settings-hook-list";
import {
  createMonitoringSettingsState,
  type MonitoringScreen,
  type MonitoringSettingsState,
  type MonitoringView,
} from "./settings-state";

type SecretScreen = Extract<MonitoringScreen, { kind: "secret" }>;

const EMBEDDED_CLASSES =
  "flex h-full min-h-0 flex-col bg-window text-ink [&_.settings-card]:max-w-none [&_.settings-card]:rounded-none [&_.settings-card]:border-0 [&_.settings-card]:border-b [&_.settings-card]:border-line-subtle [&_.settings-card]:bg-transparent [&_.settings-card]:shadow-none [&_.settings-card]:mt-0 [&_.settings-card-header]:px-6 [&_.settings-card-header]:pt-4 [&_.settings-card-header]:pb-2 [&_.settings-card-header]:border-b-0 [&_.settings-card-footer]:px-6 [&_.settings-card-footer]:bg-transparent [&_.settings-card-footer]:border-t-0 [&_.settings-card-footer]:py-3 [&_.input-row]:px-6 [&_.input-event]:px-6 [&_.input-empty]:px-6";

function MonitoringSecretView(props: { secret: SecretScreen; state: MonitoringSettingsState }) {
  const snippet = () => `OTEL_EXPORTER_OTLP_ENDPOINT="${props.secret.url}"`;
  const title = () =>
    t(
      props.secret.rotated
        ? "settingsOps.monitoringSecretRotatedTitle"
        : "settingsOps.monitoringSecretReadyTitle",
    );

  return (
    <section
      class="input-setup-result max-w-[var(--settings-canvas-max,52rem)]"
      aria-label={t("settingsOps.monitoringSecretAria")}
    >
      <SettingsCard
        title={title()}
        description={t("settingsOps.monitoringSecretCopyHelp")}
        footer={
          <button
            type="button"
            class="quiet-button h-8 px-3.5 text-xs"
            onClick={() => props.state.dismissSecret()}
          >
            {t("settingsOps.monitoringBackToInputs")}
          </button>
        }
      >
        <div class="input-webhook grid gap-2">
          <label class="grid gap-1.5 text-xs font-medium text-ink">
            <span>{t("settingsOps.monitoringWebhookUrlLabel")}</span>
            <div class="flex flex-wrap items-center gap-2">
              <Input
                type={props.secret.revealed ? "text" : "password"}
                class="h-9 min-w-[240px] flex-1 font-mono text-xs"
                readonly
                value={props.secret.url}
                autocomplete="off"
                spellcheck={false}
              />
              <button
                type="button"
                class="quiet-button h-9 px-3 text-xs"
                onClick={() => props.state.toggleSecretReveal()}
              >
                {t(
                  props.secret.revealed
                    ? "settingsOps.monitoringHideUrl"
                    : "settingsOps.monitoringRevealUrl",
                )}
              </button>
              <CopyButton
                value={props.secret.url}
                label={t("common.copyUrl")}
                accessibleLabel={t("common.copyUrl")}
                scope={props.secret.projectId}
                class="primary-button h-9 px-3.5 text-xs"
                successMessage={t("settingsOps.monitoringCopyUrlSuccess")}
                errorMessage={t("settingsOps.monitoringCopyUrlError")}
              />
            </div>
          </label>
        </div>
        <div class="grid gap-2 border-t border-line-subtle pt-4">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-ink">
              {t("settingsOps.monitoringOtelSnippetLabel")}
            </span>
            <CopyButton
              value={snippet()}
              label={t("settingsOps.monitoringCopySnippet")}
              accessibleLabel={t("settingsOps.monitoringCopySnippet")}
              scope={`${props.secret.projectId}-otel`}
              class="quiet-button h-7 px-2.5 text-xs"
              successMessage={t("settingsOps.monitoringCopySnippetSuccess")}
              errorMessage={t("settingsOps.monitoringCopyUrlError")}
            />
          </div>
          <code class="block truncate rounded-xs bg-code px-3 py-2 font-mono text-[11px] text-ink-soft">
            {props.secret.revealed
              ? snippet()
              : 'OTEL_EXPORTER_OTLP_ENDPOINT="https://…/hooks/inputs/…/•••"'}
          </code>
        </div>
      </SettingsCard>
    </section>
  );
}

function MonitoringHookEditor(props: { state: MonitoringSettingsState; onOpenMCP: () => void }) {
  const current = () => props.state.editState();
  return (
    <Show when={current()?.draft}>
      {(activeDraft) => (
        <form
          class="input-editor grid max-w-[680px] gap-4"
          aria-label={t("settingsOps.monitoringConfigAria")}
          onSubmit={(ev) => props.state.save(ev)}
        >
          <fieldset class="m-0 grid min-w-0 gap-4 border-0 p-0" disabled={!props.state.editable()}>
            <label class="control-field">
              {t("common.name")}
              <Input
                required
                maxlength={100}
                value={activeDraft().input.name}
                placeholder={t("settingsOps.monitoringNamePlaceholder")}
                onValueChange={(name) => props.state.change({ name })}
              />
            </label>
            <label class="control-field">
              {t("common.task")}
              <Textarea
                required
                class="min-h-[140px]"
                rows={4}
                maxlength={6000}
                value={activeDraft().input.instructions}
                onValueChange={(instructions) => props.state.change({ instructions })}
              />
            </label>
            <fieldset class="input-sources m-0 grid min-w-0 gap-2 border-0 border-t border-line-subtle px-0 pt-3">
              <legend class="mb-2 font-medium">
                {t("settingsOps.monitoringConnectedSources")}
              </legend>
              <div class="flex flex-wrap items-center gap-2">
                <For each={props.state.selectedIds()} keyed={(id) => id}>
                  {(id) => (
                    <button
                      type="button"
                      class="input-chip inline-flex items-center gap-2 rounded-pill bg-accent px-2 py-1 text-sm"
                      aria-label={t("common.removeNamed", { name: props.state.sourceName(id()) })}
                      onClick={() => props.state.toggleSource(id())}
                    >
                      {props.state.sourceName(id())}
                      <Icon name="close" />
                    </button>
                  )}
                </For>
                <button
                  type="button"
                  class="workspace-action"
                  onClick={() => props.state.setSourcePickerOpen(!current()?.sourcePickerOpen)}
                >
                  {t("settingsOps.monitoringAddSourceBtn")}
                </button>
              </div>
              <Show when={current()?.sourcePickerOpen}>
                <fieldset class="m-0 grid gap-0 rounded-sm border-0 bg-input px-3 py-1">
                  <For
                    each={props.state.available()}
                    keyed={(source) => source.id}
                    fallback={
                      <p class="m-0 py-3 text-xs">{t("settingsOps.monitoringNoSources")}</p>
                    }
                  >
                    {(source) => (
                      <label class="flex min-h-10 items-center gap-3 border-b border-line-subtle py-2 text-sm">
                        <Checkbox
                          checked={props.state.selectedIds().includes(source().id)}
                          onCheckedChange={() => props.state.toggleSource(source().id)}
                        />
                        <span>{props.state.sourceName(source().id)}</span>
                      </label>
                    )}
                  </For>
                  <button
                    type="button"
                    class="workspace-action my-1 justify-self-start"
                    onClick={props.onOpenMCP}
                  >
                    {t("settingsOps.mcpConnectServiceHeading")}
                  </button>
                </fieldset>
              </Show>
            </fieldset>
            <label class="control-check border-t border-line-subtle pt-3">
              <Checkbox
                checked={activeDraft().input.captureOtelPayloads}
                onCheckedChange={(checked) =>
                  props.state.change({ captureOtelPayloads: checked === true })
                }
              />
              <span>{t("settingsOps.monitoringCaptureOtelPayloads")}</span>
            </label>
          </fieldset>
          <Show when={props.state.error()}>
            <p class="m-0 text-danger" role="alert">
              {props.state.error()}
            </p>
          </Show>
          <footer class="flex items-center justify-end gap-3 border-t border-line-subtle pt-3">
            <button
              type="button"
              class="workspace-action"
              disabled={props.state.blocked()}
              onClick={() => props.state.cancelEdit()}
            >
              {t("common.cancel")}
            </button>
            <button type="submit" class="primary-button" disabled={!props.state.canSave()}>
              {t(
                activeDraft().input.expectedVersion
                  ? "settingsOps.monitoringSaveAndEnableBtn"
                  : "settingsOps.monitoringCreateInputBtn",
              )}
            </button>
          </footer>
        </form>
      )}
    </Show>
  );
}

export function MonitoringSettings(props: {
  active: boolean;
  embedded?: boolean | undefined;
  headerNav?: JSX.Element | undefined;
  windowChrome?: StudioWindowChrome | undefined;
  footer?: ((projectID: string) => JSX.Element) | undefined;
  project: { id: string; name: string } | undefined;
  onOpenMCP(): void;
  navigation?: JSX.Element;
  sourceRequest?: { id: string; projectId: string; connectionId: string } | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
  onFixIncident?:
    | ((event: MonitoringView["incidents"][number], hookName: string) => void)
    | undefined;
}) {
  const state = createMonitoringSettingsState(props);
  const activeSecret = () => {
    const cur = state.screen();
    return cur.kind === "secret" && props.active && cur.projectId === props.project?.id
      ? cur
      : undefined;
  };
  const editorOpen = () => props.active && state.screen().kind === "edit";
  const addButton = (cls: string) => (
    <Show when={state.view()?.canManage}>
      <button
        type="button"
        class={`primary-button text-xs ${cls}`}
        disabled={state.blocked()}
        onClick={() => state.edit()}
      >
        {t("settingsOps.monitoringAddInputBtn")}
      </button>
    </Show>
  );

  return (
    <section
      class={`input-settings model-settings-body text-sm leading-[var(--leading-body)] [&_svg]:size-4! [&_svg]:shrink-0 ${props.embedded ? EMBEDDED_CLASSES : ""}`}
      aria-label={t("settingsOps.monitoringSectionAria")}
      aria-busy={state.loading() || state.running() ? "true" : "false"}
    >
      <Show when={props.embedded}>
        <WindowChromeBar
          draggable={props.windowChrome?.draggable}
          onDragStart={props.windowChrome?.onDragStart}
          onContextMenu={props.windowChrome?.onContextMenu}
          start={
            <>
              {props.headerNav}
              <h2 class="sr-only">{t("common.inputsAndPublishing")}</h2>
            </>
          }
          actions={<Show when={!activeSecret()}>{addButton("h-7 min-h-7 px-2.5 py-0")}</Show>}
          windowControls={
            <WindowControlCluster
              hasActions={!activeSecret()}
              onSwap={props.windowChrome?.onSwap}
              onClose={props.windowChrome?.onClose}
              closeLabel={props.windowChrome?.closeLabel}
            />
          }
        />
      </Show>

      <div class={props.embedded ? "min-h-0 flex-1 overflow-y-auto" : ""}>
        <div class={props.embedded && activeSecret() ? "px-6 py-5" : ""}>
          <Show when={state.readError()}>
            <div class="mb-3 text-danger" role="alert">
              <p class="m-0">{state.readError()}</p>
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
            <p class="m-0 mb-3 text-danger" role="alert">
              {state.error()}
            </p>
          </Show>
          <Show when={(state.running() || state.notice()) && !editorOpen() && !activeSecret()}>
            <p class="m-0 mb-3 text-xs text-ink-muted" role="status">
              {state.running() ? t("settingsOps.monitoringSaving") : state.notice()}
            </p>
          </Show>
          <Show when={activeSecret()}>
            {(secret) => <MonitoringSecretView secret={secret()} state={state} />}
          </Show>
          <Show when={!activeSecret()}>
            <Show when={!props.embedded}>
              <header class="workspace-heading mb-5">
                <div class="workspace-heading-title basis-auto">
                  <h2 class="m-0 text-xl font-semibold text-ink">
                    {t("common.inputsAndPublishing")}
                  </h2>
                  <div class="workspace-action-leading">{props.navigation}</div>
                </div>
                <WorkspaceActionBar label={t("settingsOps.monitoringActionsAria")}>
                  {addButton("h-8 px-3.5")}
                </WorkspaceActionBar>
                <div class="workspace-heading-meta mt-2 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-3">
                  <p class="m-0 text-xs text-ink-muted">{t("settingsOps.monitoringSubtitle")}</p>
                  <Show when={state.view()}>
                    {(current) => (
                      <SettingsAuthorityBadge
                        label={t(
                          current().canManage
                            ? "settingsOps.monitoringBadgeManager"
                            : "common.viewOnly",
                        )}
                        tone={current().canManage ? "project" : "readonly"}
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
                  view={current()}
                  projectId={props.project?.id}
                  state={state}
                  onOpenTicket={props.onOpenTicket}
                  onFixIncident={props.onFixIncident}
                />
              )}
            </Show>
            <Show when={props.project?.id}>
              {(projectID) => <>{props.footer?.(projectID())}</>}
            </Show>
          </Show>
        </div>
      </div>

      <SettingsDialog
        open={editorOpen()}
        title={t(
          state.editState()?.draft.input.expectedVersion
            ? "settingsOps.monitoringEditInput"
            : "settingsOps.monitoringNewInput",
        )}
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
