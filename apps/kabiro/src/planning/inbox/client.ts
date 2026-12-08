import { createEffect, createMemo, createSignal } from "solid-js";
import { APIRequestError } from "../../shared/api-client";
import { genericFailure } from "../../shared/command-error";
import { getInbox, markInboxItem } from "../../platform/server-functions/inbox";
import { serverCall } from "../../platform/server-functions/result";
import { observeKabiroRead } from "../../app/realtime/reads";
import type { InboxItem, InboxView } from "./contracts";

export type InboxMarkAction = "read" | "unread" | "archive";
export type PendingInboxAction = { readonly eventId: string; readonly action: InboxMarkAction };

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

export function createInboxClient() {
  const [rawView, setRawView] = createSignal<InboxView>();
  const [loading, setLoading] = createSignal(false);
  const [pendingActions, setPendingActions] = createSignal<Record<string, PendingInboxAction>>({});
  const [error, setError] = createSignal("");
  let generation = 0,
    disposed = false;

  const view = createMemo<InboxView | undefined>(() => {
    const base = rawView();
    if (!base) return undefined;
    const pending = pendingActions();
    if (Object.keys(pending).length === 0) return base;
    const items = base.items.map((item) => {
      const override = pending[item.id];
      if (!override || override.eventId !== item.eventId) return item;
      return applyOptimisticAction(item, override.action);
    });
    const count = items.filter(
      (item) => item.needsAction || (!item.archived && item.unread),
    ).length;
    return { ...base, items, count };
  });

  const busy = () => Object.keys(pendingActions()).length > 0;

  async function refresh() {
    const read = ++generation;
    setLoading(true);
    try {
      const next = await serverCall(getInbox({ data: [] }));
      if (!disposed && read === generation) {
        setRawView(next);
        setError("");
      }
    } catch (cause) {
      if (!disposed && read === generation)
        setError(
          failureMessage(
            cause,
            "Your Inbox could not be refreshed. Check your connection, then refresh.",
          ),
        );
    } finally {
      if (!disposed && read === generation) setLoading(false);
    }
  }
  async function mark(item: InboxItem, action: InboxMarkAction) {
    if (pendingActions()[item.id]) return;
    setPendingActions((current) => ({
      ...current,
      [item.id]: { eventId: item.eventId, action },
    }));
    generation++;
    try {
      await serverCall(
        markInboxItem({ data: [{ itemId: item.id, eventId: item.eventId, action }] }),
      );
      if (!disposed) {
        setRawView((base) => {
          if (!base) return base;
          const items = base.items.map((entry) =>
            entry.id === item.id && entry.eventId === item.eventId
              ? applyOptimisticAction(entry, action)
              : entry,
          );
          const count = items.filter(
            (entry) => entry.needsAction || (!entry.archived && entry.unread),
          ).length;
          return { ...base, items, count };
        });
      }
      setPendingActions((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      if (!disposed && Object.keys(pendingActions()).length === 0) {
        void refresh();
      }
    } catch (cause) {
      setPendingActions((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      setError(
        `${failureMessage(cause, "Your Inbox change could not be confirmed.")} Refresh the Inbox, then repeat the action if needed.`,
      );
    }
  }
  createEffect(
    () => true,
    () => {
      const wake = () => {
        if (!document.hidden && !busy()) void refresh();
      };
      void refresh();
      window.addEventListener("kabiro-review-changed", wake);
      return () => {
        disposed = true;
        generation++;
        window.removeEventListener("kabiro-review-changed", wake);
      };
    },
  );
  observeKabiroRead(
    () => "inbox",
    () => refresh(),
  );
  return { view, loading, busy, pendingActions, error, refresh, mark };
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
