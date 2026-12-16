import { createMemo, createSignal, onSettled, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { getInbox, markInboxItem } from "../../platform/server-functions/planning";
import { APIRequestError } from "../../shared/api-client";
import { genericFailure } from "../../shared/command-error";
import type { InboxItem, InboxView } from "./contracts";

export type InboxMarkAction = "read" | "unread" | "archive";
export type PendingInboxAction = { readonly eventId: string; readonly action: InboxMarkAction };

const REFRESH_ERROR = "Your Inbox could not be refreshed. Check your connection, then refresh.";

// Transport failures carry framework wording. People see a plain sentence instead.
function failureMessage(cause: unknown, fallback: string) {
  if (cause instanceof APIRequestError && cause.message && cause.message !== genericFailure)
    return cause.message;
  return fallback;
}

function applyOptimisticAction(item: InboxItem, action: InboxMarkAction): InboxItem {
  if (action === "archive") return { ...item, archived: true, unread: false };
  if (action === "read") return { ...item, unread: false, archived: false };
  return { ...item, unread: true, archived: false };
}

function withMappedItems(base: InboxView, mapItem: (item: InboxItem) => InboxItem): InboxView {
  const items = base.items.map(mapItem);
  const count = items.filter((item) => item.needsAction || (!item.archived && item.unread)).length;
  return { ...base, items, count };
}

export function createInboxClient() {
  const [pendingActions, setPendingActions] = createSignal<Record<string, PendingInboxAction>>({});
  const [actionError, setActionError] = createSignal("");
  const loadedListeners = new Set<(view: InboxView) => void>();
  let disposed = false;

  const inbox = createLiveQuery<InboxView, "inbox">({
    scope: () => "inbox",
    staleCacheKey: () => "inbox:main",
    readSource: () => "inbox",
    fetch: (_scope, signal) => getInbox({ data: [], ...(signal ? { signal } : {}) }),
    fallbackError: REFRESH_ERROR,
    formatError: (cause) => failureMessage(cause, REFRESH_ERROR),
    onSuccess: (next) => {
      setActionError("");
      for (const listener of loadedListeners) listener(next);
    },
    onError: () => setActionError(""),
  });

  const view = createMemo<InboxView | undefined>(() => {
    const base = inbox.data();
    const pending = pendingActions();
    if (!base || Object.keys(pending).length === 0) return base;
    return withMappedItems(base, (item) => {
      const override = pending[item.id];
      return override && override.eventId === item.eventId
        ? applyOptimisticAction(item, override.action)
        : item;
    });
  });

  const busy = () => Object.keys(pendingActions()).length > 0;
  const error = () => actionError() || inbox.error();
  const refresh = () => inbox.reload();

  function clearPending(id: string) {
    setPendingActions((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  async function mark(item: InboxItem, action: InboxMarkAction) {
    if (pendingActions()[item.id]) return;
    setPendingActions((current) => ({
      ...current,
      [item.id]: { eventId: item.eventId, action },
    }));
    inbox.reset();
    let failed = false;
    try {
      await markInboxItem({ data: [{ itemId: item.id, eventId: item.eventId, action }] });
      const base = !disposed ? untrack(inbox.data) : undefined;
      if (base) {
        inbox.mutate(
          withMappedItems(base, (entry) =>
            entry.id === item.id && entry.eventId === item.eventId
              ? applyOptimisticAction(entry, action)
              : entry,
          ),
        );
      }
    } catch (cause) {
      failed = true;
      setActionError(failureMessage(cause, t("knowledge.inboxWriteFailed")));
    } finally {
      clearPending(item.id);
      if (failed && !disposed && !busy()) void inbox.reload();
    }
  }
  onSettled(() => {
    const wake = () => {
      if (!document.hidden && !busy()) void inbox.reload();
    };
    window.addEventListener("kabiro-review-changed", wake);
    return () => {
      disposed = true;
      window.removeEventListener("kabiro-review-changed", wake);
    };
  });
  const onLoaded = (listener: (next: InboxView) => void) => {
    loadedListeners.add(listener);
    const existing = untrack(inbox.data);
    if (existing) listener(existing);
    return () => {
      loadedListeners.delete(listener);
    };
  };
  return { view, loading: inbox.loading, busy, pendingActions, error, refresh, mark, onLoaded };
}

export function revealInboxSource(selector: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    let observer: MutationObserver | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error) => {
      observer?.disconnect();
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const aborted = () => finish(new Error("Inbox navigation was cancelled."));
    const inspect = () => {
      const target = document.querySelector<HTMLElement>(selector);
      if (!target || target.closest("[hidden]")) return false;
      const folded = target.closest("details");
      if (folded) folded.open = true;
      if (!target.getClientRects().length) return false;
      target.scrollIntoView({ block: "center", behavior: "instant" });
      target.focus({ preventScroll: true });
      finish();
      return true;
    };
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
    if (inspect()) return;
    observer = new MutationObserver(inspect);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "open"],
    });
    timer = setTimeout(
      () => finish(new Error("The requested item is no longer visible. Refresh its source.")),
      15_000,
    );
  });
}
