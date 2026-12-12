import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { type TicketFollowUpSource, ticket, ticketRevision } from "#db/schema";
import { attachmentIDs } from "#domain/conversation";
import { requirementDigest } from "#domain/digests";
import { canonicalRequirementContent, requirementContentInput } from "#domain/requirement";
import { createTicketInput } from "#domain/ticket";

// Server-side product authoring. The caller owns the transaction and authorization.
type Database = ReturnType<typeof createDatabase>["db"];
type DocumentAuthor = {
  inputDigest: string;
  authorKind: "human" | "ai";
  proposalEntryId?: string;
};

/** Write immutable authoring snapshots after the caller checks authority, scope and revision bases. */
export async function appendTicketAuthoringIn(
  db: Pick<Database, "insert" | "select" | "execute">,
  input: {
    projectId?: string;
    ticketId: string;
    createdBy: string;
    title: string;
    description: string;
    canonicalContent: string;
    requirement?: { id: string; ordinal: number };
    document?: DocumentAuthor & {
      id: string;
      ordinal: number;
      requirementRevisionId: string | null;
    };
  },
) {
  let resolvedProjectId = input.projectId;
  const resolveProjectId = async () => {
    if (resolvedProjectId) return resolvedProjectId;
    const [row] = await db
      .select({ projectId: ticket.projectId })
      .from(ticket)
      .where(eq(ticket.id, input.ticketId));
    if (!row) throw new Error("Ticket not found");
    resolvedProjectId = row.projectId;
    return resolvedProjectId;
  };
  const contentDigest = requirementDigest(input.canonicalContent);
  if (input.requirement) {
    await db
      .insert(ticketRevision)
      .values({
        id: input.requirement.id,
        ticketId: input.ticketId,
        kind: "requirement",
        ordinal: input.requirement.ordinal,
        canonicalContent: input.canonicalContent,
        contentDigest,
        createdBy: input.createdBy,
      })
      .returning({ id: ticketRevision.id });
    if (attachmentIDs(input.canonicalContent).length)
      await bindAttachmentReferencesIn(db, {
        projectId: await resolveProjectId(),
        actorId: input.createdBy,
        kind: "requirement",
        referenceId: input.requirement.id,
        content: input.canonicalContent,
        shared: true,
      });
  }
  if (input.document) {
    await db
      .insert(ticketRevision)
      .values({
        id: input.document.id,
        ticketId: input.ticketId,
        kind: "document",
        ordinal: input.document.ordinal,
        canonicalContent: input.canonicalContent,
        contentDigest,
        requirementRevisionId: input.document.requirementRevisionId,
        createdBy: input.createdBy,
        authorKind: input.document.authorKind,
        proposalEntryId: input.document.proposalEntryId ?? null,
        meta: {
          title: input.title,
          description: input.description,
          inputDigest: input.document.inputDigest,
        },
      })
      .returning({ id: ticketRevision.id });
    const documentContent = `${input.description}\n${input.canonicalContent}`;
    if (attachmentIDs(documentContent).length)
      await bindAttachmentReferencesIn(db, {
        projectId: await resolveProjectId(),
        actorId: input.createdBy,
        kind: "ticket",
        referenceId: input.document.id,
        content: documentContent,
        shared: true,
      });
  }
  if (input.requirement || input.document) {
    await notifyInvalidation(
      db,
      ticketInvalidationEvents({
        projectId: await resolveProjectId(),
        ticketId: input.ticketId,
        conversation: true,
      }),
    );
  }
}

/** Initial Ticket authoring only. Callers retain command replay, provenance and approval decisions. */
export async function insertInitialTicketIn(
  db: Pick<Database, "insert" | "select" | "execute">,
  input: {
    id: string;
    projectId: string;
    epicId?: string | null;
    sourceTicketId?: string | null;
    followUpSource?: TicketFollowUpSource | null;
    title: string;
    description: string;
    state: "inbox" | "ready";
    createdBy: string;
    // The planning create command checks the saved content itself on replay.
    ignoreExisting?: true;
    authoring?: {
      requirement: { id: string; canonicalContent: string };
      document?: DocumentAuthor & { id: string };
    };
  },
) {
  const insert = db.insert(ticket).values({
    id: input.id,
    projectId: input.projectId,
    epicId: input.epicId ?? null,
    sourceTicketId: input.sourceTicketId ?? null,
    followUpSource: input.followUpSource ?? null,
    title: input.title,
    description: input.description,
    state: input.state,
    createdBy: input.createdBy,
  });
  const created = await (input.ignoreExisting
    ? insert.onConflictDoNothing({ target: ticket.id })
    : insert
  ).returning({ id: ticket.id });
  if (created.length) {
    await bindAttachmentReferencesIn(db, {
      projectId: input.projectId,
      actorId: input.createdBy,
      kind: "ticket",
      referenceId: input.id,
      content: input.description,
      shared: true,
    });
    if (input.authoring)
      await appendTicketAuthoringIn(db, {
        projectId: input.projectId,
        ticketId: input.id,
        createdBy: input.createdBy,
        title: input.title,
        description: input.description,
        canonicalContent: input.authoring.requirement.canonicalContent,
        requirement: { id: input.authoring.requirement.id, ordinal: 1 },
        ...(input.authoring.document
          ? {
              document: {
                ...input.authoring.document,
                ordinal: 1,
                requirementRevisionId: input.authoring.requirement.id,
              },
            }
          : {}),
      });
    await notifyInvalidation(
      db,
      ticketInvalidationEvents({
        projectId: input.projectId,
        ticketId: input.id,
        planning: true,
        conversation: true,
      }),
    );
  }
  return created;
}

const ACCEPTANCE_HEADING =
  /^#{1,3}\s+(?:acceptance\s+criteri(?:a|on)|akzeptanzkriteri(?:en|um))\s*$/i;
const NON_GOAL_HEADING =
  /^#{1,3}\s+(?:out\s+of\s+scope|non[-\s]?goals?|exclusions?|nicht\s+im\s+umfang|außerhalb\s+des\s+umfangs|abgrenzung)\s*$/i;
const ANY_SECTION_HEADING = /^#{1,3}\s+/;
const EMPTY_LIST_MARKER = /^(?:[-*+]|\d+[.)]|[-*+]\s+\[[ xX]\]|\[[ xX]\])$/;
const LIST_ITEM_PREFIX = /^(?:[-*+]\s+\[[ xX]\](?:\s+|$)|[-*+]\s+|\d+[.)]\s+|\[[ xX]\](?:\s+|$))/;
const LIST_LINE_START = /^(?:[-*+]|\d+[.)]|\[[ xX]\])(?:\s|$)/;
const INDENTED_CONTINUATION = /^(?:[ ]{2,}|\t)\S/;
const CHECKBOX_ITEM = /^[-*+]\s+\[[ xX]\]\s+(.+)$/;

function normalizeRequirementLineItem(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || EMPTY_LIST_MARKER.test(trimmed)) return "";
  const stripped = trimmed.replace(LIST_ITEM_PREFIX, "").trim();
  return !stripped || EMPTY_LIST_MARKER.test(stripped) ? "" : stripped;
}

type RequirementParseState = {
  section: "summary" | "acceptance" | "non-goals";
  sawAcceptanceHeading: boolean;
  sawList: boolean;
  sawBlankAfterList: boolean;
  summaryLines: string[];
  acceptanceCriteria: string[];
  nonGoals: string[];
};

function appendSummaryParagraphLine(summaryLines: string[], rawLine: string) {
  if (summaryLines.length > 0 && summaryLines.at(-1)?.trim() !== "") summaryLines.push("");
  summaryLines.push(rawLine);
}

function setRequirementSection(
  state: RequirementParseState,
  next: RequirementParseState["section"],
) {
  state.section = next;
  state.sawList = false;
  state.sawBlankAfterList = false;
}

function consumeRequirementSectionLine(
  state: RequirementParseState,
  rawLine: string,
  trimmed: string,
) {
  if (!trimmed) {
    if (state.sawList) state.sawBlankAfterList = true;
    return;
  }
  const isList = LIST_LINE_START.test(trimmed);
  if (!isList && state.sawBlankAfterList) {
    setRequirementSection(state, "summary");
    appendSummaryParagraphLine(state.summaryLines, rawLine);
    return;
  }
  const target = state.section === "acceptance" ? state.acceptanceCriteria : state.nonGoals;
  if (
    !isList &&
    state.sawList &&
    !state.sawBlankAfterList &&
    INDENTED_CONTINUATION.test(rawLine) &&
    target.length > 0
  ) {
    target[target.length - 1] = `${target[target.length - 1]}\n${trimmed}`;
    return;
  }
  if (isList) {
    state.sawList = true;
    state.sawBlankAfterList = false;
  }
  const item = normalizeRequirementLineItem(rawLine);
  if (item) target.push(item);
}

function extractStandaloneCheckboxes(summaryLines: readonly string[]) {
  const remaining: string[] = [];
  const criteria: string[] = [];
  for (const line of summaryLines) {
    const match = CHECKBOX_ITEM.exec(line.trim());
    const normalized = match?.[1] ? normalizeRequirementLineItem(match[1]) : "";
    if (normalized) criteria.push(normalized);
    else remaining.push(line);
  }
  return criteria.length > 0 && remaining.join("\n").trim().length > 0
    ? { summaryLines: remaining, criteria }
    : undefined;
}

export function parseInitialRequirementMarkdown(markdown: string) {
  const state: RequirementParseState = {
    section: "summary",
    sawAcceptanceHeading: false,
    sawList: false,
    sawBlankAfterList: false,
    summaryLines: [],
    acceptanceCriteria: [],
    nonGoals: [],
  };

  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (ACCEPTANCE_HEADING.test(trimmed)) {
      setRequirementSection(state, "acceptance");
      state.sawAcceptanceHeading = true;
    } else if (NON_GOAL_HEADING.test(trimmed)) {
      setRequirementSection(state, "non-goals");
    } else if (state.section !== "summary" && ANY_SECTION_HEADING.test(trimmed)) {
      setRequirementSection(state, "summary");
      appendSummaryParagraphLine(state.summaryLines, rawLine);
    } else if (state.section === "summary") {
      state.summaryLines.push(rawLine);
    } else {
      consumeRequirementSectionLine(state, rawLine, trimmed);
    }
  }

  let effectiveSummaryLines = state.summaryLines;
  if (!state.sawAcceptanceHeading) {
    const standalone = extractStandaloneCheckboxes(state.summaryLines);
    if (standalone) {
      state.acceptanceCriteria.push(...standalone.criteria);
      effectiveSummaryLines = standalone.summaryLines;
    }
  }

  const parsed = requirementContentInput.safeParse({
    summary: effectiveSummaryLines.join("\n").trim(),
    acceptanceCriteria: state.acceptanceCriteria,
    nonGoals: state.nonGoals,
  });
  if (!parsed.success) return undefined;
  try {
    return {
      requirement: parsed.data,
      canonicalContent: canonicalRequirementContent(parsed.data),
    };
  } catch {
    return undefined;
  }
}

/** The authoritative create command shared by planning sync and Kabiro MCP. */
export async function createPlanningTicketIn(
  db: Pick<Database, "insert" | "select" | "execute">,
  userID: string,
  value: unknown,
) {
  const input = createTicketInput.parse(value);
  const access = z.array(z.object({ allowed: z.boolean() })).parse(
    await db.execute(sql`
    WITH account AS (SELECT user_id, administrator_since FROM kabiro.account_access WHERE user_id=${userID}::uuid
      AND disabled_at IS NULL AND directory_disabled_at IS NULL FOR SHARE),
    membership AS (SELECT user_id FROM kabiro.project_membership
      WHERE project_id=${input.projectId}::uuid AND user_id=${userID}::uuid FOR SHARE),
    project AS (SELECT id FROM kabiro.project WHERE id=${input.projectId}::uuid FOR SHARE)
    SELECT EXISTS(SELECT 1 FROM project) AND EXISTS(SELECT 1 FROM account) AND
      (EXISTS(SELECT 1 FROM account WHERE administrator_since IS NOT NULL)
       OR EXISTS(SELECT 1 FROM membership)) AS allowed
  `),
  );
  if (!access[0]?.allowed) throw new Error("Project not found");
  const state = input.state ?? "inbox";
  const initialRequirement =
    state === "ready" && input.description.trim()
      ? parseInitialRequirementMarkdown(input.description)
      : undefined;
  const authoring = initialRequirement
    ? {
        requirement: {
          id: crypto.randomUUID(),
          canonicalContent: initialRequirement.canonicalContent,
        },
        document: {
          id: crypto.randomUUID(),
          inputDigest: requirementDigest(
            JSON.stringify({
              title: input.title,
              description: input.description,
              canonicalContent: initialRequirement.canonicalContent,
            }),
          ),
          authorKind: "human" as const,
        },
      }
    : undefined;
  const created = await insertInitialTicketIn(db, {
    ...input,
    state,
    createdBy: userID,
    ignoreExisting: true,
    ...(authoring ? { authoring } : {}),
  });
  if (!created.length) {
    const previous = await db
      .select({ id: ticket.id })
      .from(ticket)
      .where(
        and(
          eq(ticket.id, input.id),
          eq(ticket.projectId, input.projectId),
          eq(ticket.createdBy, userID),
          eq(ticket.title, input.title),
          eq(ticket.description, input.description),
          eq(ticket.state, state),
        ),
      );
    if (!previous.length)
      throw new Error(
        "This draft was already created with different content. Open the saved Ticket.",
      );
  }
  return { id: input.id, projectId: input.projectId, title: input.title, state };
}
