import { createStickToBottom } from "@ui-sdk/core";

export { resizeComposer } from "../ui/client";

export function composerKeyDown(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.key !== "Enter" ||
    event.shiftKey ||
    event.isComposing ||
    event.keyCode === 229
  )
    return;
  event.preventDefault();
  const element = event.currentTarget as HTMLTextAreaElement;
  const submitter = element.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!element.disabled && element.value.trim() && submitter && !submitter.disabled)
    element.form?.requestSubmit(submitter);
}

export function followConversation(
  element: HTMLDivElement,
  options?: { onAtBottomChange?: ((atBottom: boolean) => void) | undefined },
) {
  const stick = createStickToBottom({
    threshold: 24,
    initial: true,
    ...(options?.onAtBottomChange
      ? {
          onChange: (state) => {
            options.onAtBottomChange?.(state.following || state.atBottom);
          },
        }
      : {}),
  });
  const disconnect = stick.connect(element);
  stick.scrollToBottom({ behavior: "instant" });
  return {
    reset() {
      options?.onAtBottomChange?.(true);
      stick.scrollToBottom({ behavior: "instant" });
    },
    scrollToBottom(behavior: ScrollBehavior = "smooth") {
      options?.onAtBottomChange?.(true);
      stick.scrollToBottom({ behavior });
    },
    dispose() {
      disconnect();
    },
  };
}
