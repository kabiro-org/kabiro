import { createFileRoute } from "@tanstack/solid-router";
import { prefetchIntoCache } from "../app/realtime/cache";
import { getInbox } from "../platform/server-functions/planning";

export const Route = createFileRoute("/inbox")({
  staticData: { view: "inbox" },
  head: () => ({ meta: [{ title: "Inbox · Kabiro" }] }),
  loader: ({ context }) => {
    if (!context.sessionUserId) return;
    void prefetchIntoCache(context.queryCache, "inbox:main", (signal) => getInbox({ signal }));
  },
});
