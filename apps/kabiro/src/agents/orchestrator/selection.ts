import { type Accessor, createSignal, untrack } from "solid-js";
import { z } from "zod";
import type { NonTicketConversationSpace } from "#domain/conversation";

export function createConversationSelection(
  userID: string,
  projectID: Accessor<string | undefined>,
  ticketID: Accessor<string | undefined>,
  space?: Accessor<NonTicketConversationSpace>,
) {
  const scope = () => {
    const ticket = ticketID();
    if (ticket) return `${projectID() ?? "none"}:${ticket}`;
    const currentSpace = space?.() ?? "project";
    return `${projectID() ?? "none"}:${currentSpace === "project" ? "none" : `space:${currentSpace}`}`;
  };
  const [selections, setSelectionsRaw] = createSignal<Record<string, string>>(
    (() => {
      try {
        return z
          .record(z.string(), z.string())
          .parse(JSON.parse(sessionStorage.getItem(`chat-contexts:${userID}`) ?? "{}"));
      } catch {
        return {};
      }
    })(),
  );
  const setSelections = (
    next: Record<string, string> | ((previous: Record<string, string>) => Record<string, string>),
  ) => {
    const updated = typeof next === "function" ? next(untrack(selections)) : next;
    setSelectionsRaw(updated);
    try {
      sessionStorage.setItem(`chat-contexts:${userID}`, JSON.stringify(updated));
    } catch {
      /* Selection remains usable in this browser tab. */
    }
    return updated;
  };
  const selected = () => selections()[scope()];
  const key = () => `assistant:${scope()}:${selected() ?? "original"}`;
  const [readyKey, setReadyKeySignal] = createSignal<string>();
  const [readyKeys, setReadyKeys] = createSignal<ReadonlySet<string>>(new Set());
  function setReadyKey(next: string | undefined) {
    setReadyKeySignal(next);
    if (!next) return;
    setReadyKeys((previous) => {
      if (previous.has(next)) return previous;
      const updated = new Set(previous);
      updated.add(next);
      return updated;
    });
  }
  const isReady = (targetKey = key()) => readyKeys().has(targetKey);
  return {
    scope,
    selected,
    key,
    readyKey,
    setReadyKey,
    isReady,
    setSelections,
  };
}
