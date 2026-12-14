import { action, createOptimistic, createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import {
  getTicketAttention,
  setTicketFollowing,
  setTicketResponsibility,
} from "../../platform/server-functions/planning";
import { plainErrorMessage } from "../../shared/command-error";
import {
  matchesSearchTerms,
  SearchablePopoverPicker,
  useTicketSecondaryMenu,
} from "../tickets/ticket-secondary-menu";
import type { TicketAttention } from "./contracts";

const PICKER_OPTION_BUTTON_CLASS =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent bg-none px-2.5 py-1.5 text-left text-sm font-normal text-ink shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:not-aria-disabled:bg-accent aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-river-deep aria-disabled:cursor-wait aria-disabled:opacity-55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-11";

function TicketPeoplePickerBody(props: {
  value: TicketAttention;
  busy: boolean;
  query: string;
  active: boolean;
  onQuery(value: string): void;
  onAssign(id: string | null): void;
  onFollow(following: boolean): Promise<void>;
}) {
  const people = () =>
    props.value.people.filter((person) => matchesSearchTerms(person.name, props.query));

  return (
    <SearchablePopoverPicker
      focusTrigger={props.active}
      ariaLabel={t("knowledge.inboxAssignResponsibility")}
      query={props.query}
      onQuery={props.onQuery}
      searchAriaLabel={t("knowledge.inboxSearchMembers")}
      searchPlaceholder={t("knowledge.inboxTypeName")}
      emptyOption={{
        label: t("knowledge.inboxNotAssigned"),
        selected: !props.value.responsibleId,
        ariaDisabled: props.busy,
        onSelect: () => props.onAssign(null),
      }}
      items={people()}
      itemLabel={(person) => person.name}
      isSelected={(person) => props.value.responsibleId === person.id}
      ariaDisabled={props.busy}
      onSelect={(person) => props.onAssign(person.id)}
      emptyMessage={
        props.query.trim()
          ? t("knowledge.inboxNoMatchingMembersShort")
          : t("knowledge.inboxNoMembersAvailable")
      }
      footer={
        <div class="ticket-person-follow mt-0.5 border-t border-line-subtle pt-1">
          <button
            type="button"
            class={PICKER_OPTION_BUTTON_CLASS}
            data-popover-option
            aria-disabled={props.busy ? "true" : "false"}
            aria-busy={props.busy ? "true" : "false"}
            aria-pressed={props.value.following ? "true" : "false"}
            onClick={() => {
              if (props.busy) return;
              void props.onFollow(!props.value.following);
            }}
          >
            <span class="inline-flex min-w-0 flex-1 items-center gap-2">
              <Icon name="inbox" />
              <span class="truncate">
                {props.value.following ? t("knowledge.inboxFollowing") : t("knowledge.inboxFollow")}
              </span>
            </span>
            <Show when={props.value.following}>
              <Icon name="check" />
            </Show>
          </button>
        </div>
      }
    />
  );
}

function PersonTriggerContent(props: { responsibleId: string | null | undefined; name: string }) {
  return (
    <>
      <Show when={props.responsibleId} fallback={<Icon name="plus" />}>
        <span
          class="ticket-person-initial grid size-5 flex-none place-items-center rounded-pill bg-accent text-xs font-medium text-ink"
          aria-hidden="true"
        >
          {props.name.trim().slice(0, 1).toLocaleUpperCase()}
        </span>
      </Show>
      <span class="ticket-person-name min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
        {props.responsibleId ? props.name : t("knowledge.inboxPeople")}
      </span>
    </>
  );
}

function TicketPeople(props: {
  value: TicketAttention;
  busy: boolean;
  onAssign(id: string | null): Promise<void>;
  onFollow(following: boolean): Promise<void>;
}) {
  const secondaryMenu = useTicketSecondaryMenu();
  const [query, setQuery] = createSignal("");
  if (!secondaryMenu) return null;
  const responsible = () =>
    props.value.people.find((person) => person.id === props.value.responsibleId);
  const name = () => responsible()?.name ?? t("knowledge.inboxUnavailableMember");
  const triggerAriaLabel = () =>
    props.value.responsibleId
      ? t("knowledge.inboxResponsibleAria", { name: name() })
      : t("knowledge.inboxPeopleAddAria");

  function assign(id: string | null) {
    if (props.busy) return;
    secondaryMenu?.close();
    if (id !== props.value.responsibleId) void props.onAssign(id);
  }

  return (
    <div class="ticket-people min-w-0 w-full">
      <Show
        when={secondaryMenu.activeView() === "people"}
        fallback={
          <button
            type="button"
            role="menuitem"
            class="ticket-person-trigger flex min-h-[var(--control-height)] w-full min-w-0 items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent bg-none px-3 py-1.5 text-left text-sm font-normal text-ink shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:not-aria-disabled:bg-accent aria-disabled:cursor-wait aria-disabled:opacity-55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-[var(--touch-target)]"
            aria-label={triggerAriaLabel()}
            aria-disabled={props.busy ? "true" : "false"}
            aria-busy={props.busy ? "true" : "false"}
            title={t("knowledge.inboxResponsibleTooltip")}
            onClick={() => {
              if (props.busy) return;
              setQuery("");
              secondaryMenu.openPeople();
            }}
          >
            <PersonTriggerContent responsibleId={props.value.responsibleId} name={name()} />
            <span
              data-menu-chevron
              class="inline-flex flex-none items-center -rotate-90 text-ink-muted"
              aria-hidden="true"
            >
              <Icon name="chevron" />
            </span>
          </button>
        }
      >
        <TicketPeoplePickerBody
          value={props.value}
          busy={props.busy}
          query={query()}
          active={secondaryMenu.activeView() === "people"}
          onQuery={setQuery}
          onAssign={assign}
          onFollow={props.onFollow}
        />
      </Show>
    </div>
  );
}

export function TicketAttentionControls(props: { ticketID: string; projectID?: string }) {
  const [actionError, setActionError] = createSignal(() => {
    void props.ticketID;
    return "";
  });
  const [busy, setBusy] = createOptimistic(false);
  const attention = createLiveQuery<TicketAttention>({
    scope: () => props.ticketID || undefined,
    staleCacheKey: (id) => `ticket:attention:${id}`,
    readSource: (ticketID) =>
      props.projectID
        ? { projectId: props.projectID, scope: "ticket", resourceId: ticketID }
        : null,
    fetch: (ticketID, signal) =>
      getTicketAttention({ data: [ticketID], ...(signal ? { signal } : {}) }),
    fallbackError: t("knowledge.inboxTicketPeopleLoadFailed"),
    onSuccess: () => setActionError(""),
    onError: () => setActionError(""),
  });
  const error = () => actionError() || attention.error();
  const change = action(function* (run: () => Promise<TicketAttention>) {
    if (busy()) return;
    const ticketID = props.ticketID;
    setBusy(true);
    attention.reset();
    try {
      const result: TicketAttention = yield run();
      if (props.ticketID === ticketID) {
        attention.mutate(result);
        setActionError("");
      }
    } catch (cause) {
      if (props.ticketID === ticketID)
        setActionError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("knowledge.inboxChangeNotSaved"),
        );
    }
  });
  return (
    <div class="ticket-attention-controls min-w-0 min-h-[var(--control-height)]">
      <Show when={attention.data()}>
        {(current) => (
          <TicketPeople
            value={current()}
            busy={busy()}
            onAssign={(responsibleId) =>
              change(() =>
                setTicketResponsibility({
                  data: [
                    props.ticketID,
                    {
                      commandId: crypto.randomUUID(),
                      expectedVersion: current().version,
                      responsibleId,
                    },
                  ],
                }),
              )
            }
            onFollow={(following) =>
              change(() => setTicketFollowing({ data: [props.ticketID, following] }))
            }
          />
        )}
      </Show>
      <Show when={error()}>
        <p class="form-error mt-2 mb-0 text-end" role="alert">
          {error()}{" "}
          <button type="button" class="quiet-button" onClick={() => void attention.reload()}>
            {t("knowledge.inboxReloadPeople")}
          </button>
        </p>
      </Show>
    </div>
  );
}
