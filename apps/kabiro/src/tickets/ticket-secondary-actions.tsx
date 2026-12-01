import { type JSX, Portal } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import { plainFailureMessage } from "../command-error";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { bindPopoverKeyboard } from "../popover-keyboard";
import type { Epic } from "../projects/contracts";
import { forgejoSsoURL } from "../source-review";
import { localizeTicketActionLabel, type TicketHeaderAction } from "./ticket-action-bar";
import type { TicketDependencyPickerProps } from "./ticket-dependencies";

type ActionView = "actions" | "epic" | "dependency" | "diagnostics" | "request";

const menuItemClass =
  "flex w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent bg-none px-3 py-1.5 text-left font-[inherit] no-underline shadow-none backdrop-blur-none hover:bg-accent hover:translate-none [&>span]:min-w-0 [&>span]:flex-1 [&>span]:[overflow-wrap:anywhere] [&>span+svg]:-rotate-90 [&>span+svg]:text-ink-muted";

export function TicketSecondaryActions(props: {
  epics: readonly Epic[];
  epicID: string | null | undefined;
  pending: boolean;
  pullRequestUrl: string | undefined;
  failure: string | undefined;
  cleanupError: string | undefined;
  canStop: boolean;
  onAssignEpic(id: string | null): void;
  onStop(): void;
  dependencies: TicketDependencyPickerProps;
  trashed: boolean;
  onTrash(): void;
  historyAvailable: boolean;
  historyOpen: boolean;
  onHistory(): void;
  technicalAvailable?: boolean | undefined;
  technicalOpen?: boolean | undefined;
  onTechnicalNotes?: (() => void) | undefined;
  converted: boolean;
  requestDetails?: JSX.Element;
  people?: JSX.Element;
  reviewSourceURL?: string | undefined;
  onReloadReview?: (() => void) | undefined;
  onRetryReview?: (() => void) | undefined;
  compactActions?: readonly TicketHeaderAction[];
}) {
  const [view, setView] = createSignal<ActionView | undefined>();
  const [query, setQuery] = createSignal("");
  let root: HTMLDivElement | undefined;
  let opener: HTMLButtonElement | undefined;
  let panel: HTMLDivElement | undefined;
  const panelID = `ticket-actions-${crypto.randomUUID()}`;
  const matches = (title: string) =>
    query()
      .toLocaleLowerCase()
      .trim()
      .split(/\s+/)
      .every((term) => title.toLocaleLowerCase().includes(term));
  const epics = () => props.epics.filter((candidate) => matches(candidate.title));
  const dependencies = () =>
    props.dependencies.candidates.filter((candidate) => matches(candidate.title));
  const gitURL = () => forgejoSsoURL(props.reviewSourceURL ?? props.pullRequestUrl);
  const show = (next: ActionView) => {
    setQuery("");
    setView(next);
  };
  const close = () => setView(undefined);
  const finish = () => {
    close();
    opener?.focus({ preventScroll: true });
  };
  createEffect(view, (shown) => {
    if (!shown) return;
    const position = () => {
      if (!opener || !panel) return;
      const anchor = opener.getBoundingClientRect();
      const above = Math.max(0, anchor.top - 12);
      const below = Math.max(0, innerHeight - anchor.bottom - 12);
      const width = panel.offsetWidth || 264;
      const height = Math.min(384, panel.scrollHeight || 240);
      const opensAbove = below < height && above > below;
      panel.dataset["placement"] = opensAbove ? "above" : "below";
      panel.style.maxHeight = `${Math.min(384, opensAbove ? above : below)}px`;
      // Anchor flush to the right edge of the three-dot button so the menu expands
      // cleanly downward-left without jumping or clipping off the right edge.
      const desiredLeft = anchor.right - width;
      panel.style.left = `${Math.max(8, Math.min(desiredLeft, innerWidth - width - 8))}px`;
      panel.style.top = `${opensAbove ? anchor.top - Math.min(height, above) - 4 : anchor.bottom + 4}px`;
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    const isInsideNestedPopover = (target: Node | null) => {
      if (!panel || !(target instanceof Node)) return false;
      for (const trigger of panel.querySelectorAll<HTMLElement>(
        '[aria-expanded="true"][aria-controls]',
      )) {
        const controlledID = trigger.getAttribute("aria-controls");
        const controlled = controlledID ? document.getElementById(controlledID) : null;
        if (controlled?.contains(target)) return true;
      }
      return target instanceof Element && Boolean(target.closest(".ticket-person-picker"));
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!root?.contains(target) && !panel?.contains(target) && !isInsideNestedPopover(target)) {
        close();
      }
    };
    const closeWhenFocusLeaves = () => {
      if (isInsideNestedPopover(document.activeElement)) return;
      close();
    };
    window.addEventListener("pointerdown", outside);
    const dispose = panel ? bindPopoverKeyboard(panel, opener, closeWhenFocusLeaves) : undefined;
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("pointerdown", outside);
      dispose?.();
    };
  });
  return (
    <div class="ticket-secondary-actions flex items-center gap-1" ref={root}>
      <button
        type="button"
        class="workspace-action workspace-menu-trigger"
        ref={opener}
        aria-label={t("tickets.ticketActions")}
        title={t("tickets.ticketActions")}
        aria-haspopup="menu"
        aria-expanded={view() ? "true" : "false"}
        aria-controls={panelID}
        onClick={() => (view() ? close() : show("actions"))}
      >
        <Icon name="more" />
      </button>
      <Show when={view()}>
        <Portal>
          {/* The portal sits outside the page landmarks; the region keeps the menu inside one. */}
          <section aria-label={t("tickets.ticketActionsMenuAria")}>
            {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: The role is menu or dialog by view. */}
            <div
              class="ticket-action-menu glass-menu fixed z-[var(--layer-menu)] grid max-h-96 w-[min(17rem,calc(100vw-var(--space-12)))] origin-top-right grid-cols-[minmax(0,1fr)] gap-1 overflow-auto overscroll-contain font-sans text-sm font-normal leading-[var(--leading-body)] text-ink data-[placement=above]:origin-bottom-right [&[role=dialog]]:w-[min(21rem,calc(100vw-var(--space-12)))] [&_svg]:size-4 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
              ref={panel}
              id={panelID}
              role={view() === "actions" ? "menu" : "dialog"}
              aria-label={
                view() === "actions"
                  ? t("tickets.ticketActions")
                  : view() === "epic"
                    ? t("tickets.assignToEpic")
                    : view() === "dependency"
                      ? t("tickets.addDependency")
                      : view() === "request"
                        ? t("tickets.requestDetails")
                        : t("tickets.diagnostics")
              }
            >
              <Show when={view() === "actions"}>
                <div class="ticket-menu-people-row mb-0.5 border-b border-line-subtle pb-1 empty:hidden [&:not(:has(button,p))]:hidden [&_.ticket-attention-controls]:w-full [&_.ticket-attention-controls]:justify-start [&_.ticket-people]:w-full [&_.ticket-people]:justify-start [&_.ticket-person-trigger]:w-full [&_.ticket-person-trigger]:max-w-none [&_.ticket-person-trigger]:justify-start [&_.ticket-person-trigger]:gap-2 [&_.ticket-person-trigger]:rounded-menu-item [&_.ticket-person-trigger]:px-3 [&_.ticket-person-trigger]:py-1.5 [&_.ticket-person-trigger]:text-sm [&_.ticket-person-trigger]:font-normal [&_.ticket-person-trigger]:text-ink [&_.ticket-person-trigger:hover:not(:disabled):not([aria-disabled='true'])]:bg-accent [&_.ticket-person-trigger:hover:not(:disabled):not([aria-disabled='true'])]:text-ink [&_.ticket-person-trigger[aria-expanded='true']]:bg-accent [&_.ticket-person-trigger[aria-expanded='true']]:text-ink">
                  {props.people}
                </div>
                <For each={props.compactActions ?? []} keyed={(action) => action.id}>
                  {(action) => (
                    <button
                      type="button"
                      role="menuitem"
                      class={`quiet-button ticket-compact-action hidden w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent bg-none py-1.5 pe-3 ps-[calc(var(--space-3)+var(--space-4)+var(--space-2))] text-left font-[inherit] no-underline shadow-none backdrop-blur-none hover:bg-accent hover:translate-none max-[760px]:flex [&>span]:min-w-0 [&>span]:flex-1 [&>span]:[overflow-wrap:anywhere]`}
                      disabled={action().disabled}
                      title={action().title}
                      onClick={() => {
                        finish();
                        action().run();
                      }}
                    >
                      <span>{localizeTicketActionLabel(action().label)}</span>
                    </button>
                  )}
                </For>
                <Show when={props.onReloadReview}>
                  <button
                    type="button"
                    role="menuitem"
                    class={`quiet-button ${menuItemClass}`}
                    onClick={() => {
                      finish();
                      props.onReloadReview?.();
                    }}
                  >
                    <Icon name="history" />
                    <span>{t("tickets.reloadReview")}</span>
                  </button>
                </Show>
                <Show when={props.onRetryReview}>
                  <button
                    type="button"
                    role="menuitem"
                    class={`quiet-button ${menuItemClass}`}
                    disabled={props.pending}
                    onClick={() => {
                      finish();
                      props.onRetryReview?.();
                    }}
                  >
                    <Icon name="agent" />
                    <span>{t("tickets.retryAutoReview")}</span>
                  </button>
                </Show>
                <Show when={props.requestDetails}>
                  <button
                    type="button"
                    role="menuitem"
                    class={`quiet-button ${menuItemClass}`}
                    onClick={() => show("request")}
                  >
                    <Icon name="ticket" />
                    <span>{t("tickets.requestDetails")}</span>
                  </button>
                </Show>
                <Show when={props.technicalAvailable && props.onTechnicalNotes}>
                  <button
                    type="button"
                    role="menuitem"
                    class={`quiet-button ${menuItemClass}`}
                    aria-expanded={props.technicalOpen ? "true" : "false"}
                    onClick={() => {
                      props.onTechnicalNotes?.();
                      close();
                    }}
                  >
                    <Icon name="file" />
                    <span>{t("tickets.technicalNotes")}</span>
                  </button>
                </Show>
                <Show when={props.historyAvailable}>
                  <button
                    type="button"
                    role="menuitem"
                    class={`quiet-button history-trigger cursor-pointer ${menuItemClass} text-ink-muted focus-visible:bg-code focus-visible:text-ink aria-expanded:bg-code aria-expanded:text-ink`}
                    aria-expanded={props.historyOpen ? "true" : "false"}
                    onClick={() => {
                      props.onHistory();
                      close();
                    }}
                  >
                    <Icon name="history" />
                    <span>{t("tickets.history")}</span>
                  </button>
                </Show>
                <Show when={!props.converted}>
                  <button
                    type="button"
                    role="menuitem"
                    class={`quiet-button ${menuItemClass}`}
                    disabled={props.pending || props.trashed}
                    onClick={() => show("epic")}
                  >
                    <Icon name="epic" />
                    <span>{t("tickets.assignToEpicMenu")}</span>
                    <Icon name="chevron" />
                  </button>
                  <Show when={!props.trashed && props.dependencies.candidates.length}>
                    <button
                      type="button"
                      role="menuitem"
                      class={`quiet-button ${menuItemClass}`}
                      disabled={props.pending || props.dependencies.admitted}
                      onClick={() => show("dependency")}
                    >
                      <Icon name="link" />
                      <span>
                        {props.dependencies.admitted
                          ? t("tickets.depsFixedOnceStarted")
                          : t("tickets.addDependencyMenu")}
                      </span>
                      <Show when={!props.dependencies.admitted}>
                        <Icon name="chevron" />
                      </Show>
                    </button>
                  </Show>
                  <Show when={gitURL()}>
                    {(href) => (
                      <a
                        role="menuitem"
                        class={`${menuItemClass} text-ink pointer-coarse:inline-flex pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center`}
                        href={href()}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <Icon name="external" />
                        <span>{t("tickets.openInGit")}</span>
                      </a>
                    )}
                  </Show>
                  <Show when={props.canStop}>
                    <button
                      type="button"
                      role="menuitem"
                      class={`quiet-button ${menuItemClass}`}
                      disabled={props.pending}
                      onClick={() => {
                        props.onStop();
                        finish();
                      }}
                    >
                      <Icon name="stop" />
                      <span>{t("tickets.stopImplementation")}</span>
                    </button>
                  </Show>
                  <Show when={props.failure || props.cleanupError}>
                    <button
                      type="button"
                      role="menuitem"
                      class={`quiet-button ${menuItemClass}`}
                      onClick={() => show("diagnostics")}
                    >
                      <Icon name="settings" />
                      <span>{t("tickets.diagnostics")}</span>
                    </button>
                  </Show>
                  <Show when={!props.trashed}>
                    <hr class="ticket-menu-separator mx-2 my-1 h-px border-0 bg-line-subtle" />
                    <button
                      type="button"
                      role="menuitem"
                      class={`danger-link ${menuItemClass}`}
                      disabled={props.pending}
                      onClick={() => {
                        props.onTrash();
                        finish();
                      }}
                    >
                      <Icon name="trash" />
                      <span>{t("tickets.moveToTrash")}</span>
                    </button>
                  </Show>
                </Show>
              </Show>
              <Show when={view() !== "actions"}>
                <header class="ticket-picker-header flex min-w-0 items-center gap-2 px-2 py-1 font-medium [&_svg]:rotate-90">
                  <button
                    type="button"
                    class="bare-icon"
                    aria-label={t("tickets.backToTicketActions")}
                    onClick={() => show("actions")}
                  >
                    <Icon name="chevron" />
                  </button>
                  <span>
                    {view() === "epic"
                      ? t("tickets.assignToEpic")
                      : view() === "dependency"
                        ? t("tickets.addDependency")
                        : view() === "request"
                          ? t("tickets.requestDetails")
                          : t("tickets.diagnostics")}
                  </span>
                </header>
                <Show when={view() === "request"}>{props.requestDetails}</Show>
                <Show when={view() === "epic" || view() === "dependency"}>
                  <div class="ticket-picker-search mx-1 mb-1 flex min-w-0 items-center gap-2 rounded-menu-item border border-line-subtle px-2 py-1 text-ink-muted focus-within:border-focus">
                    <Icon name="search" />
                    <input
                      type="search"
                      class="min-h-0 min-w-0 rounded-none border-0 bg-transparent px-0 py-1 [font:inherit] shadow-none outline-none"
                      aria-label={
                        view() === "epic"
                          ? t("tickets.searchEpicsAria")
                          : t("tickets.searchTicketsAria")
                      }
                      placeholder={
                        view() === "epic"
                          ? t("tickets.searchEpicsPlaceholder")
                          : t("tickets.searchTicketsPlaceholder")
                      }
                      value={query()}
                      onInput={(event) => setQuery(event.currentTarget.value)}
                    />
                  </div>
                  <div class="ticket-picker-options max-h-[min(18rem,40vh)] overflow-y-auto overscroll-contain">
                    <Show when={view() === "epic"}>
                      <Show when={!query().trim()}>
                        <button
                          type="button"
                          class={`quiet-button ${menuItemClass} aria-pressed:bg-accent aria-pressed:translate-none`}
                          data-popover-option
                          aria-pressed={!props.epicID ? "true" : "false"}
                          disabled={props.pending || props.trashed}
                          onClick={() => {
                            props.onAssignEpic(null);
                            finish();
                          }}
                        >
                          <span>{t("tickets.noEpic")}</span>
                          <Show when={!props.epicID}>
                            <Icon name="check" />
                          </Show>
                        </button>
                      </Show>
                      <For each={epics()}>
                        {(candidate) => (
                          <button
                            type="button"
                            class={`quiet-button ${menuItemClass} aria-pressed:bg-accent aria-pressed:translate-none`}
                            data-popover-option
                            aria-pressed={props.epicID === candidate.id ? "true" : "false"}
                            disabled={props.pending || props.trashed}
                            onClick={() => {
                              props.onAssignEpic(candidate.id);
                              finish();
                            }}
                          >
                            <span>{candidate.title}</span>
                            <Show when={props.epicID === candidate.id}>
                              <Icon name="check" />
                            </Show>
                          </button>
                        )}
                      </For>
                      <Show when={query().trim() && !epics().length}>
                        <p class="ticket-picker-empty m-0 p-3 text-ink-muted">
                          {t("tickets.noMatchingEpics")}
                        </p>
                      </Show>
                    </Show>
                    <Show when={view() === "dependency"}>
                      <For each={dependencies()}>
                        {(candidate) => (
                          <button
                            type="button"
                            class={`quiet-button ${menuItemClass} aria-pressed:bg-accent aria-pressed:translate-none`}
                            data-popover-option
                            disabled={props.pending || props.trashed || props.dependencies.admitted}
                            onClick={async () => {
                              if (await props.dependencies.onAdd(candidate.id)) finish();
                            }}
                          >
                            <span>{candidate.title}</span>
                          </button>
                        )}
                      </For>
                      <Show when={!dependencies().length}>
                        <p class="ticket-picker-empty m-0 p-3 text-ink-muted">
                          {t("tickets.noMatchingTickets")}
                        </p>
                      </Show>
                      <p class="ticket-picker-empty m-0 p-3 text-ink-muted">
                        {t("tickets.depsAlreadyDependentHint")}
                      </p>
                    </Show>
                  </div>
                </Show>
                <Show when={view() === "diagnostics"}>
                  <div class="ticket-diagnostics m-0 p-3 text-ink-muted [&_p]:m-0 [&_p]:[overflow-wrap:anywhere]">
                    <Show when={props.failure}>
                      <p>{plainFailureMessage(props.failure ?? "")}</p>
                    </Show>
                    <Show when={props.cleanupError}>
                      <p>
                        {t("tickets.diagnosticsResourceCleanup", { error: props.cleanupError })}
                      </p>
                    </Show>
                  </div>
                </Show>
              </Show>
            </div>
          </section>
        </Portal>
      </Show>
    </div>
  );
}
