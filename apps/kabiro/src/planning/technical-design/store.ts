import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { ticket } from "#db/schema";
import {
  requirementContentInput,
  type TechnicalDesignContent,
  technicalDesignContentInput,
  validateTechnicalDesignCoverage,
} from "#domain/requirement";
import { activeRuns } from "../../agents/active-runs";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export async function readPreviousTechnicalDesign(
  database: ReturnType<typeof createDatabase>,
  ticketID: string,
): Promise<{ design: string; previousRequirement: string | null } | undefined> {
  const [row] = await database.db
    .select({
      design: ticket.technicalDesign,
      previousRequirement: ticket.currentContent,
    })
    .from(ticket)
    .where(eq(ticket.id, ticketID))
    .limit(1);
  return row?.design
    ? { design: row.design, previousRequirement: row.previousRequirement ?? null }
    : undefined;
}

export const technicalPlanningOutstandingIn = (ticketID: string) =>
  activeRuns.byTicket(ticketID)?.kind === "plan";

function parseCompleteRequirement(raw: string | null) {
  if (!raw) return undefined;
  try {
    const parsed = requirementContentInput.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export async function saveTechnicalDesignIn(
  db: DbExecutor,
  input: {
    ticketID: string;
    userID: string;
    sourceCommit?: string | null;
    content: TechnicalDesignContent;
  },
): Promise<void> {
  const [savedTicket] = await db
    .select({
      projectID: ticket.projectId,
      currentContent: ticket.currentContent,
      technicalDesignCommit: ticket.technicalDesignCommit,
      closed: expression<boolean>`${ticket.trashedAt} IS NOT NULL OR ${ticket.convertedToEpicId} IS NOT NULL OR ${ticket.state} IN ('cancelled','done') OR ${ticket.requirementApprovedAt} IS NOT NULL`,
    })
    .from(ticket)
    .where(eq(ticket.id, input.ticketID));
  if (!savedTicket) throw new CommandError("not-found", "Ticket not found.");
  await projectDevelopmentAuthorityIn(db, input.userID, savedTicket.projectID);
  const content = technicalDesignContentInput.parse(input.content);
  const canonical = JSON.stringify(content);
  if (Buffer.byteLength(canonical) > 96 * 1024)
    throw new CommandError(
      "conflict",
      "Shorten the technical design before saving. Your draft is retained.",
    );
  const requirement = parseCompleteRequirement(savedTicket.currentContent);
  if (savedTicket.closed || !requirement)
    throw new CommandError(
      "conflict",
      "The Ticket changed. Plan against the current product specification.",
    );
  try {
    validateTechnicalDesignCoverage(content, requirement.acceptanceCriteria);
  } catch {
    throw new CommandError(
      "conflict",
      "Map every product acceptance criterion to a concrete validation check.",
    );
  }
  await db
    .update(ticket)
    .set({
      technicalDesign: canonical,
      technicalDesignCommit:
        input.sourceCommit === undefined ? savedTicket.technicalDesignCommit : input.sourceCommit,
      updatedAt: new Date(),
    })
    .where(eq(ticket.id, input.ticketID));
  await notifyInvalidation(
    db,
    ticketInvalidationEvents({
      projectId: savedTicket.projectID,
      ticketId: input.ticketID,
      audience: "developer",
      conversation: true,
    }),
  );
}
