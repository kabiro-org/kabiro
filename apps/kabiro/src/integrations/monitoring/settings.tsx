import type { JSX } from "@solidjs/web";
import { type Accessor, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Checkbox } from "../../app/ui/checkbox";
import { CopyButton } from "../../app/ui/feedback";
import { Input, Textarea } from "../../app/ui/input";
import {
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import { MonitoringHookList } from "./settings-hook-list";
import { createMonitoringSettingsState, type MonitoringSettingsState } from "./settings-state";
import type { MonitoringScreen } from "./settings-types";

type SecretScreen = Extract<MonitoringScreen, { kind: "secret" }>;

function AddInputAction(props: {
  state: MonitoringSettingsState;
  buttonClass: string;
  skeletonClass: string;
}) {
  return (
    <Show
      when={props.state.view()}
      fallback={
        <span
          class={`settings-skeleton-bar rounded-control ${props.skeletonClass}`}
          aria-hidden="true"
        />
      }
    >
      {(current) => (
        <Show when={current().canManage}>
          <button
            ref={(element) => {
              props.state.refs.addButton = element;
            }}
            type="button"
            class={`primary-button text-xs ${props.buttonClass}`}
            disabled={props.state.blocked()}
            onClick={() => props.state.edit()}
          >
            {t("settingsOps.monitoringAddInputBtn")}
          </button>
        </Show>
      )}
    </Show>
  );
}

function MonitoringSecretView(props: {
  secret: Accessor<SecretScreen | undefined>;
  state: MonitoringSettingsState;
}) {
  const otelEnvSnippet = () => `OTEL_EXPORTER_OTLP_ENDPOINT="${props.secret()?.url ?? ""}"`;

  return (
    <section
      class="input-setup-result max-w-[var(--settings-canvas-max,52rem)]"
      aria-label={t("settingsOps.monitoringSecretAria")}
    >
      <SettingsCard
        title={
          props.secret()?.rotated
            ? t("settingsOps.monitoringSecretRotatedTitle")
            : t("settingsOps.monitoringSecretReadyTitle")
        }
        description={t("settingsOps.monitoringSecretCopyHelp")}
        footerHint={
          <span>
            {props.secret()?.rotated
              ? t("settingsOps.monitoringSecretRotatedHelp")
              : t("settingsOps.monitoringSecretReadyHelp")}
          </span>
        }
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
        <div
          tabindex="-1"
          class="sr-only"
          ref={(element) => {
            props.state.refs.setupHeading = element;
          }}
        >
          {props.secret()?.rotated
            ? t("settingsOps.monitoringSecretRotatedTitle")
            : t("settingsOps.monitoringSecretReadyTitle")}
        </div>

        <div class="input-webhook grid gap-2">
          <label class="grid gap-1.5 text-xs font-medium text-ink">
            <span>{t("settingsOps.monitoringWebhookUrlLabel")}</span>
            <div class="flex flex-wrap items-center gap-2">
              <Input
                type={props.secret()?.revealed ? "text" : "password"}
                class="h-9 min-w-[240px] flex-1 rounded-sm border border-line-subtle bg-window px-3 font-mono text-xs text-ink"
                readonly
                value={props.secret()?.url ?? ""}
                autocomplete="off"
                spellcheck={false}
              />
              <button
                type="button"
                class="quiet-button h-9 px-3 text-xs"
                onClick={() => props.state.toggleSecretReveal()}
              >
                {props.secret()?.revealed
                  ? t("settingsOps.monitoringHideUrl")
                  : t("settingsOps.monitoringRevealUrl")}
              </button>
              <CopyButton
                value={props.secret()?.url ?? ""}
                label={t("settingsOps.monitoringCopyUrl")}
                accessibleLabel={t("settingsOps.monitoringCopyUrl")}
                scope={props.secret()?.projectId ?? ""}
                class="primary-button input-copy-action h-9 px-3.5 text-xs"
                successMessage={t("settingsOps.monitoringCopyUrlSuccess")}
                errorMessage={t("settingsOps.monitoringCopyUrlError")}
              />
            </div>
          </label>
        </div>

        <div class="grid gap-2 border-t border-line-subtle pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium text-ink">
              {t("settingsOps.monitoringOtelSnippetLabel")}
            </span>
            <CopyButton
              value={otelEnvSnippet()}
              label={t("settingsOps.monitoringCopySnippet")}
              accessibleLabel={t("settingsOps.monitoringCopySnippet")}
              scope={`${props.secret()?.projectId ?? ""}-otel`}
              class="quiet-button h-7 px-2.5 text-xs"
              successMessage={t("settingsOps.monitoringCopySnippetSuccess")}
              errorMessage={t("settingsOps.monitoringCopyUrlError")}
            />
          </div>
          <code class="block truncate rounded-xs bg-code px-3 py-2 font-mono text-[11px] text-ink-soft">
            {props.secret()?.revealed
              ? otelEnvSnippet()
              : 'OTEL_EXPORTER_OTLP_ENDPOINT="https://…/hooks/inputs/…/•••"'}
          </code>
          <p class="m-0 text-[11px] leading-relaxed text-ink-muted">
            {t("settingsOps.monitoringOtelEndpointHint")}
          </p>
        </div>
      </SettingsCard>
    </section>
  );
}

function MonitoringHookEditor(props: { state: MonitoringSettingsState; onOpenMCP: () => void }) {
  const sourcesHelpId = `input-sources-${crypto.randomUUID()}`;
  const current = () => props.state.editState();
  const draft = () => current()?.draft;

  return (
    <Show when={draft()}>
      {(activeDraft) => (
        <form
          class="input-editor grid gap-4 max-w-[680px]"
          aria-label={t("settingsOps.monitoringConfigAria")}
          onSubmit={(event) => props.state.save(event)}
        >
          <Show when={!props.state.draftHere()}>
            <p role="alert" class="m-0 wrap-anywhere max-w-[70ch]">
              {t("settingsOps.monitoringDraftWrongProject", { project: activeDraft().projectName })}
            </p>
          </Show>
          <fieldset class="grid gap-4 min-w-0 border-0 p-0 m-0" disabled={!props.state.editable()}>
            <label class="control-field">
              {t("settingsOps.fieldName")}
              <Input
                required
                maxlength={100}
                value={activeDraft().input.name}
                placeholder={t("settingsOps.monitoringNamePlaceholder")}
                onValueChange={(name) => props.state.change({ name })}
              />
            </label>
            <label class="control-field">
              {t("settingsOps.monitoringFieldTask")}
              <Textarea
                required
                class="min-h-[156px]"
                rows={4}
                maxlength={6000}
                value={activeDraft().input.instructions}
                onValueChange={(instructions) => props.state.change({ instructions })}
              />
            </label>
            <fieldset
              class="input-sources grid gap-2 min-w-0 border-x-0 border-b-0 border-t border-line-subtle pt-3 pb-0 px-0 m-0"
              aria-describedby={sourcesHelpId}
            >
              <legend class="font-medium mb-2">
                {t("settingsOps.monitoringConnectedSources")}
              </legend>
              <div class="input-chips flex flex-wrap items-center gap-2">
                <For each={props.state.selectedIds()}>
                  {(id) => (
                    <button
                      type="button"
                      class="input-chip inline-flex items-center gap-2 min-h-[var(--control-height)] max-w-full bg-accent border-0 rounded-pill py-1 px-2 text-sm wrap-anywhere text-left shadow-none transition-[background] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-accent-strong"
                      aria-label={t("settingsOps.monitoringRemoveSourceAria", {
                        name: props.state.sourceName(id),
                      })}
                      onClick={() => props.state.toggleSource(id)}
                    >
                      {props.state.sourceName(id)}
                      <Icon name="close" />
                    </button>
                  )}
                </For>
                <button
                  type="button"
                  class="workspace-action"
                  aria-expanded={current()?.sourcePickerOpen ? "true" : "false"}
                  onClick={() => props.state.setSourcePickerOpen(!current()?.sourcePickerOpen)}
                >
                  {t("settingsOps.monitoringAddSourceBtn")}
                </button>
              </div>
              <Show when={current()?.sourcePickerOpen}>
                <fieldset
                  class="input-source-picker grid gap-0 min-w-0 border-0 m-0 py-1 px-3 bg-input rounded-sm"
                  aria-label={t("settingsOps.monitoringAvailableSourcesAria")}
                >
                  <For each={props.state.available()}>
                    {(source) => (
                      <label class="flex items-start gap-3 min-h-11 py-2 border-b border-line-subtle font-normal pointer-coarse:min-h-11">
                        <Checkbox
                          checked={props.state.selectedIds().includes(source.id)}
                          onCheckedChange={() => props.state.toggleSource(source.id)}
                        />
                        <span>
                          {props.state.sourceName(source.id)}
                          <small class="block text-ink-muted text-xs">
                            {t("settingsOps.monitoringSourceScopeConnection", {
                              scope:
                                source.scope === "system"
                                  ? t("settingsOps.scopeKabiro")
                                  : t("settingsOps.scopeProject"),
                            })}
                          </small>
                        </span>
                      </label>
                    )}
                  </For>
                  <Show when={!props.state.available().length}>
                    <p class="m-0 wrap-anywhere max-w-[70ch] py-3">
                      {t("settingsOps.monitoringNoSources")}
                    </p>
                  </Show>
                  <button
                    type="button"
                    class="workspace-action justify-self-start my-1"
                    onClick={props.onOpenMCP}
                  >
                    {t("settingsOps.mcpConnectServiceHeading")}
                  </button>
                </fieldset>
              </Show>
              <p
                class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs"
                id={sourcesHelpId}
              >
                {props.state.selectedIds().length
                  ? t("settingsOps.monitoringSourcesSelectedHelp")
                  : props.state.inherited().length
                    ? t("settingsOps.monitoringSourcesInheritedHelp", {
                        sources: props.state
                          .inherited()
                          .map((source) => props.state.sourceName(source.id))
                          .join(", "),
                      })
                    : t("settingsOps.monitoringSourcesDefaultsHelp")}
              </p>
              <Show
                when={props.state
                  .selectedIds()
                  .some((id) => !props.state.available().some((source) => source.id === id))}
              >
                <p class="input-error m-0 wrap-anywhere max-w-[70ch] text-danger">
                  {t("settingsOps.monitoringSourceUnavailableError")}
                </p>
              </Show>
            </fieldset>
            <section
              class="input-advanced grid gap-2 border-t border-line-subtle pt-3"
              aria-label={t("settingsOps.monitoringOtelAria")}
            >
              <label class="control-check">
                <Checkbox
                  checked={activeDraft().input.captureOtelPayloads}
                  onCheckedChange={(checked) =>
                    props.state.change({ captureOtelPayloads: checked === true })
                  }
                />
                <span>{t("settingsOps.monitoringCaptureOtelPayloads")}</span>
              </label>
              <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                {t("settingsOps.monitoringCaptureOtelPayloadsHelp")}
              </p>
            </section>
            <section
              class="input-advanced grid gap-2 border-t border-line-subtle pt-3"
              aria-label={t("settingsOps.monitoringAutoImplAria")}
            >
              <label class="control-check">
                <Checkbox
                  checked={props.state.automatic()}
                  disabled={!props.state.view()?.canDelegate && !props.state.automatic()}
                  onCheckedChange={(checked) =>
                    props.state.change({
                      delegation:
                        checked === true ? "application-fix-and-delivery" : "prepare-ticket",
                    })
                  }
                />
                <span>{t("settingsOps.monitoringEnableAutofix")}</span>
              </label>
              <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                {t("settingsOps.monitoringAutofixDesc")}
              </p>
              <Show when={props.state.automatic()}>
                <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                  {t("settingsOps.monitoringAutofixEligibility")}
                </p>
                <Show when={!props.state.selected().length}>
                  <p class="input-error m-0 wrap-anywhere max-w-[70ch] text-danger">
                    {t("settingsOps.monitoringAutofixNeedSource")}
                  </p>
                </Show>
                <label class="control-check">
                  <Checkbox
                    checked={current()?.confirmedBasis === props.state.basis()}
                    onCheckedChange={(checked) =>
                      props.state.setConfirmedBasis(checked === true ? props.state.basis() : "")
                    }
                  />
                  <span>{t("settingsOps.monitoringAutofixAuthorize")}</span>
                </label>
              </Show>
              <Show when={!props.state.view()?.canDelegate}>
                <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                  {t("settingsOps.monitoringAutofixRequiresAccess")}
                </p>
              </Show>
            </section>
          </fieldset>
          <Show when={props.state.error()}>
            <p class="input-error m-0 wrap-anywhere max-w-[70ch] text-danger" role="alert">
              {props.state.error()}
            </p>
          </Show>
          <footer class="input-form-actions flex items-center justify-end gap-3 border-t border-line-subtle pt-3">
            <button
              type="button"
              class="workspace-action"
              disabled={props.state.blocked()}
              onClick={() => props.state.cancelEdit()}
            >
              {t("common.cancel")}
            </button>
            <button type="submit" class="primary-button" disabled={!props.state.canSave()}>
              {activeDraft().input.expectedVersion
                ? t("settingsOps.monitoringSaveAndEnableBtn")
                : t("settingsOps.monitoringCreateInputBtn")}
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
  onCloseWindow?: (() => void) | undefined;
  topContent?: JSX.Element | undefined;
  footer?: ((projectID: string) => JSX.Element) | undefined;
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
          <div class="flex flex-none items-center gap-1.5">
            <Show when={!activeSecret()}>
              <AddInputAction
                state={state}
                buttonClass="h-7.5 flex-none px-3"
                skeletonClass="h-7.5 w-24"
              />
            </Show>
            <Show when={props.onCloseWindow}>
              {(close) => (
                <button
                  type="button"
                  class="inline-grid size-7 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                  aria-label={t("desktop.closeWindow")}
                  title={t("desktop.closeWindow")}
                  onClick={() => close()()}
                >
                  <Icon name="close" />
                </button>
              )}
            </Show>
          </div>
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
                  <AddInputAction state={state} buttonClass="h-8 px-3.5" skeletonClass="h-8 w-28" />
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
            <Show when={props.project?.id}>{(projectID) => props.footer?.(projectID())}</Show>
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
