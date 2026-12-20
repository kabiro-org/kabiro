import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createKeyedListProjection, createLiveQuery } from "../../app/realtime/reads";
import { getInbox, markInboxItem } from "../../platform/server-functions/planning";
import { APIRequestError } from "../../shared/api-client";
import { genericFailure } from "../../shared/command-error";
import type { InboxItem, InboxView } from "./contracts";

export type InboxMarkAction = "read" | "unread" | "archive";

const REFRESH_ERROR = "Your Inbox could not be refreshed. Check your connection, then refresh.";
const failureMessage = (cause: unknown, fallback: string) =>
  cause instanceof APIRequestError && cause.message && cause.message !== genericFailure
    ? cause.message
    : fallback;
const applyAction = (item: InboxItem, action: InboxMarkAction): InboxItem =>
  action === "archive"
    ? { ...item, archived: true, unread: false }
    : { ...item, unread: action === "unread", archived: false };
const withMappedItems = (base: InboxView, mapItem: (item: InboxItem) => InboxItem): InboxView => {
  const items = base.items.map(mapItem);
  return {
    ...base,
    items,
    count: items.filter((i) => i.needsAction || (!i.archived && i.unread)).length,
  };
};

export function createInboxClient() {
  const [pendingActions, setPendingActions] = createSignal<Record<string, true>>({});
  const [actionError, setActionError] = createSignal("");
  let disposed = false;

  const inbox = createLiveQuery<InboxView, "inbox">({
    scope: () => "inbox",
    staleCacheKey: () => "inbox:main",
    readSource: () => "inbox",
    fetch: (_scope, signal) => getInbox({ ...(signal ? { signal } : {}) }),
    fallbackError: REFRESH_ERROR,
    formatError: (cause) => failureMessage(cause, REFRESH_ERROR),
    onSuccess: () => setActionError(""),
    onError: () => setActionError(""),
  });

  const projectedItems = createKeyedListProjection<InboxItem>(() => inbox.data()?.items ?? []);
  const view = createMemo<InboxView | undefined>(() => {
    const base = inbox.data();
    return base ? { ...base, items: projectedItems } : undefined;
  });

  const busy = () => Object.keys(pendingActions()).length > 0;

  async function mark(item: InboxItem, action: InboxMarkAction) {
    if (pendingActions()[item.id]) return;
    setPendingActions((cur) => ({ ...cur, [item.id]: true }));
    inbox.reset();
    const prev = untrack(inbox.data);
    if (prev)
      inbox.mutate(
        withMappedItems(prev, (e) =>
          e.id === item.id && e.eventId === item.eventId ? applyAction(e, action) : e,
        ),
      );
    let failed = false;
    try {
      await markInboxItem({ data: { itemId: item.id, action } });
    } catch (cause) {
      failed = true;
      setActionError(failureMessage(cause, t("knowledge.inboxWriteFailed")));
    } finally {
      setPendingActions((cur) => {
        const next = { ...cur };
        delete next[item.id];
        return next;
      });
      if (failed && !disposed && !busy()) void inbox.reload();
    }
  }

  onCleanup(() => {
    disposed = true;
  });

  return {
    view,
    loading: inbox.loading,
    busy,
    pendingActions,
    error: () => actionError() || inbox.error(),
    refresh: () => inbox.reload(),
    mark,
    onLoaded: (listener: (next: InboxView) => void) => inbox.subscribe((v) => listener(v)),
  };
}

export async function revealInboxSource(selector: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error("Inbox navigation was cancelled.");
  const target = document.querySelector<HTMLElement>(selector);
  if (!target || target.closest("[hidden]")) return;
  const folded = target.closest("details");
  if (folded) folded.open = true;
  if (!target.getClientRects().length) return;
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.focus({ preventScroll: true });
}
