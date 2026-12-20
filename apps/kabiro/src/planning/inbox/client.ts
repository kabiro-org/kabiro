import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createAsyncRead, createKeyedListProjection } from "../../app/realtime/reads";
import { getInbox, markInboxItem } from "../../platform/server-functions/planning";
import { APIRequestError } from "../../shared/api-client";
import { genericFailure } from "../../shared/command-error";
import type { InboxItem, InboxView } from "./contracts";

export type InboxMarkAction = "read" | "unread" | "archive";

const REFRESH_ERROR = "Your Inbox could not be refreshed. Check your connection, then refresh.";
const errOf = (cause: unknown, fallback: string) =>
  cause instanceof APIRequestError && cause.message && cause.message !== genericFailure
    ? cause.message
    : fallback;

export function createInboxClient() {
  const [pendingActions, setPendingActions] = createSignal<Record<string, true>>({});
  const [actionError, setActionError] = createSignal("");
  let disposed = false;

  const inbox = createAsyncRead<InboxView, "inbox">({
    scope: () => "inbox",
    readSource: () => "inbox",
    fetch: (_scope, signal) => getInbox({ ...(signal ? { signal } : {}) }),
    fallbackError: REFRESH_ERROR,
    formatError: (cause) => errOf(cause, REFRESH_ERROR),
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
    const prev = untrack(inbox.data);
    if (prev) {
      const items = prev.items.map((e) =>
        e.id === item.id && e.eventId === item.eventId
          ? action === "archive"
            ? { ...e, archived: true, unread: false }
            : { ...e, unread: action === "unread", archived: false }
          : e,
      );
      inbox.mutate({
        ...prev,
        items,
        count: items.filter((i) => i.needsAction || (!i.archived && i.unread)).length,
      });
    }
    let failed = false;
    try {
      await markInboxItem({ data: { itemId: item.id, action } });
    } catch (cause) {
      failed = true;
      setActionError(errOf(cause, t("knowledge.inboxWriteFailed")));
    } finally {
      setPendingActions((cur) => {
        const { [item.id]: _, ...rest } = cur;
        return rest;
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
