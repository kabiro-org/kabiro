import { type Accessor, createEffect, createSignal } from "solid-js";
import { z } from "zod";

export function createConversationSelection(
  userID: string,
  projectID: Accessor<string | undefined>,
  ticketID: Accessor<string | undefined>,
) {
  const scope = () => `${projectID() ?? "none"}:${ticketID() ?? "none"}`;
  const [selections, setSelections] = createSignal<Record<string, string>>(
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
  const selected = () => selections()[scope()];
  const key = () => `assistant:${scope()}:${selected() ?? "original"}`;
  const [readyKey, setReadyKey] = createSignal<string>();
  createEffect(selections, (value) => {
    try {
      sessionStorage.setItem(`chat-contexts:${userID}`, JSON.stringify(value));
    } catch {
      /* Selection remains usable in this browser tab. */
    }
  });
  return {
    scope,
    selected,
    key,
    readyKey,
    setReadyKey,
    setSelections,
  };
}
