import { createFileRoute } from "@tanstack/solid-router";

export const Route = createFileRoute("/inbox")({
  staticData: { view: "inbox" },
  head: () => ({ meta: [{ title: "Inbox · Kabiro" }] }),
});
