import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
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
import { plainErrorMessage, plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL, sourceReviewURL } from "../../shared/source-review";
import type { TicketHeaderAction } from "./ticket-section-state";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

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
          {(opt) => (
            <PickerRow
              label={opt().label}
              selected={opt().selected}
              ariaDisabled={opt().ariaDisabled}
              disabled={opt().disabled}
              onClick={() => opt().onSelect()}
            />
          )}
        </Show>
        <For each={props.items} keyed={(item) => item.id}>
          {(item) => (
            <PickerRow
              label={props.itemLabel(item())}
              selected={props.isSelected ? props.isSelected(item()) : undefined}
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

export function TicketSecondaryActions(props: {
  workspace: TicketWorkspaceProps;
  compactActions?: readonly TicketHeaderAction[];
  requestDetails?: JSX.Element;
  historyAvailable: boolean;
  historyOpen: boolean;
  onHistory(): void;
}) {
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [picker, setPicker] = createSignal<"epic" | "dependency">();
  const [query, setQuery] = createSignal("");
  const [addingDep, setAddingDep] = createSignal(false);
  const [depError, setDepError] = createSignal("");
  let pickerEl: HTMLElement | undefined;

  const ws = () => props.workspace;
  const converted = () => Boolean(ws().current.ticket.convertedToEpicId);
  const trashed = () => Boolean(ws().current.ticket.trashedAt);
  const pending = () => ws().pending || Boolean(ws().dependencies.pending);
  const isEpic = () => picker() === "epic";
  const closePicker = () => setPicker(undefined);
  const openPicker = (kind: "epic" | "dependency") => {
    setMenuOpen(false);
    setQuery("");
    setDepError("");
    setPicker(kind);
  };
  const gitURL = () =>
    ws().canDevelop && !converted()
      ? forgejoSsoURL(
          sourceReviewURL(ws().delivery?.pullRequestUrl) ?? ws().delivery?.pullRequestUrl,
        )
      : undefined;

  async function addDependency(id: string) {
    if (addingDep() || pending() || trashed() || ws().dependencies.admitted) return;
    setAddingDep(true);
    setDepError("");
    try {
      if (await ws().dependencies.onAdd(id)) return closePicker();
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
      {ws().people}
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
                onSelect={() => a().run()}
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
            <MenuItem
              value="epic"
              disabled={pending() || trashed()}
              onSelect={() => openPicker("epic")}
            >
              <MenuItemIcon>
                <Icon name="epic" />
              </MenuItemIcon>
              {t("tickets.assignToEpicMenu")}
            </MenuItem>
            <Show
              when={
                !ws().dependencies.admitted && !trashed() && ws().dependencies.candidates.length > 0
              }
            >
              <MenuItem
                value="dependency"
                disabled={pending()}
                onSelect={() => openPicker("dependency")}
              >
                <MenuItemIcon>
                  <Icon name="link" />
                </MenuItemIcon>
                {t("tickets.addDependencyMenu")}
              </MenuItem>
            </Show>
          </Show>
          <Show when={props.historyAvailable}>
            <MenuItem
              value="history"
              class="history-trigger"
              aria-expanded={props.historyOpen ? "true" : "false"}
              onSelect={() => props.onHistory()}
            >
              <MenuItemIcon>
                <Icon name="history" />
              </MenuItemIcon>
              {t("common.history")}
            </MenuItem>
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
          <Show when={!converted() && ws().change?.failure}>
            <Collapsible class="min-w-0">
              <CollapsibleTrigger class={DISCLOSURE}>
                <Icon name="info" />
                <span>{t("tickets.diagnostics")}</span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div class="ticket-diagnostics px-3 py-1.5 text-xs text-ink-muted [&_p]:m-0 [&_p]:[overflow-wrap:anywhere]">
                  <p>{plainFailureMessage(ws().change?.failure ?? "")}</p>
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </Show>
          <Show when={ws().canDevelop && ws().onOpenLocalConnect && !trashed() && !converted()}>
            <MenuItem value="local-agent" onSelect={() => ws().onOpenLocalConnect?.()}>
              <MenuItemIcon>
                <Icon name="agent" />
              </MenuItemIcon>
              {t("workspace.localAgentTitle")}
            </MenuItem>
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
            <MenuItem
              value="trash"
              data-danger="true"
              disabled={pending()}
              onSelect={() => ws().onTrash()}
            >
              <MenuItemIcon>
                <Icon name="trash" />
              </MenuItemIcon>
              {t("common.moveToTrash")}
            </MenuItem>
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
          aria-label={t(isEpic() ? "tickets.assignToEpic" : "tickets.addDependency")}
          onKeyDown={(e) =>
            navigatePopoverList(pickerEl, "[data-popover-option]", e, { allowFromInput: true })
          }
        >
          <Show when={picker()}>
            <SearchablePopoverPicker
              query={query()}
              onQuery={setQuery}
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
                      selected: !ws().current.ticket.epicId,
                      disabled: pending() || trashed(),
                      onSelect: () => {
                        if (ws().current.ticket.epicId) ws().onAssignEpic(null);
                        closePicker();
                      },
                    }
                  : undefined
              }
              items={(isEpic() ? ws().epics : ws().dependencies.candidates).filter((c) =>
                matchesSearchTerms(c.title, query()),
              )}
              itemLabel={(c) => c.title}
              isSelected={isEpic() ? (c) => ws().current.ticket.epicId === c.id : undefined}
              isDisabled={() =>
                pending() || trashed() || (!isEpic() && (addingDep() || ws().dependencies.admitted))
              }
              onSelect={(c) => {
                if (isEpic()) {
                  if (c.id !== ws().current.ticket.epicId) ws().onAssignEpic(c.id);
                  closePicker();
                } else void addDependency(c.id);
              }}
              emptyMessage={t(isEpic() ? "tickets.noMatchingEpics" : "tickets.noMatchingTickets")}
            />
          </Show>
        </PopoverContent>
      </Popover>
    </div>
  );
}
