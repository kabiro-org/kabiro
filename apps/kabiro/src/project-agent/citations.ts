import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { sourceCitationInput } from "#domain/conversation/conversation";
import { epic, knowledgePage, ticket } from "#db/schema";
import { readableAttachmentIn } from "../attachments/api";
import type { Citation } from "../conversations/api";
import type { ProjectAgentDatabase, ProjectKnowledgeTools } from "./turn-types";

const markdownCodeOrCitation =
  /(?:^|\n)[ \t]*(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\k<fence>[ \t]*(?=\n|$)|$)|(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|([ \t]*)\[\^(\d+)\]([ \t]*)/g;

function nextCharAfterUnsupportedCitations(
  source: string,
  startIndex: number,
  supported: ReadonlySet<number>,
): string {
  let lookahead = source.slice(startIndex);
  for (;;) {
    const next = /^\[\^(\d+)\]/.exec(lookahead);
    if (!next || supported.has(Number(next[1]))) break;
    lookahead = lookahead.slice(next[0].length);
  }
  return lookahead[0] ?? "";
}

function replaceUnsupportedCitation(params: {
  match: string;
  fence: string | undefined;
  ticks: string | undefined;
  before: string | undefined;
  ref: string | undefined;
  after: string | undefined;
  offset: number;
  source: string;
  supported: ReadonlySet<number>;
}): string {
  const { match, fence, ticks, before, ref, after, offset, source, supported } = params;
  if (fence !== undefined || ticks !== undefined || ref === undefined) return match;
  if (supported.has(Number(ref))) return match;
  const lead = before ?? "";
  const trail = after ?? "";
  if (lead && trail) return " ";
  if (lead) {
    const nextChar = nextCharAfterUnsupportedCitations(source, offset + match.length, supported);
    return nextChar && !/[\n.,;:!?)\]}]/.test(nextChar) ? lead : "";
  }
  if (trail && (offset === 0 || source[offset - 1] === "\n")) return "";
  return trail;
}

/**
 * Removes inline [^N] footnote markers outside code blocks/spans when N has no
 * matching validated citation, so valid answers are never discarded because a
 * citation was filtered out or misnumbered.
 */
export function stripUnsupportedCitationReferences(
  message: string,
  citations: readonly Pick<Citation, "reference">[],
): string {
  const supported = new Set(
    citations
      .map((citation) => citation.reference)
      .filter((reference): reference is number => typeof reference === "number"),
  );
  return message.replace(
    markdownCodeOrCitation,
    (
      match,
      fence: string | undefined,
      ticks: string | undefined,
      before: string | undefined,
      ref: string | undefined,
      after: string | undefined,
      offset: number,
      source: string,
    ) =>
      replaceUnsupportedCitation({
        match,
        fence,
        ticks,
        before,
        ref,
        after,
        offset,
        source,
        supported,
      }),
  );
}

function citationKey(citation: Citation) {
  return citation.source === "code"
    ? `code:${citation.id}:${citation.commitSha}:${citation.path}`
    : `${citation.source}:${citation.id}`;
}

export async function validateCitations(
  database: ProjectAgentDatabase,
  knowledge: ProjectKnowledgeTools | undefined,
  input: {
    projectID: string;
    citations: Citation[];
    userID: string;
    readCodeSources: Set<string>;
    projectSources: Set<string>;
  },
) {
  const { projectID, citations, userID, readCodeSources, projectSources } = input;
  const parsed = citations.flatMap((value, index) => {
    const result = sourceCitationInput.safeParse(value);
    return result.success
      ? [{ ...result.data, reference: result.data.reference ?? index + 1 }]
      : [];
  });
  if (!parsed.length) return [];

  const idsFor = (source: "knowledge" | "ticket" | "epic") =>
    parsed.filter((value) => value.source === source).map((value) => value.id);

  const rows = await database.db
    .select({ source: sql<string>`'knowledge'::text`, id: knowledgePage.id })
    .from(knowledgePage)
    .where(
      and(
        eq(knowledgePage.projectId, projectID),
        eq(knowledgePage.state, "active"),
        inArray(knowledgePage.id, idsFor("knowledge")),
      ),
    )
    .unionAll(
      database.db
        .select({ source: sql<string>`'ticket'::text`, id: ticket.id })
        .from(ticket)
        .where(
          and(
            eq(ticket.projectId, projectID),
            isNull(ticket.trashedAt),
            ne(ticket.state, "cancelled"),
            isNull(ticket.convertedToEpicId),
            inArray(ticket.id, idsFor("ticket")),
          ),
        ),
    )
    .unionAll(
      database.db
        .select({ source: sql<string>`'epic'::text`, id: epic.id })
        .from(epic)
        .where(and(eq(epic.projectId, projectID), inArray(epic.id, idsFor("epic")))),
    );

  const allowed = new Set(
    rows.map((row) => `${row.source}:${row.id}`).filter((key) => projectSources.has(key)),
  );

  for (const citation of parsed) {
    if (citation.source === "attachment") {
      if (!projectSources.has(`attachment:${citation.id}`)) continue;
      const asset = await database.client.begin((tx) =>
        readableAttachmentIn(tx, userID, citation.id),
      );
      if (asset.projectId === projectID && asset.state === "ready")
        allowed.add(`attachment:${asset.id}`);
      continue;
    }
    if (citation.source === "code" && citation.id === projectID) {
      if (!knowledge || !readCodeSources.has(`${citation.commitSha}:${citation.path}`)) continue;
      await knowledge.code(
        projectID,
        { commitSha: citation.commitSha, path: citation.path, startLine: 1, lineCount: 1 },
        userID,
      );
      allowed.add(citationKey(citation));
    }
  }

  return parsed.filter((value) => allowed.has(citationKey(value)));
}
