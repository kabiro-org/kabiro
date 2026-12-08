import type { JSX } from "@solidjs/web";
import { type Accessor, createSignal, For, Show } from "solid-js";
import { formatPlural, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import type { MonitoringSettingsState } from "./settings-state";
import {
  formatMonitoringTime,
  incidentStateLabel,
  type MonitoringHook,
  type MonitoringView,
  payloadExample,
} from "./settings-types";

function InputActions(props: { name: string; children: JSX.Element }) {
  return (
    <div class="input-row-menu relative flex-none">
      <Menu>
        <MenuTrigger
          class="quiet-button workspace-menu-trigger size-8 p-0"
          aria-label={t("settingsOps.monitoringRowActionsAria", { name: props.name })}
        >
          <Icon name="more" />
        </MenuTrigger>
        <MenuContent
          class="w-[200px] max-w-[calc(100vw-var(--space-8))]"
          align="end"
          aria-label={t("settingsOps.monitoringRowActionsAria", { name: props.name })}
        >
          {props.children}
        </MenuContent>
      </Menu>
    </div>
  );
}

export function MonitoringHookList(props: {
  active?: boolean;
  view: Accessor<MonitoringView>;
  projectId: string | undefined;
  state: MonitoringSettingsState;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
}) {
  const [detailHookID, setDetailHookID] = createSignal<string | undefined>();
  const detailHook = (): MonitoringHook | undefined =>
    detailHookID() ? props.view().hooks.find((item) => item.id === detailHookID()) : undefined;

  const receivedLabel = (hook: MonitoringHook) => {
    const event = props.view().incidents.find((item) => item.hookId === hook.id);
    const timestamp = event?.lastSeenAt ?? hook.lastReceivedAt;
    return timestamp
      ? t("settingsOps.monitoringLastReceived", { time: formatMonitoringTime(timestamp) })
      : t("settingsOps.monitoringWaitingFirstRequest");
  };
  const rotatingId = () => {
    const current = props.state.screen();
    return current.kind === "list" ? current.rotatingHook?.id : undefined;
  };

  return (
    <>
      <Show when={!props.view().canManage}>
        <p class="input-help m-0 mb-4 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
          {t("settingsOps.monitoringViewerHint")}
        </p>
      </Show>

      <SettingsCard
        title={t("settingsOps.monitoringEndpointsCardTitle")}
        description={t("settingsOps.monitoringEndpointsCardDesc")}
        ariaLabel={t("settingsOps.monitoringConfiguredListAria")}
        footerHint={
          props.view().prodTraceCount > 0 ? (
            <span>
              {t("settingsOps.monitoringProdTracesRecorded", {
                count: props.view().prodTraceCount,
              })}
            </span>
          ) : undefined
        }
      >
        <div class="input-list settings-rows divide-y divide-line-subtle">
          <Show when={!props.view().hooks.length}>
            <div class="input-empty px-5 py-5">
              <h3 class="mt-0 mx-0 mb-1.5 wrap-anywhere text-sm font-semibold text-ink">
                {t("settingsOps.monitoringEmptyTitle")}
              </h3>
              <p class="m-0 wrap-anywhere max-w-[66ch] text-xs leading-relaxed text-ink-muted">
                {t("settingsOps.monitoringEmptyBody")}
              </p>
            </div>
          </Show>
          <For each={props.view().hooks} keyed={(hook) => hook.id}>
            {(hook) => (
              <article
                class="input-row px-5 py-3.5"
                aria-label={t("settingsOps.monitoringRowAria", { name: hook().name })}
              >
                <div class="input-row-main flex items-center gap-3">
                  <div class="min-w-0 flex-1 grid gap-1">
                    <div class="input-row-title flex flex-wrap items-center gap-2">
                      <span
                        class={`size-2 flex-none rounded-full ${
                          !hook().enabled
                            ? "bg-ink-faint"
                            : hook().delegationCurrent
                              ? "bg-[var(--color-success)]"
                              : "bg-[var(--color-danger)]"
                        }`}
                        title={
                          !hook().enabled
                            ? t("common.disabled")
                            : hook().delegationCurrent
                              ? t("common.enabled")
                              : t("settingsOps.monitoringIncidentBlocked")
                        }
                      />
                      <h3 class="m-0 wrap-anywhere text-sm font-semibold text-ink">
                        {hook().name}
                      </h3>
                      <Show when={!hook().enabled || !hook().delegationCurrent}>
                        <span
                          class="input-state text-xs font-medium text-ink-muted data-[state=attention]:text-danger"
                          data-state={!hook().enabled ? "disabled" : "attention"}
                        >
                          {!hook().enabled
                            ? t("common.disabled")
                            : t("settingsOps.monitoringIncidentBlocked")}
                        </span>
                      </Show>
                      <Show when={hook().captureOtelPayloads}>
                        <span class="text-xs text-ink-muted">
                          · {t("settingsOps.monitoringOtelPayloadsActive")}
                        </span>
                      </Show>
                    </div>
                    <p class="input-help m-0 wrap-anywhere text-xs text-ink-muted">
                      {hook().sourceIds.length
                        ? hook().sourceIds.map(props.state.sourceName).join(" · ")
                        : t("settingsOps.monitoringProjectContext")}
                      {" · "}
                      {hook().delegation === "prepare-ticket"
                        ? t("settingsOps.monitoringDelegationHuman")
                        : t("settingsOps.monitoringDelegationAutofix")}
                      {" · "}
                      <span class="tabular-nums">{receivedLabel(hook())}</span>
                    </p>
                  </div>
                  <div class="input-row-controls flex flex-none items-center gap-1.5">
                    <button
                      type="button"
                      class="quiet-button h-8 px-3 text-xs"
                      onClick={() => setDetailHookID(hook().id)}
                    >
                      {t("settingsOps.details")}
                    </button>
                    <Show when={props.view().canDisable}>
                      <InputActions name={hook().name}>
                        <Show when={props.view().canManage}>
                          <MenuItem
                            value="edit"
                            class="py-2 px-3"
                            disabled={props.state.blocked()}
                            onSelect={() => props.state.edit(hook())}
                          >
                            {t("settingsOps.monitoringEditInput")}
                          </MenuItem>
                        </Show>
                        <Show when={hook().enabled}>
                          <MenuItem
                            value="disable"
                            class="py-2 px-3"
                            disabled={props.state.blocked()}
                            onSelect={() => props.state.act(hook(), "disable")}
                          >
                            {t("settingsOps.monitoringDisableInput")}
                          </MenuItem>
                        </Show>
                        <MenuItem
                          value="rotate"
                          class="py-2 px-3"
                          disabled={props.state.blocked()}
                          onSelect={() => props.state.openRotation(hook())}
                        >
                          {t("settingsOps.monitoringRotateKeyMenu")}
                        </MenuItem>
                      </InputActions>
                    </Show>
                  </div>
                </div>
                <Show when={hook().enabled && !hook().delegationCurrent}>
                  <p class="input-error m-0 mt-2 wrap-anywhere max-w-[70ch] text-xs text-danger">
                    {t("settingsOps.monitoringNeedsAttentionError")}
                  </p>
                </Show>
                <Show when={rotatingId() === hook().id}>
                  <div class="input-confirmation mt-3 rounded-sm border border-line-subtle bg-window p-3 [&>:not(:first-child)]:mt-2">
                    <h4
                      tabindex="-1"
                      class="m-0 wrap-anywhere text-sm font-semibold text-ink"
                      ref={(element) => {
                        props.state.refs.rotationHeading = element;
                      }}
                    >
                      {t("settingsOps.monitoringRotateTitle", { name: hook().name })}
                    </h4>
                    <p class="m-0 wrap-anywhere max-w-[70ch] text-xs text-ink-muted">
                      {t("settingsOps.monitoringRotateDesc")}
                    </p>
                    <div class="input-actions flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        class="quiet-button h-8 px-3 text-xs"
                        disabled={props.state.running()}
                        onClick={(event) => {
                          const opener = event.currentTarget
                            .closest(".input-row")
                            ?.querySelector<HTMLElement>(".input-row-menu > button");
                          props.state.closeRotation();
                          opener?.focus({ preventScroll: true });
                        }}
                      >
                        {t("settingsOps.monitoringCancelRotation")}
                      </button>
                      <button
                        type="button"
                        class="danger-button h-8 px-3 text-xs"
                        disabled={props.state.blocked()}
                        onClick={() => props.state.act(hook(), "rotate")}
                      >
                        {t("settingsOps.monitoringConfirmRotation")}
                      </button>
                    </div>
                  </div>
                </Show>
              </article>
            )}
          </For>
        </div>
      </SettingsCard>

      <SettingsDialog
        open={props.active !== false && Boolean(detailHook())}
        title={detailHook()?.name ?? t("settingsOps.monitoringDetailsFallbackTitle")}
        subtitle={t("settingsOps.monitoringDetailsSubtitle")}
        wide
        onClose={() => setDetailHookID(undefined)}
        footer={
          <button type="button" class="primary-button" onClick={() => setDetailHookID(undefined)}>
            {t("common.done")}
          </button>
        }
      >
        <Show when={detailHook()}>
          {(hook) => (
            <div class="input-detail-content grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 @max-[1000px]/workspace:grid-cols-[minmax(0,1fr)] @max-[1000px]/workspace:max-w-[70ch]">
              <section class="grid content-start gap-2 min-w-0">
                <h4 class="m-0 wrap-anywhere text-sm font-medium">
                  {t("settingsOps.monitoringFieldTask")}
                </h4>
                <p class="input-task m-0 wrap-anywhere max-w-[70ch] whitespace-pre-wrap text-xs leading-relaxed text-ink-soft">
                  {hook().instructions}
                </p>
                <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                  {hook().delegation === "prepare-ticket"
                    ? t("settingsOps.monitoringDetailDelegationHuman")
                    : t("settingsOps.monitoringDetailDelegationAutofix")}
                </p>
              </section>
              <section class="input-payload grid content-start gap-2 min-w-0">
                <h4 class="m-0 wrap-anywhere text-sm font-medium">
                  {t("settingsOps.monitoringWhatToSend")}
                </h4>
                <p class="m-0 wrap-anywhere max-w-[70ch] text-xs text-ink-muted">
                  {t("settingsOps.monitoringPayloadHelp1")}
                </p>
                <pre class="max-w-full my-1 mx-0 overflow-auto p-3 rounded-sm bg-input font-mono text-xs leading-[var(--leading-body)]">
                  <code>{payloadExample}</code>
                </pre>
                <p class="m-0 wrap-anywhere max-w-[70ch] text-xs text-ink-muted">
                  {t("settingsOps.monitoringPayloadHelp2")}
                </p>
              </section>
            </div>
          )}
        </Show>
      </SettingsDialog>

      <Show when={props.view().incidents.length > 0}>
        <SettingsCard
          class="input-events mt-5"
          title={t("settingsOps.monitoringRecentRequestsTitle")}
          ariaLabel={t("settingsOps.monitoringRecentActivityAria")}
        >
          <div class="settings-rows divide-y divide-line-subtle">
            <For each={props.view().incidents} keyed={(event) => event.id}>
              {(event) => (
                <article
                  class="input-event px-5 py-3.5"
                  id={`input-event-${event().id}`}
                  tabindex="-1"
                >
                  <div class="input-event-header grid grid-cols-[minmax(0,1fr)_auto_auto] gap-3 items-baseline @max-[600px]/workspace:grid-cols-[minmax(0,1fr)_auto] @max-[600px]/workspace:gap-2">
                    <div>
                      <strong class="block text-sm font-medium text-ink">{event().title}</strong>
                      <small class="text-xs text-ink-muted">
                        {props.view().hooks.find((hook) => hook.id === event().hookId)?.name ??
                          t("settingsOps.monitoringInputFallbackName")}{" "}
                        ·{" "}
                        {formatPlural(event().occurrences, {
                          one: "settingsOps.monitoringDeliveriesOne",
                          other: "settingsOps.monitoringDeliveriesOther",
                        })}
                      </small>
                    </div>
                    <span
                      class="input-state text-xs text-ink-muted wrap-anywhere tabular-nums data-[state=enabled]:text-success data-[state=prepared]:text-success data-[state=delivered]:text-success data-[state=attention]:text-danger data-[state=blocked]:text-danger data-[state=uncertain]:text-danger @max-[600px]/workspace:max-w-[10rem] @max-[600px]/workspace:text-right"
                      data-state={event().state}
                    >
                      {incidentStateLabel(event().state)}
                    </span>
                    <time
                      class="text-xs text-ink-muted whitespace-nowrap tabular-nums @max-[600px]/workspace:col-span-full"
                      datetime={event().lastSeenAt}
                    >
                      {formatMonitoringTime(event().lastSeenAt)}
                    </time>
                  </div>
                  <Show
                    when={
                      event().reason ||
                      (event().ticketId && props.onOpenTicket) ||
                      event().state === "uncertain"
                    }
                  >
                    <div class="input-event-content grid justify-items-start gap-2 mt-2">
                      <Show when={event().reason}>
                        <p class="m-0 wrap-anywhere max-w-[70ch] text-xs text-ink-soft">
                          {event().reason}
                        </p>
                      </Show>
                      <Show when={event().ticketId && props.onOpenTicket}>
                        <button
                          type="button"
                          class="quiet-button h-7.5 px-3 text-xs"
                          onClick={() => {
                            const ticketId = event().ticketId;
                            if (ticketId && props.projectId)
                              props.onOpenTicket?.(ticketId, props.projectId);
                          }}
                        >
                          {t("settingsOps.monitoringOpenTicketBtn")}
                        </button>
                      </Show>
                      <Show when={event().state === "uncertain"}>
                        <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                          {t("settingsOps.monitoringNoAutoRetry")}
                        </p>
                      </Show>
                    </div>
                  </Show>
                </article>
              )}
            </For>
          </div>
        </SettingsCard>
      </Show>
    </>
  );
}
