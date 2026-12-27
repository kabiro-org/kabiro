import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import {
  resolveLocalConnectContext,
  type TicketDetail,
  useDesktopShell,
} from "../../app/desktop/desktop-space-state";
import { t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "../../app/ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { openLocalConnect } from "../../coding/workspace/client";
import { plainErrorMessage, plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL, sourceReviewURL } from "../../shared/source-review";
import type { TicketActionId, TicketHeaderAction } from "./ticket-section-state";

const PICKER_OPT =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent px-3 py-1.5 text-left text-ink hover:not-disabled:bg-accent aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-river-deep disabled:opacity-45";
const DISCLOSURE =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-sm font-medium text-ink hover:bg-accent [&_svg]:size-3.5 [&_svg]:flex-none";

export const matchesSearchTerms = (text: string, query: string): boolean => {
  const lower = text.toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => lower.includes(term));
};

const PickerRow = (props: {
  label: string;
  selected?: boolean | undefined;
  ariaDisabled?: boolean | undefined;
  disabled?: boolean | undefined;
  onClick(): void;
}) => (
  <button
    type="button"
    class={PICKER_OPT}
    data-popover-option
    aria-pressed={props.selected === undefined ? undefined : props.selected ? "true" : "false"}
    aria-disabled={props.ariaDisabled ? "true" : undefined}
    disabled={props.disabled}
    onClick={() => props.onClick()}
  >
    <span class="min-w-0 flex-1 truncate">{props.label}</span>
    <Show when={props.selected}>
      <Icon name="check" />
    </Show>
  </button>
);

export function SearchablePopoverPicker<T extends { readonly id: string }>(props: {
  query: string;
  onQuery(value: string): void;
  searchAriaLabel: string;
  searchPlaceholder: string;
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
  onSelect: (item: T) => void;
  emptyMessage: string;
  footer?: JSX.Element | undefined;
}) {
  return (
    <fieldset
      class="ticket-person-picker-body m-0 grid min-w-0 gap-1 border-0 p-0"
      aria-label={props.ariaLabel}
    >
      <div class="ticket-picker-search mx-1 mb-1 flex min-w-0 items-center gap-2 rounded-menu-item border border-line-subtle bg-input px-2.5 py-1 text-ink-muted focus-within:border-focus [&_svg]:size-3.5">
        <Icon name="search" />
        <Input
          ref={(el) => queueMicrotask(() => el.isConnected && el.focus({ preventScroll: true }))}
          type="search"
          class="min-h-0 w-full min-w-0 border-0 bg-transparent px-0 py-1 shadow-none outline-none"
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
      <div class="ticket-picker-options grid max-h-[min(18rem,40vh)] gap-0.5 overflow-y-auto">
        <Show when={!props.query.trim() ? props.emptyOption : undefined}>
          {(opt) => <PickerRow {...opt()} onClick={() => opt().onSelect()} />}
        </Show>
        <For each={props.items} keyed={(item) => item.id}>
          {(item) => (
            <PickerRow
              label={props.itemLabel(item())}
              selected={props.isSelected?.(item())}
              ariaDisabled={props.ariaDisabled}
              disabled={props.isDisabled?.(item())}
              onClick={() => props.onSelect(item())}
            />
          )}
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

const ActionItem = (props: {
  value: string;
  icon: IconName;
  label: string;
  class?: string | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  expanded?: boolean | undefined;
  onSelect(): void;
}) => (
  <MenuItem
    value={props.value}
    class={props.class}
    data-danger={props.danger ? "true" : undefined}
    aria-expanded={props.expanded === undefined ? undefined : props.expanded ? "true" : "false"}
    disabled={Boolean(props.disabled)}
    onSelect={() => props.onSelect()}
  >
    <MenuItemIcon>
      <Icon name={props.icon} />
    </MenuItemIcon>
    {props.label}
  </MenuItem>
);

export function TicketSecondaryActions(props: {
  current: TicketDetail;
  compactActions?: readonly TicketHeaderAction[];
  onAction: (id: TicketActionId) => void;
  requestDetails?: JSX.Element;
}) {
  const s = useDesktopShell();
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [picker, setPicker] = createSignal<"epic" | "dependency">();
  const [query, setQuery] = createSignal("");
  const [addingDep, setAddingDep] = createSignal(false);
  const [depError, setDepError] = createSignal("");
  let pickerEl: HTMLElement | undefined;

  const tk = () => props.current.ticket;
  const change = () => s.presentation.selectedChange();
  const converted = () => Boolean(tk().convertedToEpicId);
  const trashed = () => Boolean(tk().trashedAt);
  const candidates = () => s.board.dependencyCandidates(tk().id);
  const admitted = () => Boolean(change());
  const isEpic = () => picker() === "epic";
  const pickerProps = () =>
    isEpic()
      ? {
          title: t("tickets.assignToEpic"),
          searchAriaLabel: t("tickets.searchEpicsAria"),
          searchPlaceholder: t("tickets.searchEpicsPlaceholder"),
          error: undefined,
          emptyOption: {
            label: t("tickets.noEpic"),
            selected: !tk().epicId,
            disabled: s.pending() || trashed(),
            onSelect: () => {
              if (tk().epicId) void s.commands.project.assignTicketEpic(null);
              closePicker();
            },
          },
          items: s.board.epicList().filter((c) => matchesSearchTerms(c.title, query())),
          isSelected: (c: { id: string }) => tk().epicId === c.id,
          isDisabled: () => s.pending() || trashed(),
          onSelect: (c: { id: string }) => {
            if (c.id !== tk().epicId) void s.commands.project.assignTicketEpic(c.id);
            closePicker();
          },
          emptyMessage: t("tickets.noMatchingEpics"),
        }
      : {
          title: t("tickets.addDependency"),
          searchAriaLabel: t("tickets.searchTicketsAria"),
          searchPlaceholder: t("tickets.searchTicketsPlaceholder"),
          error: depError(),
          emptyOption: undefined,
          items: candidates().filter((c) => matchesSearchTerms(c.title, query())),
          isSelected: undefined,
          isDisabled: () => s.pending() || trashed() || addingDep() || admitted(),
          onSelect: (c: { id: string }) => void addDependency(c.id),
          emptyMessage: t("tickets.noMatchingTickets"),
        };
  const closePicker = () => setPicker(undefined);
  const openPicker = (kind: "epic" | "dependency") => {
    setMenuOpen(false);
    setQuery("");
    setDepError("");
    setPicker(kind);
  };
  const gitURL = () =>
    s.permissions.canDevelopProject() && !converted()
      ? forgejoSsoURL(sourceReviewURL(s.delivery()?.pullRequestUrl) ?? s.delivery()?.pullRequestUrl)
      : undefined;

  async function addDependency(id: string) {
    if (addingDep() || s.pending() || trashed() || admitted()) return;
    setAddingDep(true);
    setDepError("");
    try {
      if (await s.commands.project.editDependency("add", id)) return closePicker();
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

  return (
    <div class="ticket-secondary-actions relative flex items-center gap-1">
      <Menu open={menuOpen()} onOpenChange={setMenuOpen}>
        <MenuTrigger
          class="workspace-action workspace-menu-trigger"
          aria-label={t("tickets.ticketActions")}
          title={t("tickets.ticketActions")}
        >
          <Icon name="more" />
        </MenuTrigger>
        <MenuContent
          class="ticket-action-menu w-[min(17rem,calc(100vw-var(--space-12)))]"
          align="end"
          aria-label={t("tickets.ticketActions")}
        >
          <For each={props.compactActions ?? []} keyed={(a) => a.id}>
            {(a) => (
              <MenuItem
                value={`compact:${a().id}`}
                class="ticket-compact-action"
                disabled={Boolean(a().disabled)}
                title={a().title}
                onSelect={() => props.onAction(a().id)}
              >
                <Show when={a().id === "ide" || a().id === "preview"}>
                  <MenuItemIcon>
                    <Icon name={a().id === "ide" ? "ide" : "preview"} />
                  </MenuItemIcon>
                </Show>
                {a().label}
              </MenuItem>
            )}
          </For>
          <Show when={!converted()}>
            <ActionItem
              value="epic"
              icon="epic"
              label={t("tickets.assignToEpicMenu")}
              disabled={s.pending() || trashed()}
              onSelect={() => openPicker("epic")}
            />
            <Show when={!admitted() && !trashed() && candidates().length > 0}>
              <ActionItem
                value="dependency"
                icon="link"
                label={t("tickets.addDependencyMenu")}
                disabled={s.pending()}
                onSelect={() => openPicker("dependency")}
              />
            </Show>
          </Show>
          <Show when={props.requestDetails}>
            <Collapsible class="min-w-0">
              <CollapsibleTrigger class={DISCLOSURE}>
                <Icon name="ticket" />
                <span>{t("tickets.requestDetails")}</span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div class="ticket-request-details min-w-0 px-1 pb-1">{props.requestDetails}</div>
              </CollapsiblePanel>
            </Collapsible>
          </Show>
          <Show when={!converted() && change()?.failure}>
            <Collapsible class="min-w-0">
              <CollapsibleTrigger class={DISCLOSURE}>
                <Icon name="info" />
                <span>{t("tickets.diagnostics")}</span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div class="ticket-diagnostics px-3 py-1.5 text-xs text-ink-muted [&_p]:m-0 [&_p]:[overflow-wrap:anywhere]">
                  <p>{plainFailureMessage(change()?.failure ?? "")}</p>
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </Show>
          <Show when={s.permissions.canDevelopProject() && !trashed() && !converted()}>
            <ActionItem
              value="local-agent"
              icon="agent"
              label={t("workspace.localAgentTitle")}
              onSelect={() =>
                void resolveLocalConnectContext({
                  projectID: s.selectedProjectID(),
                  userID: s.bootstrap.session.user.id,
                  canDevelop: true,
                  ticket: tk(),
                  change: change(),
                  attempts: s.attempts(),
                }).then(openLocalConnect)
              }
            />
          </Show>
          <Show when={gitURL()}>
            {(href) => (
              <a role="menuitem" class={DISCLOSURE} href={href()} target="_blank" rel="noreferrer">
                <Icon name="external" />
                <span>{t("tickets.openInGit")}</span>
              </a>
            )}
          </Show>
          <Show when={!converted() && !trashed()}>
            <MenuSeparator />
            <ActionItem
              value="trash"
              icon="trash"
              label={t("common.moveToTrash")}
              danger
              disabled={s.pending()}
              onSelect={() => void s.commands.ticket.ticketTrashCommand(tk().id, "trash")}
            />
          </Show>
        </MenuContent>
      </Menu>
      <Popover open={Boolean(picker())} onOpenChange={(next) => !next && closePicker()}>
        <PopoverTrigger class="sr-only" tabindex={-1} aria-hidden="true" />
        <PopoverContent
          ref={(el) => {
            pickerEl = el;
          }}
          class="ticket-action-menu grid max-h-96 w-[min(21rem,calc(100vw-var(--space-12)))] gap-1 rounded-menu p-1.5 text-sm text-ink"
          align="end"
          aria-label={pickerProps().title}
          onKeyDown={(e) =>
            navigatePopoverList(pickerEl, "[data-popover-option]", e, { allowFromInput: true })
          }
        >
          <Show when={picker()}>
            <SearchablePopoverPicker<{ id: string; title: string }>
              query={query()}
              onQuery={setQuery}
              itemLabel={(c) => c.title}
              {...pickerProps()}
            />
          </Show>
        </PopoverContent>
      </Popover>
    </div>
  );
}
