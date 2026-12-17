import type { JSX } from "@solidjs/web";
import { children, createContext, Show, useContext } from "solid-js";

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
  return useContext(AttachmentPendingContext);
}

/** Page actions share one quiet row. Form and editor controls stay with their content. */
export function WorkspaceActionBar(props: {
  label: string;
  children: JSX.Element;
  leading?: JSX.Element;
  status?: JSX.Element;
  class?: string;
  hasPrimary?: boolean;
  collapsible?: boolean;
}) {
  const content = children(() => props.children);
  const status = children(() => props.status);
  const leading = children(() => props.leading);
  return (
    <fieldset
      class={`workspace-action-bar relative m-0 flex max-w-full min-w-0 flex-none flex-wrap items-center justify-end gap-1 border-0 p-0 pb-2${props.class ? ` ${props.class}` : ""}`}
      aria-label={props.label}
      data-has-primary={props.hasPrimary ? "true" : undefined}
      data-collapsible={props.collapsible ? "true" : undefined}
    >
      <Show when={leading()}>
        <div class="workspace-action-leading">{leading()}</div>
      </Show>
      <Show when={status()}>
        <div class="workspace-action-status mr-auto min-w-0 text-sm text-ink-muted [overflow-wrap:anywhere]">
          {status()}
        </div>
      </Show>
      {content()}
    </fieldset>
  );
}
