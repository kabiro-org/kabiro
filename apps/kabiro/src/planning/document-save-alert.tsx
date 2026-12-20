import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Button } from "../app/ui/button";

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
  const isConflict = () => props.kind === "conflict";
  return (
    <div class={props.class ?? "my-3 grid gap-2 text-sm [&_p]:m-0"} role="alert">
      <p class={isConflict() ? "m-0 text-ink" : "inline-error"}>{props.message}</p>
      {props.children}
      <Show when={isConflict() || (props.kind === "error" && props.onRetry)}>
        <div class="control-actions flex flex-wrap items-center justify-start gap-2">
          <Show when={isConflict() && props.onDiscard && props.discardLabel}>
            <Button
              variant="quiet"
              size="sm"
              disabled={Boolean(props.saving)}
              onClick={() => props.onDiscard?.()}
            >
              {props.discardLabel}
            </Button>
          </Show>
          <Show when={isConflict() && props.onKeep && props.keepLabel}>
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
