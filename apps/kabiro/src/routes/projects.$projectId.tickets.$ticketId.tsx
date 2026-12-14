import { createFileRoute } from "@tanstack/solid-router";

export const Route = createFileRoute("/projects/$projectId/tickets/$ticketId")({
  staticData: { view: "ticket" },
});
