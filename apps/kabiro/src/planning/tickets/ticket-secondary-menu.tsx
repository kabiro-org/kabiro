import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "../../app/ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { localizeTicketActionLabel, type TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import { plainErrorMessage, plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import type { Epic } from "../projects/contracts";
import type { TicketDependencyPickerProps } from "./ticket-workspace-types";

const pickerOptionClass =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent px-3 py-1.5 text-left font-[inherit] font-normal text-ink no-underline shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:bg-accent aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:min-h-[var(--touch-target)]";
const disclosureTriggerClass =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-sm font-medium text-ink hover:bg-accent [&_svg]:size-3.5 [&_svg]:flex-none";

export const matchesSearchTerms = (text: string, query: string): boolean => {
  const lower = text.toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => lower.includes(term));
};

export function SearchablePopoverPicker<T extends { readonly id: string }>(props: {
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
          ref={(el) => queueMicrotask(() => el.isConnected && el.focus({ preventScroll: true }))}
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
          {(opt) => (
            <button
              type="button"
              class={pickerOptionClass}
              data-popover-option
              aria-pressed={opt().selected ? "true" : "false"}
              aria-disabled={opt().ariaDisabled ? "true" : undefined}
              disabled={opt().disabled}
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

const IconMenuItem = (props: {
  value: string;
  icon: IconName;
  label: string;
  class?: string;
  danger?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  onSelect(): void;
}) => (
  <MenuItem
    value={props.value}
    class={props.class}
    data-danger={props.danger ? "true" : undefined}
    disabled={Boolean(props.disabled)}
    aria-expanded={props.expanded !== undefined ? (props.expanded ? "true" : "false") : undefined}
    onSelect={props.onSelect}
  >
    <MenuItemIcon>
      <Icon name={props.icon} />
    </MenuItemIcon>
    {props.label}
  </MenuItem>
);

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
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [picker, setPicker] = createSignal<"epic" | "dependency">();
  const [query, setQuery] = createSignal("");
  const [addingDep, setAddingDep] = createSignal(false);
  const [depError, setDepError] = createSignal("");
  let pickerEl: HTMLElement | undefined;

  const openPicker = (kind: "epic" | "dependency") => {
    setMenuOpen(false);
    setQuery("");
    setDepError("");
    setPicker(kind);
  };
  const closePicker = () => setPicker(undefined);

  const isEpic = () => picker() === "epic";
  const gitURL = () =>
    props.canDevelop && !props.converted
      ? forgejoSsoURL(props.reviewSourceURL ?? props.pullRequestUrl)
      : undefined;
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

  async function addDependency(id: string) {
    if (addingDep() || props.pending || props.trashed || props.dependencies.admitted) return;
    setAddingDep(true);
    setDepError("");
    try {
      if (await props.dependencies.onAdd(id)) return closePicker();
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
      {props.people}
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
          <Show when={(props.compactActions?.length ?? 0) > 0}>
            <For each={props.compactActions ?? []} keyed={(a) => a.id}>
              {(action) => (
                <MenuItem
                  value={`compact:${action().id}`}
                  class="ticket-compact-action"
                  disabled={Boolean(action().disabled)}
                  title={action().title}
                  onSelect={() => action().run()}
                >
                  {localizeTicketActionLabel(action().label)}
                </MenuItem>
              )}
            </For>
            <Show when={!props.converted}>
              <MenuSeparator />
            </Show>
          </Show>
          <Show when={!props.converted}>
            <MenuGroup>
              <MenuGroupLabel>{t("tickets.menuGroupOrganize")}</MenuGroupLabel>
              <IconMenuItem
                value="epic"
                icon="epic"
                label={t("tickets.assignToEpicMenu")}
                disabled={props.pending || props.trashed}
                onSelect={() => openPicker("epic")}
              />
              <Show
                when={
                  !props.dependencies.admitted &&
                  !props.trashed &&
                  props.dependencies.candidates.length > 0
                }
              >
                <IconMenuItem
                  value="dependency"
                  icon="link"
                  label={t("tickets.addDependencyMenu")}
                  disabled={props.pending}
                  onSelect={() => openPicker("dependency")}
                />
              </Show>
            </MenuGroup>
          </Show>
          <Show when={hasContext()}>
            <Show when={!props.converted}>
              <MenuSeparator />
            </Show>
            <MenuGroup>
              <MenuGroupLabel>{t("tickets.menuGroupContext")}</MenuGroupLabel>
              <Show when={props.technicalAvailable && props.onTechnicalNotes}>
                <IconMenuItem
                  value="technical"
                  icon="file"
                  label={t("tickets.chapterTechnicalDesign")}
                  expanded={Boolean(props.technicalOpen)}
                  onSelect={() => props.onTechnicalNotes?.()}
                />
              </Show>
              <Show when={props.historyAvailable}>
                <IconMenuItem
                  value="history"
                  icon="history"
                  class="history-trigger"
                  label={t("common.history")}
                  expanded={props.historyOpen}
                  onSelect={() => props.onHistory()}
                />
              </Show>
              <Show when={props.requestDetails}>
                <Collapsible class="min-w-0">
                  <CollapsibleTrigger class={disclosureTriggerClass}>
                    <Icon name="ticket" />
                    <span>{t("tickets.requestDetails")}</span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div class="ticket-request-details min-w-0 px-1 pb-1">
                      {props.requestDetails}
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              </Show>
              <Show when={showDiag()}>
                <Collapsible class="min-w-0">
                  <CollapsibleTrigger class={disclosureTriggerClass}>
                    <Icon name="info" />
                    <span>{t("tickets.diagnostics")}</span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div class="ticket-diagnostics m-0 px-3 py-1.5 text-xs text-ink-muted [&_p]:m-0 [&_p]:[overflow-wrap:anywhere]">
                      <Show when={props.failure}>
                        <p>{plainFailureMessage(props.failure ?? "")}</p>
                      </Show>
                      <Show when={props.cleanupError}>
                        <p>
                          {t("tickets.diagnosticsResourceCleanup", { error: props.cleanupError })}
                        </p>
                      </Show>
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              </Show>
            </MenuGroup>
          </Show>
          <Show when={showAgent() || gitURL()}>
            <Show when={!props.converted || hasContext()}>
              <MenuSeparator />
            </Show>
            <MenuGroup>
              <MenuGroupLabel>{t("tickets.menuGroupDeveloper")}</MenuGroupLabel>
              <Show when={showAgent()}>
                <IconMenuItem
                  value="local-agent"
                  icon="agent"
                  label={t("workspace.localAgentTitle")}
                  onSelect={() => props.onConnectLocalAgent?.()}
                />
              </Show>
              <Show when={gitURL()}>
                {(href) => (
                  <a
                    role="menuitem"
                    class="flex min-h-[var(--control-height)] w-full items-center gap-2 rounded-menu-item px-2 py-1.5 text-sm font-medium text-ink no-underline hover:bg-accent [&_svg]:size-3.5"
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
          </Show>
          <Show when={!props.converted && !props.trashed}>
            <MenuSeparator />
            <IconMenuItem
              value="trash"
              icon="trash"
              danger
              label={t("common.moveToTrash")}
              disabled={props.pending}
              onSelect={() => props.onTrash()}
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
          class="ticket-action-menu grid max-h-96 w-[min(21rem,calc(100vw-var(--space-12)))] grid-cols-[minmax(0,1fr)] gap-1 rounded-menu p-1.5 font-sans text-sm text-ink"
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
                      onSelect: () => {
                        if (props.epicID) props.onAssignEpic(null);
                        closePicker();
                      },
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
                  closePicker();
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
        </PopoverContent>
      </Popover>
    </div>
  );
}
