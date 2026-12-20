import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Button } from "../app/ui/button";

/** Unified document save-error / conflict alert banner shared by Wiki and Ticket editors. */
export function DocumentSaveAlert(props: {
  kind: "conflict" | "error" | "validation";
  message: string;
  saving?: boolean | undefined;
  class?: string | undefined;
  retryLabel?: string | undefined;
  keepLabel?: string | undefined;
  discardLabel?: string | undefined;
  onRetry?: (() => void) | undefined;
  onKeep?: (() => void) | undefined;
  onDiscard?: (() => void) | undefined;
  children?: JSX.Element;
}) {
  return (
    <div class={props.class ?? "my-3 grid gap-2 text-sm [&_p]:m-0"} role="alert">
      <p class={props.kind === "conflict" ? "m-0 text-ink" : "inline-error"}>{props.message}</p>
      {props.children}
      <Show when={props.kind === "conflict" || (props.kind === "error" && props.onRetry)}>
        <div class="control-actions flex flex-wrap items-center justify-start gap-2">
          <Show when={props.kind === "conflict" && props.onDiscard && props.discardLabel}>
            <Button
              variant="quiet"
              size="sm"
              disabled={Boolean(props.saving)}
              onClick={() => props.onDiscard?.()}
            >
              {props.discardLabel}
            </Button>
          </Show>
          <Show when={props.kind === "conflict" && props.onKeep && props.keepLabel}>
            <Button
              variant="primary"
              size="sm"
              disabled={Boolean(props.saving)}
              onClick={() => props.onKeep?.()}
            >
              {props.keepLabel}
            </Button>
          </Show>
          <Show when={props.kind === "error" && props.onRetry && props.retryLabel}>
            <Button
              variant="quiet"
              size="sm"
              disabled={Boolean(props.saving)}
              onClick={() => props.onRetry?.()}
            >
              {props.retryLabel}
            </Button>
          </Show>
        </div>
      </Show>
    </div>
  );
}
