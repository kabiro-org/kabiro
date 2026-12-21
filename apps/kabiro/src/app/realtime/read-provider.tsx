import { type ParentProps, Show } from "solid-js";
import { createKabiroReadsContext, KabiroReads } from "./reads";

export function KabiroReadProvider(props: ParentProps & { userId?: string | undefined }) {
  return (
    <Show when={props.userId ?? "__anon__"} keyed>
      {(identity) => (
        <KabiroReads
          value={createKabiroReadsContext(identity === "__anon__" ? {} : { userId: identity })}
        >
          {props.children}
        </KabiroReads>
      )}
    </Show>
  );
}
