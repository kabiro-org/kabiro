import type { JSX } from "@solidjs/web";
import { createContext, createSignal, For, Show, useContext } from "solid-js";
import { t } from "../../app/i18n/client";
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

export function useTicketSecondaryMenu(): TicketSecondaryMenuHost | null {
  return useContext(TicketSecondaryMenuContext);
}

const menuItemBaseClass =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent bg-none px-3 py-1.5 text-left font-[inherit] font-normal no-underline shadow-none backdrop-blur-none transition-[background-color,color] duration-150 ease-standard focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:min-h-[var(--touch-target)] [&>span:not([data-menu-chevron])]:min-w-0 [&>span:not([data-menu-chevron])]:flex-1 [&>span:not([data-menu-chevron])]:[overflow-wrap:anywhere]";
const menuItemClass = `${menuItemBaseClass} text-ink hover:not-disabled:bg-accent`;
const dangerMenuItemClass = `${menuItemBaseClass} danger-link text-danger hover:not-disabled:bg-danger-surface hover:not-disabled:text-danger`;
const pickerOptionClass = `${menuItemBaseClass} text-ink hover:not-disabled:bg-accent aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-river-deep`;
const menuGroupLabelClass =
  "ticket-menu-group-label select-none px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-ink-faint";
const menuSeparatorClass = "ticket-menu-separator mx-2 my-1 h-px border-0 bg-line-subtle";

function SecondaryMenuButton(props: {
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
    <button
      type="button"
      role="menuitem"
      class={`${props.danger ? dangerMenuItemClass : menuItemClass}${props.class ? ` ${props.class}` : ""}`}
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
  );
}

function SecondaryMenuSectionHeader(props: { label: string; divider?: boolean }) {
  return (
    <>
      <Show when={props.divider}>
        <hr class={menuSeparatorClass} />
      </Show>
      <div class={menuGroupLabelClass} role="presentation">
        {props.label}
      </div>
    </>
  );
}

function actionViewLabel(view: ActionView | undefined): string {
  if (view === "actions") return t("tickets.ticketActions");
  if (view === "people") return t("knowledge.inboxResponsible");
  if (view === "epic") return t("tickets.assignToEpic");
  if (view === "dependency") return t("tickets.addDependency");
  if (view === "request") return t("tickets.requestDetails");
  return t("tickets.diagnostics");
}

export function matchesSearchTerms(text: string, query: string): boolean {
  const lower = text.toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => lower.includes(term));
}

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
        disabled?: boolean | undefined;
        ariaDisabled?: boolean | undefined;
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
      if (!trigger) return;
      queueMicrotask(() => {
        if (searchInput?.isConnected) searchInput.focus({ preventScroll: true });
      });
    },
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
          ref={(element) => {
            searchInput = element;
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
        {(message) => (
          <p class="form-error mx-1 mb-1 text-xs" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <div class="ticket-picker-options grid max-h-[min(18rem,40vh)] gap-0.5 overflow-y-auto overscroll-contain">
        <Show when={!props.query.trim() ? props.emptyOption : undefined}>
          {(opt) => (
            <button
              type="button"
              class={pickerOptionClass}
              data-popover-option
              aria-pressed={opt().selected ? "true" : "false"}
              disabled={opt().disabled}
              aria-disabled={opt().ariaDisabled ? "true" : undefined}
              onClick={() => opt().onSelect()}
            >
              <span class="min-w-0 flex-1 truncate">{opt().label}</span>
              <Show when={opt().selected}>
                <Icon name="check" />
              </Show>
            </button>
          )}
        </Show>
        <For each={props.items} keyed={(item) => item.id}>
          {(item) => {
            const selected = () => props.isSelected?.(item()) ?? false;
            return (
              <button
                type="button"
                class={pickerOptionClass}
                data-popover-option
                aria-pressed={props.isSelected ? (selected() ? "true" : "false") : undefined}
                aria-busy={props.ariaBusy ? "true" : undefined}
                aria-disabled={props.ariaDisabled ? "true" : undefined}
                disabled={props.isDisabled?.(item())}
                onClick={() => props.onSelect(item())}
              >
                <span class="min-w-0 flex-1 truncate">{props.itemLabel(item())}</span>
                <Show when={selected()}>
                  <Icon name="check" />
                </Show>
              </button>
            );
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

function TicketSecondaryPicker(props: {
  view: "epic" | "dependency";
  query: string;
  onQuery(value: string): void;
  epics: readonly Epic[];
  epicID: string | null | undefined;
  pending: boolean;
  trashed: boolean;
  onAssignEpic(id: string | null): void;
  dependencies: readonly { id: string; title: string }[];
  dependenciesAdmitted: boolean;
  onAddDependency(id: string): Promise<boolean>;
  onFinish(): void;
}) {
  const [addingDependency, setAddingDependency] = createSignal(false);
  const [dependencyError, setDependencyError] = createSignal("");

  createChangeEffect(
    () => [props.view, props.query] as const,
    () => {
      setDependencyError("");
    },
  );

  async function addDependency(id: string) {
    if (addingDependency() || props.pending || props.trashed || props.dependenciesAdmitted) return;
    setAddingDependency(true);
    setDependencyError("");
    try {
      if (await props.onAddDependency(id)) {
        props.onFinish();
        return;
      }
      setDependencyError(t("knowledge.inboxChangeNotSaved"));
    } catch (cause) {
      setDependencyError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("knowledge.inboxChangeNotSaved"),
      );
    } finally {
      setAddingDependency(false);
    }
  }

  return (
    <Show
      when={props.view === "epic"}
      fallback={
        <SearchablePopoverPicker
          focusTrigger={props.view}
          query={props.query}
          onQuery={props.onQuery}
          helperText={t("tickets.dependencyPickerHelper")}
          searchAriaLabel={t("tickets.searchTicketsAria")}
          searchPlaceholder={t("tickets.searchTicketsPlaceholder")}
          error={dependencyError()}
          items={props.dependencies}
          itemLabel={(candidate) => candidate.title}
          ariaBusy={addingDependency()}
          isDisabled={() =>
            addingDependency() || props.pending || props.trashed || props.dependenciesAdmitted
          }
          onSelect={(candidate) => void addDependency(candidate.id)}
          emptyMessage={t("tickets.noMatchingTickets")}
          footer={
            <p class="ticket-picker-empty m-0 px-3 py-2 text-xs text-ink-muted">
              {t("tickets.depsAlreadyDependentHint")}
            </p>
          }
        />
      }
    >
      <SearchablePopoverPicker
        focusTrigger={props.view}
        query={props.query}
        onQuery={props.onQuery}
        helperText={t("tickets.epicPickerHelper")}
        searchAriaLabel={t("tickets.searchEpicsAria")}
        searchPlaceholder={t("tickets.searchEpicsPlaceholder")}
        emptyOption={{
          label: t("tickets.noEpic"),
          selected: !props.epicID,
          disabled: props.pending || props.trashed,
          onSelect: () => {
            if (props.epicID) props.onAssignEpic(null);
            props.onFinish();
          },
        }}
        items={props.epics}
        itemLabel={(candidate) => candidate.title}
        isSelected={(candidate) => props.epicID === candidate.id}
        isDisabled={() => props.pending || props.trashed}
        onSelect={(candidate) => {
          if (candidate.id !== props.epicID) props.onAssignEpic(candidate.id);
          props.onFinish();
        }}
        emptyMessage={t("tickets.noMatchingEpics")}
      />
    </Show>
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
  const [query, setQuery] = createSignal("");
  let contentElement: HTMLElement | undefined;
  const matches = (title: string) => matchesSearchTerms(title, query());
  const epics = () => props.epics.filter((candidate) => matches(candidate.title));
  const dependencies = () =>
    props.dependencies.candidates.filter((candidate) => matches(candidate.title));
  const gitURL = () =>
    props.canDevelop ? forgejoSsoURL(props.reviewSourceURL ?? props.pullRequestUrl) : undefined;
  const showBlockedBy = () =>
    !props.converted &&
    !props.dependencies.admitted &&
    !props.trashed &&
    props.dependencies.candidates.length > 0;
  const hasOrganize = () => Boolean(props.people || !props.converted);
  const showTechnical = () => Boolean(props.technicalAvailable && props.onTechnicalNotes);
  const showDiagnostics = () => Boolean(!props.converted && (props.failure || props.cleanupError));
  const hasContext = () =>
    Boolean(showTechnical() || props.historyAvailable || props.requestDetails || showDiagnostics());
  const showLocalAgent = () =>
    Boolean(props.canDevelop && props.onConnectLocalAgent && !props.trashed && !props.converted);
  const hasDeveloper = () => Boolean(showLocalAgent() || (!props.converted && gitURL()));
  const show = (next: ActionView) => {
    setQuery("");
    setView(next);
  };
  const close = () => setView(undefined);
  const menuHost: TicketSecondaryMenuHost = {
    activeView: view,
    openPeople: () => show("people"),
    back: () => show("actions"),
    close,
  };

  function handleMenuKeyDown(event: KeyboardEvent) {
    const current = view();
    if (!current) return;
    if (event.key === "Escape" && !event.defaultPrevented && current !== "actions") {
      event.preventDefault();
      event.stopPropagation();
      show("actions");
      queueMicrotask(() => {
        if (!contentElement?.isConnected) return;
        focusableMenuElements(contentElement, '[role="menuitem"]')[0]?.focus({
          preventScroll: true,
        });
      });
      return;
    }
    if (current === "actions") {
      navigatePopoverList(contentElement, '[role="menuitem"]', event);
      return;
    }
    if (current === "epic" || current === "dependency" || current === "people") {
      navigatePopoverList(contentElement, "[data-popover-option]", event, { allowFromInput: true });
    }
  }

  return (
    <div class="ticket-secondary-actions flex items-center gap-1">
      <Popover
        open={Boolean(view())}
        onOpenChange={(next) => {
          if (next) show("actions");
          else close();
        }}
      >
        <PopoverTrigger
          class="workspace-action workspace-menu-trigger"
          aria-label={t("tickets.ticketActions")}
          title={t("tickets.ticketActions")}
        >
          <Icon name="more" />
        </PopoverTrigger>
        <PopoverContent
          ref={(element) => {
            contentElement = element;
          }}
          class={`ticket-action-menu grid max-h-96 grid-cols-[minmax(0,1fr)] gap-0.5 rounded-menu p-1.5 font-sans text-sm font-normal leading-[var(--leading-body)] text-ink [&_svg]:size-4 [&_svg]:flex-none ${
            view() === "actions"
              ? "w-[min(17rem,calc(100vw-var(--space-12)))]"
              : "w-[min(21rem,calc(100vw-var(--space-12)))]"
          }`}
          align="end"
          aria-label={actionViewLabel(view())}
          onKeyDown={handleMenuKeyDown}
        >
          <TicketSecondaryMenuContext value={menuHost}>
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
                <span class="min-w-0 truncate">{actionViewLabel(view())}</span>
              </header>
            </Show>
            <Show when={view() === "actions"}>
              <For each={props.compactActions ?? []} keyed={(action) => action.id}>
                {(action) => (
                  <button
                    type="button"
                    role="menuitem"
                    class={`ticket-compact-action hidden min-h-[var(--control-height)] w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent bg-none py-1.5 pe-3 ps-[calc(var(--space-3)+var(--space-4)+var(--space-2))] text-left font-[inherit] font-normal text-ink no-underline shadow-none backdrop-blur-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 max-[760px]:flex pointer-coarse:min-h-[var(--touch-target)] [&>span]:min-w-0 [&>span]:flex-1 [&>span]:[overflow-wrap:anywhere]`}
                    disabled={action().disabled}
                    title={action().title}
                    onClick={() => {
                      close();
                      action().run();
                    }}
                  >
                    <span>{localizeTicketActionLabel(action().label)}</span>
                  </button>
                )}
              </For>
              <Show when={hasOrganize()}>
                <SecondaryMenuSectionHeader label={t("tickets.menuGroupOrganize")} />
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
              <Show when={!props.converted}>
                <SecondaryMenuButton
                  icon="epic"
                  label={t("tickets.assignToEpicMenu")}
                  disabled={props.pending || props.trashed}
                  chevron
                  onClick={() => show("epic")}
                />
              </Show>
              <Show when={showBlockedBy()}>
                <SecondaryMenuButton
                  icon="link"
                  label={t("tickets.addDependencyMenu")}
                  disabled={props.pending}
                  chevron
                  onClick={() => show("dependency")}
                />
              </Show>
              <Show when={hasContext()}>
                <SecondaryMenuSectionHeader
                  label={t("tickets.menuGroupContext")}
                  divider={hasOrganize()}
                />
                <Show when={showTechnical()}>
                  <SecondaryMenuButton
                    icon="file"
                    label={t("tickets.chapterTechnicalDesign")}
                    expanded={Boolean(props.technicalOpen)}
                    onClick={() => {
                      props.onTechnicalNotes?.();
                      close();
                    }}
                  />
                </Show>
                <Show when={props.historyAvailable}>
                  <SecondaryMenuButton
                    icon="history"
                    label={t("common.history")}
                    class="history-trigger cursor-pointer aria-expanded:bg-accent"
                    expanded={props.historyOpen}
                    onClick={() => {
                      props.onHistory();
                      close();
                    }}
                  />
                </Show>
                <Show when={props.requestDetails}>
                  <SecondaryMenuButton
                    icon="ticket"
                    label={t("tickets.requestDetails")}
                    chevron
                    onClick={() => show("request")}
                  />
                </Show>
                <Show when={showDiagnostics()}>
                  <SecondaryMenuButton
                    icon="info"
                    label={t("tickets.diagnostics")}
                    chevron
                    onClick={() => show("diagnostics")}
                  />
                </Show>
              </Show>
              <Show when={hasDeveloper()}>
                <SecondaryMenuSectionHeader
                  label={t("tickets.menuGroupDeveloper")}
                  divider={hasOrganize() || hasContext()}
                />
                <Show when={showLocalAgent()}>
                  <SecondaryMenuButton
                    icon="agent"
                    label={t("workspace.localAgentTitle")}
                    onClick={() => {
                      close();
                      props.onConnectLocalAgent?.();
                    }}
                  />
                </Show>
                <Show when={!props.converted ? gitURL() : undefined}>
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
              </Show>
              <Show when={!props.converted && !props.trashed}>
                <Show when={hasOrganize() || hasContext() || hasDeveloper()}>
                  <hr class={menuSeparatorClass} />
                </Show>
                <SecondaryMenuButton
                  icon="trash"
                  label={t("common.moveToTrash")}
                  danger
                  disabled={props.pending}
                  onClick={() => {
                    props.onTrash();
                    close();
                  }}
                />
              </Show>
            </Show>
            <Show when={view() === "request"}>
              <div class="ticket-request-details min-w-0 px-1 pb-1">{props.requestDetails}</div>
            </Show>
            <Show when={view() === "epic" || view() === "dependency"}>
              <TicketSecondaryPicker
                view={view() === "epic" ? "epic" : "dependency"}
                query={query()}
                onQuery={setQuery}
                epics={epics()}
                epicID={props.epicID}
                pending={props.pending}
                trashed={props.trashed}
                onAssignEpic={props.onAssignEpic}
                dependencies={dependencies()}
                dependenciesAdmitted={props.dependencies.admitted}
                onAddDependency={props.dependencies.onAdd}
                onFinish={close}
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
