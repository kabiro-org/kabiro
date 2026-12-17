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
    fetch: (_scope, signal) => getInbox({ data: [], ...(signal ? { signal } : {}) }),
    fallbackError: REFRESH_ERROR,
    formatError: (cause) => failureMessage(cause, REFRESH_ERROR),
    onSuccess: () => setActionError(""),
    onError: () => setActionError(""),
  });

  const view = createMemo<InboxView | undefined>(() => {
    const base = inbox.data();
    const pending = pendingActions();
    if (!base || !Object.keys(pending).length) return base;
    return withMappedItems(base, (item) => {
      const override = pending[item.id];
      return override?.eventId === item.eventId ? applyAction(item, override.action) : item;
    });
  });

  const busy = () => Object.keys(pendingActions()).length > 0;

  async function mark(item: InboxItem, action: InboxMarkAction) {
    if (pendingActions()[item.id]) return;
    setPendingActions((cur) => ({ ...cur, [item.id]: { eventId: item.eventId, action } }));
    inbox.reset();
    let failed = false;
    try {
      await markInboxItem({ data: [{ itemId: item.id, eventId: item.eventId, action }] });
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
