import { type Accessor, createSignal } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";

export function createConversationSelection(
  _userID: string,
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
  const selected = (): string | undefined => undefined;
  const setSelections = (
    next: Record<string, string> | ((previous: Record<string, string>) => Record<string, string>),
  ) => (typeof next === "function" ? next({}) : next);
  const key = () => `assistant:${scope()}:original`;
  const [readyKeys, setReadyKeys] = createSignal<ReadonlySet<string>>(new Set());
  function setReadyKey(next: string | undefined) {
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
    setReadyKey,
    isReady,
    setSelections,
  };
}
