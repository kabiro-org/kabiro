import type { ParentProps } from "solid-js";
import { createKabiroReadsContext, KabiroReads, type LiveQueryCache } from "./reads";

export function KabiroReadProvider(
  props: ParentProps & { userId?: string | undefined; cache?: LiveQueryCache | undefined },
) {
  const value = createKabiroReadsContext({
    userId: () => props.userId,
    ...(props.cache ? { cache: props.cache } : {}),
  });
  return <KabiroReads value={value}>{props.children}</KabiroReads>;
}
