import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { ticket, userDesktopState } from "#db/schema";
import type { createAccessController } from "../access/api";
import {
  type DesktopState,
  type desktopStateInput,
  desktopStateSchema,
  orchestratorReceiptSchema,
} from "./contracts";

export type { DesktopState, PersistedReceipt } from "./contracts";
export { desktopStateInput, desktopStateSchema, orchestratorReceiptSchema } from "./contracts";

const defaultDesktopState: DesktopState = {
  chatOpen: false,
  activeThreadTicketId: null,
  completedReceipts: [],
};

export function createDesktopStateController(
  database: ReturnType<typeof createDatabase>,
  access: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) {
  return {
    async get(userID: string, projectID: string): Promise<DesktopState> {
      await access.requireProject(userID, projectID);
      const [row] = await database.db
        .select({
          chatOpen: userDesktopState.chatOpen,
          activeThreadTicketId: userDesktopState.activeThreadTicketId,
          completedReceipts: userDesktopState.completedReceipts,
        })
        .from(userDesktopState)
        .where(and(eq(userDesktopState.userId, userID), eq(userDesktopState.projectId, projectID)));
      if (!row) return defaultDesktopState;
      const parsedReceipts = z
        .array(orchestratorReceiptSchema)
        .max(12)
        .safeParse(row.completedReceipts);
      return {
        chatOpen: row.chatOpen,
        activeThreadTicketId: row.activeThreadTicketId ?? null,
        completedReceipts: parsedReceipts.success ? parsedReceipts.data : [],
      };
    },

    async save(
      userID: string,
      projectID: string,
      input: z.output<typeof desktopStateInput>,
    ): Promise<DesktopState> {
      await access.requireProject(userID, projectID);
      let activeThreadTicketId = input.activeThreadTicketId;
      if (activeThreadTicketId) {
        const [ownedTicket] = await database.db
          .select({ id: ticket.id })
          .from(ticket)
          .where(
            and(
              eq(ticket.id, activeThreadTicketId),
              eq(ticket.projectId, projectID),
              isNull(ticket.trashedAt),
              isNull(ticket.convertedToEpicId),
            ),
          );
        if (!ownedTicket) activeThreadTicketId = null;
      }
      const completedReceipts = input.completedReceipts.slice(0, 12).map((entry) => ({
        id: entry.id,
        ticketId: entry.ticketId ?? null,
        ref: entry.ref ?? null,
        label: entry.label,
        completedAt: entry.completedAt,
      }));
      const [saved] = await database.db
        .insert(userDesktopState)
        .values({
          userId: userID,
          projectId: projectID,
          chatOpen: input.chatOpen,
          activeThreadTicketId,
          completedReceipts,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [userDesktopState.userId, userDesktopState.projectId],
          set: {
            chatOpen: input.chatOpen,
            activeThreadTicketId,
            completedReceipts,
            updatedAt: new Date(),
          },
        })
        .returning({
          chatOpen: userDesktopState.chatOpen,
          activeThreadTicketId: userDesktopState.activeThreadTicketId,
          completedReceipts: userDesktopState.completedReceipts,
        });
      return desktopStateSchema.parse({
        chatOpen: saved?.chatOpen ?? input.chatOpen,
        activeThreadTicketId: saved?.activeThreadTicketId ?? activeThreadTicketId,
        completedReceipts: saved?.completedReceipts ?? completedReceipts,
      });
    },
  };
}
