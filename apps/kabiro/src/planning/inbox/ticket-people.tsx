import { createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import {
  getTicketAttention,
  setTicketFollowing,
  setTicketResponsibility,
} from "../../platform/server-functions/planning";
import { plainErrorMessage } from "../../shared/command-error";
import { scopedSignal } from "../local-draft";
import { matchesSearchTerms, SearchablePopoverPicker } from "../tickets/ticket-secondary-menu";
import type { TicketAttention } from "./contracts";

const FOLLOW_BTN_CLASS =
  "flex min-h-[var(--control-height)] w-full min-w-0 items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent px-2.5 py-1.5 text-left text-sm font-normal text-ink shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:not-aria-disabled:bg-accent aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-river-deep aria-disabled:cursor-wait aria-disabled:opacity-55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-11";

export function TicketAttentionControls(props: { ticketID: string; projectID?: string }) {
  const [actionError, setActionError] = scopedSignal(
    () => props.ticketID,
    () => "",
  );
  const [busy, setBusy] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  let contentEl: HTMLElement | undefined;

  const attention = createAsyncRead<TicketAttention>({
    scope: () => props.ticketID || undefined,
    readSource: (ticketID) =>
      props.projectID
        ? { projectId: props.projectID, scope: "ticket", resourceId: ticketID }
        : null,
    fetch: (ticketID, signal) =>
      getTicketAttention({ data: ticketID, ...(signal ? { signal } : {}) }),
    fallbackError: t("knowledge.inboxTicketPeopleLoadFailed"),
    onSuccess: () => setActionError(""),
    onError: () => setActionError(""),
  });
  const error = () => actionError() || attention.error();

  async function change(run: () => Promise<TicketAttention>) {
    if (busy()) return;
    const ticketID = props.ticketID;
    setBusy(true);
    setActionError("");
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
    <div class="ticket-attention-controls flex min-w-0 items-center">
      <Show when={attention.data()}>
        {(current) => {
          const name = () =>
            current().people.find((p) => p.id === current().responsibleId)?.name ??
            t("knowledge.inboxUnavailableMember");
          const assign = (responsibleId: string | null) => {
            if (busy()) return;
            setOpen(false);
            if (responsibleId !== current().responsibleId)
              void change(() =>
                setTicketResponsibility({
                  data: {
                    id: props.ticketID,
                    input: { commandId: crypto.randomUUID(), responsibleId },
                  },
                }),
              );
          };
          return (
            <Popover
              open={open()}
              onOpenChange={(next) => {
                if (next) setQuery("");
                setOpen(next);
              }}
            >
              <PopoverTrigger
                class="ticket-person-trigger inline-flex h-7 min-h-7 max-w-36 items-center gap-1.5 rounded-pill border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink aria-disabled:cursor-wait aria-disabled:opacity-55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                aria-label={
                  current().responsibleId
                    ? t("knowledge.inboxResponsibleAria", { name: name() })
                    : t("knowledge.inboxPeopleAddAria")
                }
                aria-disabled={busy() ? "true" : "false"}
                aria-busy={busy() ? "true" : "false"}
                title={t("knowledge.inboxResponsibleTooltip")}
              >
                <Show when={current().responsibleId} fallback={<Icon name="plus" />}>
                  <span
                    class="ticket-person-initial grid size-4 flex-none place-items-center rounded-pill bg-accent text-[10px] font-semibold text-ink"
                    aria-hidden="true"
                  >
                    {name().trim().slice(0, 1).toLocaleUpperCase()}
                  </span>
                </Show>
                <span class="ticket-person-name min-w-0 truncate">
                  {current().responsibleId ? name() : t("knowledge.inboxPeople")}
                </span>
              </PopoverTrigger>
              <PopoverContent
                ref={(el) => {
                  contentEl = el;
                }}
                class="ticket-people w-[min(21rem,calc(100vw-var(--space-12)))] rounded-menu p-1.5 text-sm text-ink"
                align="end"
                aria-label={t("knowledge.inboxResponsible")}
                onKeyDown={(e) =>
                  navigatePopoverList(contentEl, "[data-popover-option]", e, {
                    allowFromInput: true,
                  })
                }
              >
                <SearchablePopoverPicker
                  ariaLabel={t("knowledge.inboxAssignResponsibility")}
                  query={query()}
                  onQuery={setQuery}
                  searchAriaLabel={t("knowledge.inboxSearchMembers")}
                  searchPlaceholder={t("knowledge.inboxTypeName")}
                  emptyOption={{
                    label: t("knowledge.inboxNotAssigned"),
                    selected: !current().responsibleId,
                    ariaDisabled: busy(),
                    onSelect: () => assign(null),
                  }}
                  items={current().people.filter((p) => matchesSearchTerms(p.name, query()))}
                  itemLabel={(p) => p.name}
                  isSelected={(p) => current().responsibleId === p.id}
                  ariaDisabled={busy()}
                  onSelect={(p) => assign(p.id)}
                  emptyMessage={t(
                    query().trim()
                      ? "knowledge.inboxNoMatchingMembersShort"
                      : "knowledge.inboxNoMembersAvailable",
                  )}
                  footer={
                    <div class="ticket-person-follow mt-0.5 border-t border-line-subtle pt-1">
                      <Show when={actionError()}>
                        {(msg) => (
                          <p
                            class="m-0 mb-1 px-2 py-1 text-xs leading-[1.35] text-danger"
                            role="alert"
                          >
                            {msg()}
                          </p>
                        )}
                      </Show>
                      <button
                        type="button"
                        class={FOLLOW_BTN_CLASS}
                        data-popover-option
                        aria-disabled={busy() ? "true" : "false"}
                        aria-busy={busy() ? "true" : "false"}
                        aria-pressed={current().following ? "true" : "false"}
                        onClick={() =>
                          !busy() &&
                          void change(() =>
                            setTicketFollowing({
                              data: { id: props.ticketID, input: !current().following },
                            }),
                          )
                        }
                      >
                        <span class="inline-flex min-w-0 flex-1 items-center gap-2">
                          <Icon name="inbox" />
                          <span class="truncate">
                            {t(
                              current().following
                                ? "knowledge.inboxFollowing"
                                : "knowledge.inboxFollow",
                            )}
                          </span>
                        </span>
                        <Show when={current().following}>
                          <Icon name="check" />
                        </Show>
                      </button>
                    </div>
                  }
                />
              </PopoverContent>
            </Popover>
          );
        }}
      </Show>
      <Show when={!attention.data() && error()}>
        <div class="inline-flex items-center gap-1.5" role="alert">
          <span class="max-w-[16rem] truncate text-xs text-danger" data-tip={error()}>
            {error()}
          </span>
          <button
            type="button"
            class="quiet-button h-7 min-h-7 px-2 py-0 text-xs text-danger"
            onClick={() => void attention.reload()}
          >
            {t("knowledge.inboxReloadPeople")}
          </button>
        </div>
      </Show>
    </div>
  );
}
