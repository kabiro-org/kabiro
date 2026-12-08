import type { JSX } from "@solidjs/web";
import { createContext, useContext } from "solid-js";

const AttachmentPendingContext = createContext<() => boolean>(() => false);

export function AttachmentPendingProvider(props: {
  pending: () => boolean;
  children: JSX.Element;
}) {
  return (
    <AttachmentPendingContext value={props.pending}>{props.children}</AttachmentPendingContext>
  );
}

export function useAttachmentPending() {
  try {
    return useContext(AttachmentPendingContext);
  } catch {
    return () => false;
  }
}
