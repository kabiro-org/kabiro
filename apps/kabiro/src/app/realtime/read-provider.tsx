import { type ParentProps, Show } from "solid-js";
import { createKabiroReadsContext, KabiroReads, type LiveQueryCache } from "./reads";

function ScopedReadProvider(
  props: ParentProps & { userId: string | undefined; cache?: LiveQueryCache | undefined },
) {
  const value = createKabiroReadsContext({
    ...(props.userId ? { userId: props.userId } : {}),
    ...(props.cache ? { cache: props.cache } : {}),
  });
  return <KabiroReads value={value}>{props.children}</KabiroReads>;
}

export function KabiroReadProvider(
  props: ParentProps & { userId?: string | undefined; cache?: LiveQueryCache | undefined },
) {
  let prevUserId: string | undefined;
  return (
    <Show when={props.userId ?? "__anon__"} keyed>
      {(identity) => {
        const nextUserId = identity === "__anon__" ? undefined : identity;
        if (prevUserId !== undefined && prevUserId !== nextUserId) props.cache?.clear();
        prevUserId = nextUserId;
        return (
          <ScopedReadProvider userId={nextUserId} cache={props.cache}>
            {props.children}
          </ScopedReadProvider>
        );
      }}
    </Show>
  );
}
