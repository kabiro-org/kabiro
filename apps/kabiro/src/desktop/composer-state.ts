import { type Accessor, createEffect, createSignal, onCleanup } from "solid-js";
import type { createAgentCommandIds } from "../agent-command-ids";
import { resizeComposer } from "../assistant-interaction";
import { readAttachmentContent, restoreAttachmentContent } from "../attachments/composer";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
export function createComposerState(input: {
  userID: string;
  commands: ReturnType<typeof createAgentCommandIds>;
  acknowledgements: Accessor<number>;
  onError(message: string): void;
}) {
  const [restoredMessageScope, setRestoredMessageScope] = createSignal<string>();

  const messageDrafts = new Map<string, string>();

  function acknowledgeDraft(scope: string, ...commandIds: string[]) {
    const pending = input.commands.latest(scope);
    if (!pending?.draft || !commandIds.includes(pending.commandId)) return;
    if (messageDrafts.get(scope) === pending.draft) messageDrafts.delete(scope);
    const storageKey = `chat-draft:${input.userID}:${scope}`;
    if (sessionStorage.getItem(storageKey) === pending.draft) sessionStorage.removeItem(storageKey);
  }

  function restoreMessageDraft(element: HTMLTextAreaElement, scope: () => string) {
    let previousScope: string | undefined;
    let restoredCommand: ReturnType<typeof input.commands.latest>;
    const retain = () => {
      const key = previousScope ?? scope();
      if (readAttachmentContent(element)) messageDrafts.set(key, readAttachmentContent(element));
      else messageDrafts.delete(key);
      try {
        const storageKey = `chat-draft:${input.userID}:${key}`;
        if (readAttachmentContent(element))
          sessionStorage.setItem(storageKey, readAttachmentContent(element));
        else sessionStorage.removeItem(storageKey);
      } catch {
        /* Keep the visible draft when browser storage is unavailable. */
      }
    };
    const reset = () => queueMicrotask(retain);
    element.addEventListener("input", retain);
    element.form?.addEventListener("reset", reset);
    onCleanup(() => {
      retain();
      element.removeEventListener("input", retain);
      element.form?.removeEventListener("reset", reset);
    });
    function clearAcknowledgedRestoredDraft(key: string) {
      if (!restoredCommand || input.commands.latest(key)?.commandId === restoredCommand.commandId) {
        return;
      }
      if (readAttachmentContent(element) === restoredCommand.draft) {
        restoreAttachmentContent(element, "");
        retain();
        resizeComposer(element);
      }
      restoredCommand = undefined;
      setRestoredMessageScope(undefined);
    }

    function syncDraftForScope(key: string) {
      if (previousScope === key) {
        clearAcknowledgedRestoredDraft(key);
        return;
      }
      if (previousScope) retain();
      previousScope = key;
      restoredCommand = input.commands.latest(key);
      restoreAttachmentContent(
        element,
        messageDrafts.get(key) ??
          sessionStorage.getItem(`chat-draft:${input.userID}:${key}`) ??
          restoredCommand?.draft ??
          "",
      );
      queueMicrotask(() => resizeComposer(element));
      setRestoredMessageScope(restoredCommand?.draft ? key : undefined);
    }

    createEffect(
      () => [scope(), input.acknowledgements()] as const,
      ([key]) => {
        try {
          syncDraftForScope(key);
        } catch (cause) {
          input.onError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errBrowserRecoveryUnavailable"),
          );
        }
      },
    );
  }
  return {
    drafts: messageDrafts as ReadonlyMap<string, string>,
    restored: restoredMessageScope,
    bind: restoreMessageDraft,
    acknowledge: acknowledgeDraft,
  };
}
