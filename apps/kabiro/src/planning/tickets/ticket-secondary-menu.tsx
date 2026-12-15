import type { JSX } from "@solidjs/web";
import { createContext, createSignal, For, Show, useContext } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import {
  focusableMenuElements,
  navigatePopoverList,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../app/ui/popover";
import { localizeTicketActionLabel, type TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import { plainErrorMessage, plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import type { Epic } from "../projects/contracts";
import type { TicketDependencyPickerProps } from "./ticket-workspace-types";

type ActionView = "actions" | "people" | "epic" | "dependency" | "diagnostics" | "request";
type TicketSecondaryMenuHost = {
  activeView: () => ActionView | undefined;
  openPeople: () => void;
  back: () => void;
  close: () => void;
};

const TicketSecondaryMenuContext = createContext<TicketSecondaryMenuHost | null>(null);
export const useTicketSecondaryMenu = (): TicketSecondaryMenuHost | null =>
  useContext(TicketSecondaryMenuContext);

const baseItem =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent bg-none px-3 py-1.5 text-left font-[inherit] font-normal no-underline shadow-none backdrop-blur-none transition-[background-color,color] duration-150 ease-standard focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:min-h-[var(--touch-target)] [&>span:not([data-menu-chevron])]:min-w-0 [&>span:not([data-menu-chevron])]:flex-1 [&>span:not([data-menu-chevron])]:[overflow-wrap:anywhere]";
const menuItemClass = `${baseItem} text-ink hover:not-disabled:bg-accent`;
const dangerItemClass = `${baseItem} danger-link text-danger hover:not-disabled:bg-danger-surface hover:not-disabled:text-danger`;
const pickerOptionClass = `${baseItem} text-ink hover:not-disabled:bg-accent aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-river-deep`;
const groupLabelClass =
  "ticket-menu-group-label select-none px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-ink-faint";
const separatorClass = "ticket-menu-separator mx-2 my-1 h-px border-0 bg-line-subtle";

function MenuGroup(props: {
  when?: unknown;
  sep?: unknown;
  label: TranslationKey;
  children: JSX.Element;
}) {
  return (
    <Show when={props.when ?? true}>
      <Show when={props.sep}>
        <hr class={separatorClass} />
      </Show>
      <div class={groupLabelClass} role="presentation">
        {t(props.label)}
      </div>
      {props.children}
    </Show>
  );
}

const ACTION_VIEW_KEYS: Record<ActionView, TranslationKey> = {
  actions: "tickets.ticketActions",
  people: "knowledge.inboxResponsible",
  epic: "tickets.assignToEpic",
  dependency: "tickets.addDependency",
  request: "tickets.requestDetails",
  diagnostics: "tickets.diagnostics",
};

function MenuBtn(props: {
  when?: unknown;
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  class?: string;
  danger?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  chevron?: boolean;
  onClick: () => void;
}) {
  return (
    <Show when={props.when ?? true}>
      <button
        type="button"
        role="menuitem"
        class={`${props.danger ? dangerItemClass : menuItemClass}${props.class ? ` ${props.class}` : ""}`}
        aria-expanded={props.expanded === undefined ? undefined : props.expanded ? "true" : "false"}
        disabled={props.disabled}
        onClick={props.onClick}
      >
        <Icon name={props.icon} />
        <span>{props.label}</span>
        <Show when={props.chevron}>
          <span
            data-menu-chevron
            class="inline-flex flex-none items-center -rotate-90 text-ink-muted"
            aria-hidden="true"
          >
            <Icon name="chevron" />
          </span>
        </Show>
      </button>
    </Show>
  );
}

export const matchesSearchTerms = (text: string, query: string): boolean => {
  const lower = text.toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => lower.includes(term));
};

export function SearchablePopoverPicker<T extends { readonly id: string }>(props: {
  focusTrigger: unknown;
  query: string;
  onQuery(value: string): void;
  searchAriaLabel: string;
  searchPlaceholder: string;
  helperText?: string | undefined;
  error?: string | undefined;
  ariaLabel?: string | undefined;
  emptyOption?:
    | {
        label: string;
        selected: boolean;
        disabled?: boolean;
        ariaDisabled?: boolean;
        onSelect(): void;
      }
    | undefined;
  items: readonly T[];
  itemLabel: (item: T) => string;
  isSelected?: ((item: T) => boolean) | undefined;
  isDisabled?: ((item: T) => boolean) | undefined;
  ariaDisabled?: boolean | undefined;
  ariaBusy?: boolean | undefined;
  onSelect: (item: T) => void;
  emptyMessage: string;
  footer?: JSX.Element | undefined;
}) {
  let searchInput: HTMLInputElement | undefined;
  createChangeEffect(
    () => props.focusTrigger,
    (trigger) => {
      if (trigger)
        queueMicrotask(() => {
          if (searchInput?.isConnected) searchInput.focus({ preventScroll: true });
        });
    },
  );
  const optBtn = (o: {
    label: string;
    selected?: boolean | undefined;
    pressed?: boolean | undefined;
    disabled?: boolean | undefined;
    ariaDisabled?: boolean | undefined;
    ariaBusy?: boolean | undefined;
    onClick: () => void;
  }) => (
    <button
      type="button"
      class={pickerOptionClass}
      data-popover-option
      aria-pressed={o.pressed === undefined ? undefined : o.pressed ? "true" : "false"}
      aria-busy={o.ariaBusy ? "true" : undefined}
      aria-disabled={o.ariaDisabled ? "true" : undefined}
      disabled={o.disabled}
      onClick={o.onClick}
    >
      <span class="min-w-0 flex-1 truncate">{o.label}</span>
      <Show when={o.selected}>
        <Icon name="check" />
      </Show>
    </button>
  );
  return (
    <fieldset
      class="ticket-person-picker-body m-0 grid min-w-0 gap-1 border-0 p-0"
      aria-label={props.ariaLabel}
    >
      <Show when={props.helperText}>
        {(text) => <p class="m-0 px-3 pb-1 text-xs leading-[1.4] text-ink-muted">{text()}</p>}
      </Show>
      <div class="ticket-picker-search mx-1 mb-1 flex min-w-0 items-center gap-2 rounded-menu-item border border-line-subtle bg-input px-2.5 py-1 text-ink-muted focus-within:border-focus [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted">
        <Icon name="search" />
        <Input
          ref={(el) => {
            searchInput = el;
          }}
          type="search"
          class="min-h-0 w-full min-w-0 rounded-none border-0 bg-transparent px-0 py-1 [font:inherit] shadow-none outline-none pointer-coarse:min-h-11 pointer-coarse:text-lg"
          aria-label={props.searchAriaLabel}
          placeholder={props.searchPlaceholder}
          value={props.query}
          onValueChange={props.onQuery}
        />
      </div>
      <Show when={props.error}>
        {(msg) => (
          <p class="form-error mx-1 mb-1 text-xs" role="alert">
            {msg()}
          </p>
        )}
      </Show>
      <div class="ticket-picker-options grid max-h-[min(18rem,40vh)] gap-0.5 overflow-y-auto overscroll-contain">
        <Show when={!props.query.trim() ? props.emptyOption : undefined}>
          {(opt) => optBtn({ ...opt(), pressed: opt().selected, onClick: () => opt().onSelect() })}
        </Show>
        <For each={props.items} keyed={(item) => item.id}>
          {(item) => {
            const selected = () => props.isSelected?.(item()) ?? false;
            return optBtn({
              label: props.itemLabel(item()),
              selected: selected(),
              pressed: props.isSelected ? selected() : undefined,
              disabled: props.isDisabled?.(item()),
              ariaDisabled: props.ariaDisabled,
              ariaBusy: props.ariaBusy,
              onClick: () => props.onSelect(item()),
            });
          }}
        </For>
        <Show when={!props.items.length}>
          <p class="ticket-picker-empty m-0 px-3 py-2 text-xs text-ink-muted" role="status">
            {props.emptyMessage}
          </p>
        </Show>
      </div>
      {props.footer}
    </fieldset>
  );
}

export function TicketSecondaryActions(props: {
  epics: readonly Epic[];
  epicID: string | null | undefined;
  pending: boolean;
  canDevelop?: boolean | undefined;
  pullRequestUrl: string | undefined;
  failure: string | undefined;
  cleanupError: string | undefined;
  onAssignEpic(id: string | null): void;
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
  onConnectLocalAgent?: (() => void) | undefined;
  compactActions?: readonly TicketHeaderAction[];
}) {
  const [view, setView] = createSignal<ActionView | undefined>();
  const [query, setQuery] = createSignal(() => {
    view();
    return "";
  });
  const [addingDep, setAddingDep] = createSignal(false);
  const [depError, setDepError] = createSignal(() => {
    view();
    query();
    return "";
  });
  let contentEl: HTMLElement | undefined;

  const show = (next: ActionView) => {
    setQuery("");
    setView(next);
  };
  const isEpic = () => view() === "epic";
  const close = () => setView(undefined);
  const runAndClose = (fn?: () => void) => () => {
    fn?.();
    close();
  };
  const gitURL = () =>
    props.canDevelop && !props.converted
      ? forgejoSsoURL(props.reviewSourceURL ?? props.pullRequestUrl)
      : undefined;
  const hasOrganize = () => Boolean(props.people || !props.converted);
  const showDiag = () => Boolean(!props.converted && (props.failure || props.cleanupError));
  const hasContext = () =>
    Boolean(
      (props.technicalAvailable && props.onTechnicalNotes) ||
        props.historyAvailable ||
        props.requestDetails ||
        showDiag(),
    );
  const showAgent = () =>
    Boolean(props.canDevelop && props.onConnectLocalAgent && !props.trashed && !props.converted);
  const hasDev = () => Boolean(showAgent() || gitURL());

  async function addDependency(id: string) {
    if (addingDep() || props.pending || props.trashed || props.dependencies.admitted) return;
    setAddingDep(true);
    setDepError("");
    try {
      if (await props.dependencies.onAdd(id)) return close();
      setDepError(t("knowledge.inboxChangeNotSaved"));
    } catch (cause) {
      setDepError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("knowledge.inboxChangeNotSaved"),
      );
    } finally {
      setAddingDep(false);
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    const cur = view();
    if (!cur) return;
    if (event.key === "Escape" && !event.defaultPrevented && cur !== "actions") {
      event.preventDefault();
      event.stopPropagation();
      show("actions");
      queueMicrotask(() => {
        if (contentEl?.isConnected)
          focusableMenuElements(contentEl, '[role="menuitem"]')[0]?.focus({ preventScroll: true });
      });
      return;
    }
    if (cur === "actions") navigatePopoverList(contentEl, '[role="menuitem"]', event);
    else if (cur === "epic" || cur === "dependency" || cur === "people")
      navigatePopoverList(contentEl, "[data-popover-option]", event, { allowFromInput: true });
  }

  return (
    <div class="ticket-secondary-actions flex items-center gap-1">
      <Popover open={Boolean(view())} onOpenChange={(next) => (next ? show("actions") : close())}>
        <PopoverTrigger
          class="workspace-action workspace-menu-trigger"
          aria-label={t("tickets.ticketActions")}
          title={t("tickets.ticketActions")}
        >
          <Icon name="more" />
        </PopoverTrigger>
        <PopoverContent
          ref={(el) => {
            contentEl = el;
          }}
          class={`ticket-action-menu grid max-h-96 grid-cols-[minmax(0,1fr)] gap-0.5 rounded-menu p-1.5 font-sans text-sm font-normal leading-[var(--leading-body)] text-ink [&_svg]:size-4 [&_svg]:flex-none ${
            view() === "actions"
              ? "w-[min(17rem,calc(100vw-var(--space-12)))]"
              : "w-[min(21rem,calc(100vw-var(--space-12)))]"
          }`}
          align="end"
          aria-label={t(ACTION_VIEW_KEYS[view() ?? "diagnostics"])}
          onKeyDown={onKeyDown}
        >
          <TicketSecondaryMenuContext
            value={{
              activeView: view,
              openPeople: () => show("people"),
              back: () => show("actions"),
              close,
            }}
          >
            <Show when={view() !== "actions"}>
              <header class="ticket-picker-header flex min-w-0 items-center gap-2 px-1.5 py-1 font-medium">
                <button
                  type="button"
                  class="bare-icon border-0 bg-transparent text-ink-muted shadow-none hover:bg-accent hover:text-ink [&_svg]:rotate-90"
                  aria-label={t("tickets.backToTicketActions")}
                  onClick={() => show("actions")}
                >
                  <Icon name="chevron" />
                </button>
                <span class="min-w-0 truncate">{t(ACTION_VIEW_KEYS[view() ?? "diagnostics"])}</span>
              </header>
            </Show>
            <Show when={view() === "actions"}>
              <For each={props.compactActions ?? []} keyed={(a) => a.id}>
                {(action) => (
                  <button
                    type="button"
                    role="menuitem"
                    class="ticket-compact-action hidden min-h-[var(--control-height)] w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent bg-none py-1.5 pe-3 ps-[calc(var(--space-3)+var(--space-4)+var(--space-2))] text-left font-[inherit] font-normal text-ink no-underline shadow-none backdrop-blur-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 max-[760px]:flex pointer-coarse:min-h-[var(--touch-target)] [&>span]:min-w-0 [&>span]:flex-1 [&>span]:[overflow-wrap:anywhere]"
                    disabled={action().disabled}
                    title={action().title}
                    onClick={runAndClose(() => action().run())}
                  >
                    <span>{localizeTicketActionLabel(action().label)}</span>
                  </button>
                )}
              </For>
              <Show when={hasOrganize()}>
                <div class={groupLabelClass} role="presentation">
                  {t("tickets.menuGroupOrganize")}
                </div>
              </Show>
            </Show>
            <div
              hidden={view() !== "actions" && view() !== "people"}
              class={
                view() === "actions"
                  ? "ticket-menu-people-row empty:hidden [&:not(:has(button,p))]:hidden"
                  : "ticket-menu-people-panel min-w-0"
              }
            >
              {props.people}
            </div>
            <Show when={view() === "actions"}>
              <MenuBtn
                when={!props.converted}
                icon="epic"
                label={t("tickets.assignToEpicMenu")}
                disabled={props.pending || props.trashed}
                chevron
                onClick={() => show("epic")}
              />
              <MenuBtn
                when={
                  !props.converted &&
                  !props.dependencies.admitted &&
                  !props.trashed &&
                  props.dependencies.candidates.length > 0
                }
                icon="link"
                label={t("tickets.addDependencyMenu")}
                disabled={props.pending}
                chevron
                onClick={() => show("dependency")}
              />
              <MenuGroup when={hasContext()} sep={hasOrganize()} label="tickets.menuGroupContext">
                <MenuBtn
                  when={props.technicalAvailable && props.onTechnicalNotes}
                  icon="file"
                  label={t("tickets.chapterTechnicalDesign")}
                  expanded={Boolean(props.technicalOpen)}
                  onClick={runAndClose(props.onTechnicalNotes)}
                />
                <MenuBtn
                  when={props.historyAvailable}
                  icon="history"
                  label={t("common.history")}
                  class="history-trigger cursor-pointer aria-expanded:bg-accent"
                  expanded={props.historyOpen}
                  onClick={runAndClose(props.onHistory)}
                />
                <MenuBtn
                  when={props.requestDetails}
                  icon="ticket"
                  label={t("tickets.requestDetails")}
                  chevron
                  onClick={() => show("request")}
                />
                <MenuBtn
                  when={showDiag()}
                  icon="info"
                  label={t("tickets.diagnostics")}
                  chevron
                  onClick={() => show("diagnostics")}
                />
              </MenuGroup>
              <MenuGroup
                when={hasDev()}
                sep={hasOrganize() || hasContext()}
                label="tickets.menuGroupDeveloper"
              >
                <MenuBtn
                  when={showAgent()}
                  icon="agent"
                  label={t("workspace.localAgentTitle")}
                  onClick={runAndClose(props.onConnectLocalAgent)}
                />
                <Show when={gitURL()}>
                  {(href) => (
                    <a
                      role="menuitem"
                      class={menuItemClass}
                      href={href()}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <Icon name="external" />
                      <span>{t("tickets.openInGit")}</span>
                    </a>
                  )}
                </Show>
              </MenuGroup>
              <Show when={!props.converted && !props.trashed}>
                <Show when={hasOrganize() || hasContext() || hasDev()}>
                  <hr class={separatorClass} />
                </Show>
                <MenuBtn
                  icon="trash"
                  label={t("common.moveToTrash")}
                  danger
                  disabled={props.pending}
                  onClick={runAndClose(props.onTrash)}
                />
              </Show>
            </Show>
            <Show when={view() === "request"}>
              <div class="ticket-request-details min-w-0 px-1 pb-1">{props.requestDetails}</div>
            </Show>
            <Show when={isEpic() || view() === "dependency"}>
              <SearchablePopoverPicker
                focusTrigger={view()}
                query={query()}
                onQuery={setQuery}
                helperText={t(
                  isEpic() ? "tickets.epicPickerHelper" : "tickets.dependencyPickerHelper",
                )}
                searchAriaLabel={t(
                  isEpic() ? "tickets.searchEpicsAria" : "tickets.searchTicketsAria",
                )}
                searchPlaceholder={t(
                  isEpic() ? "tickets.searchEpicsPlaceholder" : "tickets.searchTicketsPlaceholder",
                )}
                error={isEpic() ? undefined : depError()}
                emptyOption={
                  isEpic()
                    ? {
                        label: t("tickets.noEpic"),
                        selected: !props.epicID,
                        disabled: props.pending || props.trashed,
                        onSelect: runAndClose(() => props.epicID && props.onAssignEpic(null)),
                      }
                    : undefined
                }
                items={(isEpic() ? props.epics : props.dependencies.candidates).filter((c) =>
                  matchesSearchTerms(c.title, query()),
                )}
                itemLabel={(c) => c.title}
                isSelected={isEpic() ? (c) => props.epicID === c.id : undefined}
                ariaBusy={isEpic() ? undefined : addingDep()}
                isDisabled={() =>
                  props.pending ||
                  props.trashed ||
                  (!isEpic() && (addingDep() || props.dependencies.admitted))
                }
                onSelect={(c) => {
                  if (isEpic()) {
                    if (c.id !== props.epicID) props.onAssignEpic(c.id);
                    close();
                  } else void addDependency(c.id);
                }}
                emptyMessage={t(isEpic() ? "tickets.noMatchingEpics" : "tickets.noMatchingTickets")}
                footer={
                  isEpic() ? undefined : (
                    <p class="ticket-picker-empty m-0 px-3 py-2 text-xs text-ink-muted">
                      {t("tickets.depsAlreadyDependentHint")}
                    </p>
                  )
                }
              />
            </Show>
            <Show when={view() === "diagnostics"}>
              <div class="ticket-diagnostics m-0 p-3 text-ink-muted [&_p]:m-0 [&_p]:[overflow-wrap:anywhere]">
                <Show when={props.failure}>
                  <p>{plainFailureMessage(props.failure ?? "")}</p>
                </Show>
                <Show when={props.cleanupError}>
                  <p>{t("tickets.diagnosticsResourceCleanup", { error: props.cleanupError })}</p>
                </Show>
              </div>
            </Show>
          </TicketSecondaryMenuContext>
        </PopoverContent>
      </Popover>
    </div>
  );
}
