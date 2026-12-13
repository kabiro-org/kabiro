import { createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import {
  getTicketAttention,
  setTicketFollowing,
  setTicketResponsibility,
} from "../../platform/server-functions/planning";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { useTicketSecondaryMenu } from "../tickets/ticket-secondary-menu";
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
  let searchInput: HTMLInputElement | undefined;
  const people = () => {
    const terms = props.query.trim().toLocaleLowerCase().split(/\s+/);
    return props.value.people.filter((person) =>
      terms.every((term) => person.name.toLocaleLowerCase().includes(term)),
    );
  };

  createChangeEffect(
    () => props.active,
    (active) => {
      if (!active) return;
      queueMicrotask(() => {
        if (searchInput?.isConnected) searchInput.focus({ preventScroll: true });
      });
    },
  );

  return (
    <div class="ticket-person-picker-body grid min-w-0 gap-1">
      <div class="ticket-picker-search mx-1 flex min-w-0 items-center gap-2 rounded-menu-item border border-line-subtle bg-input px-2.5 py-1 text-ink-muted focus-within:border-focus [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted">
        <Icon name="search" />
        <Input
          ref={(element) => {
            searchInput = element;
          }}
          type="search"
          class="min-h-0 w-full min-w-0 rounded-none border-0 bg-transparent px-0 py-1 text-sm shadow-none outline-none pointer-coarse:min-h-11 pointer-coarse:text-lg"
          aria-label={t("knowledge.inboxSearchMembers")}
          placeholder={t("knowledge.inboxTypeName")}
          value={props.query}
          onValueChange={props.onQuery}
        />
      </div>
      <div class="ticket-picker-options grid max-h-60 gap-0.5 overflow-y-auto overscroll-contain py-0.5">
        <Show when={!props.query.trim()}>
          <button
            type="button"
            class={PICKER_OPTION_BUTTON_CLASS}
            data-popover-option
            aria-pressed={!props.value.responsibleId ? "true" : "false"}
            aria-disabled={props.busy ? "true" : "false"}
            onClick={() => props.onAssign(null)}
          >
            <span class="min-w-0 flex-1 truncate">{t("knowledge.inboxNotAssigned")}</span>
            <Show when={!props.value.responsibleId}>
              <Icon name="check" />
            </Show>
          </button>
        </Show>
        <For each={people()} keyed={(person) => person.id}>
          {(person) => (
            <button
              type="button"
              class={PICKER_OPTION_BUTTON_CLASS}
              data-popover-option
              aria-pressed={props.value.responsibleId === person().id ? "true" : "false"}
              aria-disabled={props.busy ? "true" : "false"}
              onClick={() => props.onAssign(person().id)}
            >
              <span class="min-w-0 flex-1 truncate">{person().name}</span>
              <Show when={props.value.responsibleId === person().id}>
                <Icon name="check" />
              </Show>
            </button>
          )}
        </For>
        <Show when={!people().length}>
          <p class="ticket-picker-empty m-0 px-2.5 py-2 text-xs text-ink-muted" role="status">
            {props.query.trim()
              ? t("knowledge.inboxNoMatchingMembersShort")
              : t("knowledge.inboxNoMembersAvailable")}
          </p>
        </Show>
      </div>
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
    </div>
  );
}

function PersonTriggerContent(props: {
  responsibleId: string | null | undefined;
  name: string;
  nameClass?: string | undefined;
}) {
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
      <span
        class={`ticket-person-name overflow-hidden text-ellipsis whitespace-nowrap${props.nameClass ? ` ${props.nameClass}` : ""}`}
      >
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
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  let standaloneContent: HTMLElement | undefined;
  const responsible = () =>
    props.value.people.find((person) => person.id === props.value.responsibleId);
  const name = () => responsible()?.name ?? t("knowledge.inboxUnavailableMember");
  const triggerAriaLabel = () =>
    props.value.responsibleId
      ? t("knowledge.inboxResponsibleAria", { name: name() })
      : t("knowledge.inboxPeopleAddAria");

  function assign(id: string | null) {
    if (props.busy) return;
    if (secondaryMenu) secondaryMenu.close();
    else setOpen(false);
    if (id !== props.value.responsibleId) void props.onAssign(id);
  }

  function onStandaloneKeyDown(event: KeyboardEvent) {
    navigatePopoverList(standaloneContent, "[data-popover-option]", event, {
      allowFromInput: true,
    });
  }

  if (secondaryMenu) {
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
              <PersonTriggerContent
                responsibleId={props.value.responsibleId}
                name={name()}
                nameClass="min-w-0 flex-1"
              />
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

  return (
    <div class="ticket-people flex min-w-0 justify-end items-center gap-1">
      <Popover
        open={open()}
        onOpenChange={(next) => {
          if (next && props.busy) return;
          if (next) setQuery("");
          setOpen(next);
        }}
      >
        <PopoverTrigger
          class="ticket-person-trigger inline-flex flex-none items-center gap-1.5 min-w-0 max-w-[min(14rem,100%)] min-h-[var(--control-height)] rounded-control px-1.5 border-0 bg-transparent shadow-none text-ink-faint text-xs font-medium transition-[background-color,color] duration-150 ease-standard hover:not-disabled:not-aria-disabled:text-ink hover:not-disabled:not-aria-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] aria-expanded:text-ink aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] aria-disabled:opacity-55 aria-disabled:cursor-wait focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 pointer-coarse:min-h-11 [&>svg]:size-4"
          aria-label={triggerAriaLabel()}
          aria-disabled={props.busy ? "true" : "false"}
          aria-busy={props.busy ? "true" : "false"}
          title={t("knowledge.inboxResponsibleTooltip")}
        >
          <PersonTriggerContent responsibleId={props.value.responsibleId} name={name()} />
        </PopoverTrigger>
        <PopoverContent
          ref={(element) => {
            standaloneContent = element;
          }}
          class="ticket-action-menu ticket-person-picker grid w-64 max-w-[calc(100vw-var(--space-6))] gap-1 rounded-menu p-1.5 font-sans text-sm font-normal leading-[var(--leading-body)] text-ink [&_svg]:size-4 [&_svg]:flex-none"
          align="end"
          aria-label={t("knowledge.inboxAssignResponsibility")}
          onKeyDown={onStandaloneKeyDown}
        >
          <div class="ticket-person-picker-heading px-2.5 py-1.5 text-xs font-semibold text-ink-muted">
            {t("knowledge.inboxResponsible")}
          </div>
          <TicketPeoplePickerBody
            value={props.value}
            busy={props.busy}
            query={query()}
            active={open()}
            onQuery={setQuery}
            onAssign={assign}
            onFollow={props.onFollow}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function TicketAttentionControls(props: { ticketID: string; projectID?: string }) {
  const [actionError, setActionError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const attention = createLiveQuery<TicketAttention>({
    scope: () => props.ticketID || undefined,
    staleCacheKey: (id) => `ticket:attention:${id}`,
    readSource: (ticketID) =>
      props.projectID
        ? { projectId: props.projectID, scope: "ticket", resourceId: ticketID }
        : null,
    fetch: (ticketID, signal) =>
      serverCall(getTicketAttention({ data: [ticketID], ...(signal ? { signal } : {}) })),
    fallbackError: t("knowledge.inboxTicketPeopleLoadFailed"),
    onSuccess: () => setActionError(""),
    onError: () => setActionError(""),
  });
  const error = () => actionError() || attention.error();
  createChangeEffect(
    () => props.ticketID,
    () => {
      setActionError("");
    },
  );
  async function change(run: () => Promise<TicketAttention>) {
    if (busy()) return;
    const ticketID = props.ticketID;
    setBusy(true);
    attention.reset();
    try {
      const result = await run();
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
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class="ticket-attention-controls min-w-0 min-h-[var(--control-height)]">
      <Show when={attention.data()}>
        {(current) => (
          <TicketPeople
            value={current()}
            busy={busy()}
            onAssign={(responsibleId) =>
              change(() =>
                serverCall(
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
                ),
              )
            }
            onFollow={(following) =>
              change(() => serverCall(setTicketFollowing({ data: [props.ticketID, following] })))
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
