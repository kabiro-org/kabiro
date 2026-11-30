import type { JSX } from "@solidjs/web";
import { type Accessor, children, createEffect, createSignal, For, Show } from "solid-js";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import { bindPopoverKeyboard } from "../popover-keyboard";
import { SettingsDialog } from "../ui/settings-dialog";
import type { MonitoringSettingsState } from "./settings-state";
import {
  formatMonitoringTime,
  incidentStateLabel,
  type MonitoringHook,
  type MonitoringView,
  payloadExample,
} from "./settings-types";

function InputActions(props: { name: string; children: JSX.Element }) {
  const content = children(() => props.children);
  const [open, setOpen] = createSignal(false);
  let root!: HTMLDivElement;
  let opener!: HTMLButtonElement;
  let panel: HTMLDivElement | undefined;
  const close = () => setOpen(false);

  createEffect(open, (shown) => {
    if (!shown || !panel) return;
    const activePanel = panel;
    const position = () => {
      const bounds = root.closest(".settings-content")?.getBoundingClientRect();
      const anchor = opener.getBoundingClientRect();
      const below = (bounds?.bottom ?? innerHeight) - anchor.bottom - 8;
      const above = anchor.top - (bounds?.top ?? 0) - 8;
      const opensAbove = below < activePanel.scrollHeight && above > below;
      activePanel.style.top = opensAbove ? "auto" : "calc(100% + 4px)";
      activePanel.style.bottom = opensAbove ? "calc(100% + 4px)" : "auto";
      activePanel.style.maxHeight = `${Math.max(44, opensAbove ? above : below)}px`;
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    const outside = (event: PointerEvent) => {
      if (!root.contains(event.target as Node)) close();
    };
    const choose = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest("button:not(:disabled)")) {
        close();
        opener.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", outside);
    activePanel.addEventListener("click", choose);
    const dispose = bindPopoverKeyboard(activePanel, opener, close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      activePanel.removeEventListener("click", choose);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      dispose();
    };
  });

  return (
    <div class="input-row-menu relative flex-none" ref={root}>
      <button
        type="button"
        class="workspace-action workspace-menu-trigger"
        ref={opener}
        aria-label={t("settingsOps.monitoringRowActionsAria", { name: props.name })}
        aria-haspopup="menu"
        aria-expanded={open() ? "true" : "false"}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          } else if (event.key === "Escape") {
            event.preventDefault();
            close();
          }
        }}
      >
        <Icon name="more" />
      </button>
      <Show when={open()}>
        <div
          ref={panel}
          class="glass-menu absolute z-[var(--layer-menu)] right-0 grid w-[200px] max-w-[calc(100vw-var(--space-8))] overflow-auto"
        >
          {content()}
        </div>
      </Show>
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

  const receivedLabel = (id: string) => {
    const event = props.view().incidents.find((item) => item.hookId === id);
    return event
      ? t("settingsOps.monitoringLastReceived", { time: formatMonitoringTime(event.lastSeenAt) })
      : t("settingsOps.monitoringWaitingFirstRequest");
  };
  const rotatingId = () => {
    const current = props.state.screen();
    return current.kind === "list" ? current.rotatingHook?.id : undefined;
  };

  return (
    <>
      <Show when={!props.view().canManage}>
        <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
          {t("settingsOps.monitoringViewerHint")}
        </p>
      </Show>
      <section
        class="input-list border border-line-subtle rounded-md bg-card shadow-card [&>.input-row+.input-row]:border-t [&>.input-row+.input-row]:border-line-subtle"
        aria-label={t("settingsOps.monitoringConfiguredListAria")}
      >
        <Show when={!props.view().hooks.length}>
          <div class="input-empty px-5 py-5">
            <h3 class="mt-0 mx-0 mb-2 wrap-anywhere text-md font-semibold tracking-[-0.01em]">
              {t("settingsOps.monitoringEmptyTitle")}
            </h3>
            <p class="m-0 wrap-anywhere max-w-[70ch] text-ink-muted">
              {t("settingsOps.monitoringEmptyBody")}
            </p>
          </div>
        </Show>
        <For each={props.view().hooks} keyed={(hook) => hook.id}>
          {(hook) => (
            <article
              class="input-row py-3 px-4"
              aria-label={t("settingsOps.monitoringRowAria", { name: hook().name })}
            >
              <div class="input-row-main flex gap-3 items-start">
                <div class="flex-1 min-w-0">
                  <div class="input-row-title flex flex-wrap items-center gap-y-2 gap-x-3 mb-1">
                    <h3 class="m-0 wrap-anywhere text-md font-semibold tracking-[-0.01em]">
                      {hook().name}
                    </h3>
                    <span
                      class="input-state text-xs text-ink-muted wrap-anywhere tabular-nums data-[state=enabled]:text-success data-[state=prepared]:text-success data-[state=delivered]:text-success data-[state=attention]:text-danger data-[state=blocked]:text-danger data-[state=uncertain]:text-danger"
                      data-state={
                        !hook().enabled
                          ? "disabled"
                          : hook().delegationCurrent
                            ? "enabled"
                            : "attention"
                      }
                    >
                      {!hook().enabled
                        ? t("common.disabled")
                        : hook().delegationCurrent
                          ? t("common.enabled")
                          : t("settingsOps.monitoringIncidentBlocked")}
                    </span>
                  </div>
                  <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                    {hook().sourceIds.length
                      ? hook().sourceIds.map(props.state.sourceName).join(" · ")
                      : t("settingsOps.monitoringProjectContext")}
                    {" · "}
                    {hook().delegation === "prepare-ticket"
                      ? t("settingsOps.monitoringDelegationHuman")
                      : t("settingsOps.monitoringDelegationAutofix")}
                  </p>
                  <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
                    {receivedLabel(hook().id)}
                  </p>
                </div>
                <div class="input-row-controls flex items-center gap-1 flex-none">
                  <button
                    type="button"
                    class="workspace-action"
                    onClick={() => setDetailHookID(hook().id)}
                  >
                    {t("settingsOps.details")}
                  </button>
                  <Show when={props.view().canDisable}>
                    <InputActions name={hook().name}>
                      <Show when={props.view().canManage}>
                        <button
                          type="button"
                          class="quiet-button justify-start py-2 px-3 border-0 rounded-menu-item bg-transparent bg-none shadow-none backdrop-blur-none [translate:none] [scale:none] hover:not-disabled:bg-accent hover:not-disabled:bg-none"
                          disabled={props.state.blocked()}
                          onClick={() => props.state.edit(hook())}
                        >
                          {t("settingsOps.monitoringEditInput")}
                        </button>
                      </Show>
                      <Show when={hook().enabled}>
                        <button
                          type="button"
                          class="quiet-button justify-start py-2 px-3 border-0 rounded-menu-item bg-transparent bg-none shadow-none backdrop-blur-none [translate:none] [scale:none] hover:not-disabled:bg-accent hover:not-disabled:bg-none"
                          disabled={props.state.blocked()}
                          onClick={() => props.state.act(hook(), "disable")}
                        >
                          {t("settingsOps.monitoringDisableInput")}
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="quiet-button justify-start py-2 px-3 border-0 rounded-menu-item bg-transparent bg-none shadow-none backdrop-blur-none [translate:none] [scale:none] hover:not-disabled:bg-accent hover:not-disabled:bg-none"
                        disabled={props.state.blocked()}
                        onClick={() => props.state.openRotation(hook())}
                      >
                        {t("settingsOps.monitoringRotateKeyMenu")}
                      </button>
                    </InputActions>
                  </Show>
                </div>
              </div>
              <Show when={hook().enabled && !hook().delegationCurrent}>
                <p class="input-error m-0 wrap-anywhere max-w-[70ch] text-danger">
                  {t("settingsOps.monitoringNeedsAttentionError")}
                </p>
              </Show>
              <Show when={rotatingId() === hook().id}>
                <div class="input-confirmation my-3 py-3 border-y border-line-subtle [&>:not(:first-child)]:mt-2">
                  <h4
                    tabindex="-1"
                    class="m-0 wrap-anywhere text-sm font-medium"
                    ref={(element) => {
                      props.state.refs.rotationHeading = element;
                    }}
                  >
                    {t("settingsOps.monitoringRotateTitle", { name: hook().name })}
                  </h4>
                  <p class="m-0 wrap-anywhere max-w-[70ch]">
                    {t("settingsOps.monitoringRotateDesc")}
                  </p>
                  <div class="input-actions flex flex-wrap items-center justify-end gap-3">
                    <button
                      type="button"
                      class="workspace-action"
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
                      class="danger-button"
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
      </section>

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
                <p class="input-task m-0 wrap-anywhere max-w-[70ch] whitespace-pre-wrap">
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
                <p class="m-0 wrap-anywhere max-w-[70ch]">
                  {t("settingsOps.monitoringPayloadHelp1")}
                </p>
                <pre class="max-w-full my-1 mx-0 overflow-auto p-3 rounded-sm bg-input font-mono text-xs leading-[var(--leading-body)]">
                  <code>{payloadExample}</code>
                </pre>
                <p class="m-0 wrap-anywhere max-w-[70ch]">
                  {t("settingsOps.monitoringPayloadHelp2")}
                </p>
              </section>
            </div>
          )}
        </Show>
      </SettingsDialog>

      <section class="input-events mt-6" aria-label={t("settingsOps.monitoringRecentActivityAria")}>
        <header class="input-section-heading pb-2 border-b border-line-subtle">
          <h3 class="m-0 wrap-anywhere text-md font-semibold tracking-[-0.01em]">
            {t("settingsOps.monitoringRecentRequestsTitle")}
          </h3>
        </header>
        <Show when={!props.view().incidents.length}>
          <p class="input-help m-0 wrap-anywhere max-w-[70ch] text-ink-muted text-xs">
            {t("settingsOps.monitoringRecentRequestsEmpty")}
          </p>
        </Show>
        <For each={props.view().incidents} keyed={(event) => event.id}>
          {(event) => (
            <article
              class="input-event py-3 border-b border-line-subtle"
              id={`input-event-${event().id}`}
              tabindex="-1"
            >
              <div class="input-event-header grid grid-cols-[minmax(0,1fr)_auto_auto] gap-3 items-baseline @max-[600px]/workspace:grid-cols-[minmax(0,1fr)_auto] @max-[600px]/workspace:gap-2">
                <div>
                  <strong class="block font-medium">{event().title}</strong>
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
                    <p class="m-0 wrap-anywhere max-w-[70ch]">{event().reason}</p>
                  </Show>
                  <Show when={event().ticketId && props.onOpenTicket}>
                    <button
                      type="button"
                      class="workspace-action"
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
      </section>
    </>
  );
}
