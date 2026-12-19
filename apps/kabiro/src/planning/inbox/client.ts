import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createKeyedListProjection, createLiveQuery } from "../../app/realtime/reads";
import { getInbox, markInboxItem } from "../../platform/server-functions/planning";
import { APIRequestError } from "../../shared/api-client";
import { genericFailure } from "../../shared/command-error";
import type { InboxItem, InboxView } from "./contracts";

export type InboxMarkAction = "read" | "unread" | "archive";
export type PendingInboxAction = { readonly eventId: string; readonly action: InboxMarkAction };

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
  const [pendingActions, setPendingActions] = createSignal<Record<string, PendingInboxAction>>({});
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

  const rawView = createMemo<InboxView | undefined>(() => {
    const base = inbox.data();
    const pending = pendingActions();
    if (!base || !Object.keys(pending).length) return base;
    return withMappedItems(base, (item) => {
      const override = pending[item.id];
      return override?.eventId === item.eventId ? applyAction(item, override.action) : item;
    });
  });

  const projectedItems = createKeyedListProjection<InboxItem>(() => rawView()?.items ?? []);
  const view = createMemo<InboxView | undefined>(() => {
    const base = rawView();
    if (!base) return undefined;
    return { ...base, items: projectedItems };
  });

  const busy = () => Object.keys(pendingActions()).length > 0;

  async function mark(item: InboxItem, action: InboxMarkAction) {
    if (pendingActions()[item.id]) return;
    setPendingActions((cur) => ({ ...cur, [item.id]: { eventId: item.eventId, action } }));
    inbox.reset();
    let failed = false;
    try {
      await markInboxItem({ data: { itemId: item.id, action } });
      const base = !disposed ? untrack(inbox.data) : undefined;
      if (base)
        inbox.mutate(
          withMappedItems(base, (e) =>
            e.id === item.id && e.eventId === item.eventId ? applyAction(e, action) : e,
          ),
        );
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

export function revealInboxSource(selector: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    let frame = 0;
    const deadline = performance.now() + 5_000;
    const cancel = () => {
      if (frame) cancelAnimationFrame(frame);
      signal.removeEventListener("abort", aborted);
    };
    const aborted = () => {
      cancel();
      reject(new Error("Inbox navigation was cancelled."));
    };
    const inspect = () => {
      const target = document.querySelector<HTMLElement>(selector);
      if (target && !target.closest("[hidden]")) {
        const folded = target.closest("details");
        if (folded) folded.open = true;
        if (target.getClientRects().length) {
          target.scrollIntoView({ block: "center", behavior: "instant" });
          target.focus({ preventScroll: true });
          cancel();
          resolve();
          return;
        }
      }
      if (performance.now() >= deadline) {
        cancel();
        reject(new Error("The requested item is no longer visible. Refresh its source."));
        return;
      }
      frame = requestAnimationFrame(inspect);
    };
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
    inspect();
  });
}
