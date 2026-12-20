import { type ParentProps, Show } from "solid-js";
import { createKabiroReadsContext, KabiroReads, type PreloadStore } from "./reads";

function ScopedReadProvider(
  props: ParentProps & {
    userId: string | undefined;
    preloads?: PreloadStore | undefined;
  },
) {
  const value = createKabiroReadsContext({
    ...(props.userId ? { userId: props.userId } : {}),
    ...(props.preloads ? { preloads: props.preloads } : {}),
  });
  return <KabiroReads value={value}>{props.children}</KabiroReads>;
}

export function KabiroReadProvider(
  props: ParentProps & {
    userId?: string | undefined;
    preloads?: PreloadStore | undefined;
  },
) {
  let prevUserId: string | undefined;
  return (
    <Show when={props.userId ?? "__anon__"} keyed>
      {(identity) => {
        const nextUserId = identity === "__anon__" ? undefined : identity;
        if (prevUserId !== undefined && prevUserId !== nextUserId) props.preloads?.clear();
        prevUserId = nextUserId;
        return (
          <ScopedReadProvider userId={nextUserId} preloads={props.preloads}>
            {props.children}
          </ScopedReadProvider>
        );
      }}
    </Show>
  );
}
