import { createStickToBottom } from "@ui-sdk/core";

export function resizeComposer(element: HTMLTextAreaElement) {
  element.style.height = "auto";
  element.style.height = `${element.scrollHeight}px`;
}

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

export function followConversation(element: HTMLDivElement) {
  const stick = createStickToBottom({ threshold: 24, initial: true });
  const disconnect = stick.connect(element);
  stick.scrollToBottom({ behavior: "instant" });
  return {
    reset() {
      stick.scrollToBottom({ behavior: "instant" });
    },
    dispose() {
      disconnect();
    },
  };
}
