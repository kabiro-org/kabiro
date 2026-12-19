import { createFileRoute } from "@tanstack/solid-router";
import { z } from "zod";
import { prefetchIntoCache } from "../app/realtime/cache";
import { getTicketDetail } from "../platform/server-functions/planning";

const uuidSchema = z.uuid();

export const Route = createFileRoute("/projects/$projectId/tickets/$ticketId")({
  staticData: { view: "ticket" },
  loader: ({ context, params }) => {
    if (
      !context.sessionUserId ||
      !uuidSchema.safeParse(params.projectId).success ||
      !uuidSchema.safeParse(params.ticketId).success
    )
      return;
    void prefetchIntoCache(
      context.queryCache,
      `ticket-detail:${params.projectId}:${params.ticketId}`,
      (signal) => getTicketDetail({ signal, data: params.ticketId }),
    );
  },
});
