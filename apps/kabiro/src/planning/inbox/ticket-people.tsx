import { createEffect, createSignal, For, Show } from "solid-js";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import {
  getTicketAttention,
  setTicketFollowing,
  setTicketResponsibility,
} from "../../platform/server-functions/inbox";
import { serverCall } from "../../platform/server-functions/result";
import { Input } from "../../app/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { observeKabiroRead } from "../../app/realtime/reads";
import type { TicketAttention } from "./contracts";

const PICKER_OPTION_BUTTON_CLASS =
  "quiet-button min-h-[var(--control-height)] pointer-coarse:min-h-11 focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2";

function TicketPeople(props: {
  value: TicketAttention;
  busy: boolean;
  onAssign(id: string | null): Promise<void>;
  onFollow(following: boolean): Promise<void>;
}) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const responsible = () =>
    props.value.people.find((person) => person.id === props.value.responsibleId);
  const name = () => responsible()?.name ?? t("knowledge.inboxUnavailableMember");
  const people = () => {
    const terms = query().trim().toLocaleLowerCase().split(/\s+/);
    return props.value.people.filter((person) =>
      terms.every((term) => person.name.toLocaleLowerCase().includes(term)),
    );
  };
  function assign(id: string | null) {
    if (props.busy) return;
    setOpen(false);
    if (id !== props.value.responsibleId) void props.onAssign(id);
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
          class="quiet-button ticket-person-trigger inline-flex flex-none items-center gap-1.5 min-w-0 max-w-[min(14rem,100%)] min-h-[var(--control-height)] px-1.5 border-transparent bg-transparent shadow-none text-ink-faint text-xs font-medium translate-none hover:not-disabled:not-aria-disabled:text-ink hover:not-disabled:not-aria-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] aria-expanded:text-ink aria-expanded:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] aria-disabled:opacity-55 aria-disabled:cursor-wait focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 pointer-coarse:min-h-11 [&>svg]:size-4"
          aria-label={
            props.value.responsibleId
              ? t("knowledge.inboxResponsibleAria", { name: name() })
              : t("knowledge.inboxPeopleAddAria")
          }
          aria-disabled={props.busy ? "true" : "false"}
          aria-busy={props.busy ? "true" : "false"}
          title={t("knowledge.inboxResponsibleTooltip")}
        >
          <Show when={props.value.responsibleId} fallback={<Icon name="plus" />}>
            <span
              class="ticket-person-initial grid place-items-center flex-none size-5 rounded-pill bg-accent text-ink text-xs font-medium"
              aria-hidden="true"
            >
              {name().trim().slice(0, 1).toLocaleUpperCase()}
            </span>
          </Show>
          <span class="ticket-person-name overflow-hidden whitespace-nowrap text-ellipsis">
            {props.value.responsibleId ? name() : t("knowledge.inboxPeople")}
          </span>
        </PopoverTrigger>
        <PopoverContent
          class="ticket-action-menu ticket-person-picker glass-menu grid w-64 max-w-[calc(100vw-var(--space-6))] gap-1 rounded-menu p-1.5"
          align="end"
          aria-label={t("knowledge.inboxAssignResponsibility")}
        >
          <div class="ticket-person-picker-heading px-2.5 py-1.5 text-xs font-semibold text-ink-muted">
            {t("knowledge.inboxResponsible")}
          </div>
          <div class="ticket-picker-search flex items-center gap-2 rounded-xs border border-line-subtle bg-input px-2.5 py-1 [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted">
            <Icon name="search" />
            <Input
              type="search"
              class="min-h-0 w-full min-w-0 border-0 bg-transparent px-0 py-1 text-sm shadow-none outline-none pointer-coarse:min-h-11 pointer-coarse:text-lg"
              aria-label={t("knowledge.inboxSearchMembers")}
              placeholder={t("knowledge.inboxTypeName")}
              value={query()}
              onValueChange={setQuery}
            />
          </div>
          <div class="ticket-picker-options grid max-h-60 gap-0.5 overflow-auto py-1">
            <Show when={!query().trim()}>
              <button
                type="button"
                class={PICKER_OPTION_BUTTON_CLASS}
                data-popover-option
                aria-pressed={!props.value.responsibleId ? "true" : "false"}
                disabled={props.busy}
                onClick={() => assign(null)}
              >
                <span>{t("knowledge.inboxNotAssigned")}</span>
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
                  disabled={props.busy}
                  onClick={() => assign(person().id)}
                >
                  <span>{person().name}</span>
                  <Show when={props.value.responsibleId === person().id}>
                    <Icon name="check" />
                  </Show>
                </button>
              )}
            </For>
            <Show when={!people().length}>
              <p class="ticket-picker-empty m-0 px-2.5 py-2 text-xs text-ink-muted" role="status">
                {query().trim()
                  ? t("knowledge.inboxNoMatchingMembersShort")
                  : t("knowledge.inboxNoMembersAvailable")}
              </p>
            </Show>
          </div>
          <div class="ticket-person-follow flex justify-end px-3 py-2 border-t border-line-subtle">
            <button
              type="button"
              class={PICKER_OPTION_BUTTON_CLASS}
              disabled={props.busy}
              aria-pressed={props.value.following ? "true" : "false"}
              onClick={() => void props.onFollow(!props.value.following)}
            >
              {props.value.following ? t("knowledge.inboxFollowing") : t("knowledge.inboxFollow")}
            </button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function TicketAttentionControls(props: { ticketID: string; projectID?: string }) {
  const [value, setValue] = createSignal<TicketAttention>();
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let generation = 0;
  async function refresh(ticketID = props.ticketID) {
    const read = ++generation;
    try {
      const result = await serverCall(getTicketAttention({ data: [ticketID] }));
      if (read === generation && props.ticketID === ticketID) {
        setValue(result);
        setError("");
      }
    } catch (cause) {
      if (read === generation)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("knowledge.inboxTicketPeopleLoadFailed"),
        );
    }
  }
  createEffect(
    () => props.ticketID,
    (ticketID) => {
      setValue(undefined);
      void refresh(ticketID);
      return () => {
        generation++;
      };
    },
  );
  observeKabiroRead(
    () =>
      props.projectID
        ? { projectId: props.projectID, scope: "ticket", resourceId: props.ticketID }
        : null,
    () => refresh(),
  );
  async function change(run: () => Promise<TicketAttention>) {
    if (busy()) return;
    const ticketID = props.ticketID;
    setBusy(true);
    ++generation;
    try {
      const result = await run();
      if (props.ticketID === ticketID) {
        setValue(result);
        setError("");
      }
    } catch (cause) {
      if (props.ticketID === ticketID)
        setError(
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
      <Show when={value()}>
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
          <button type="button" class="quiet-button" onClick={() => void refresh()}>
            {t("knowledge.inboxReloadPeople")}
          </button>
        </p>
      </Show>
    </div>
  );
}
