import { and, asc, desc, eq, ilike, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { knowledgePage } from "#db/schema";
import { projectAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";
import { iso } from "./external-factory-tickets";
import type { ExternalToolContext } from "./external-schemas";

function buildSnippet(body: string, rawQuery: string): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const terms = rawQuery
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  const lower = normalized.toLowerCase();
  let matchIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) matchIndex = idx;
  }
  if (matchIndex === -1) return normalized.slice(0, 220);
  const start = Math.max(0, matchIndex - 60);
  const end = Math.min(normalized.length, start + 220);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

const listWikiInput = z.strictObject({
  projectID: z.uuid(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(100).default(50),
});

const readWikiInput = z.strictObject({
  pageID: z.uuid(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(32768).default(16384),
});

const searchWikiInput = z.strictObject({
  projectID: z.uuid(),
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().positive().max(50).default(20),
});

async function listWikiPages(ctx: ExternalToolContext, input: z.infer<typeof listWikiInput>) {
  const { database } = ctx.services;
  await database.client.begin((sql) => projectAuthorityIn(sql, ctx.actor.userID, input.projectID));
  const db = drizzleTransaction(database.client);
  const rows = await db
    .select({
      pageID: knowledgePage.id,
      projectID: knowledgePage.projectId,
      slug: knowledgePage.slug,
      title: knowledgePage.title,
      parentID: knowledgePage.parentId,
      sortOrder: knowledgePage.sortOrder,
      version: knowledgePage.version,
      sourceCommitSha: knowledgePage.sourceCommitSha,
      updatedAt: knowledgePage.updatedAt,
    })
    .from(knowledgePage)
    .where(and(eq(knowledgePage.projectId, input.projectID), eq(knowledgePage.state, "active")))
    .orderBy(asc(knowledgePage.sortOrder), asc(knowledgePage.title), asc(knowledgePage.id))
    .offset(input.offset)
    .limit(input.limit + 1);
  return {
    pages: rows.slice(0, input.limit).map((row) => ({
      ...row,
      updatedAt: iso(row.updatedAt),
    })),
    nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
  };
}

async function readWikiPage(ctx: ExternalToolContext, input: z.infer<typeof readWikiInput>) {
  const { database } = ctx.services;
  const db = drizzleTransaction(database.client);
  const [page] = await db
    .select({
      id: knowledgePage.id,
      projectId: knowledgePage.projectId,
      slug: knowledgePage.slug,
      title: knowledgePage.title,
      version: knowledgePage.version,
      currentBody: knowledgePage.currentBody,
      sourceCommitSha: knowledgePage.sourceCommitSha,
      citations: knowledgePage.citations,
      updatedAt: knowledgePage.updatedAt,
    })
    .from(knowledgePage)
    .where(and(eq(knowledgePage.id, input.pageID), eq(knowledgePage.state, "active")));
  if (!page) throw new CommandError("not-found", "Wiki page not found");
  await database.client.begin((sql) => projectAuthorityIn(sql, ctx.actor.userID, page.projectId));
  const end = Math.min(page.currentBody.length, input.offset + input.limit);
  return {
    pageID: page.id,
    projectID: page.projectId,
    slug: page.slug,
    title: page.title,
    version: page.version,
    sourceCommitSha: page.sourceCommitSha,
    citations: page.citations,
    updatedAt: iso(page.updatedAt),
    content: page.currentBody.slice(input.offset, end),
    offset: input.offset,
    totalChars: page.currentBody.length,
    nextOffset: end < page.currentBody.length ? end : null,
  };
}

async function searchWikiPages(ctx: ExternalToolContext, input: z.infer<typeof searchWikiInput>) {
  const { database } = ctx.services;
  await database.client.begin((sql) => projectAuthorityIn(sql, ctx.actor.userID, input.projectID));
  const db = drizzleTransaction(database.client);
  const likePattern = `%${input.query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  const rows = await db
    .select({
      pageID: knowledgePage.id,
      slug: knowledgePage.slug,
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      sourceCommitSha: knowledgePage.sourceCommitSha,
      updatedAt: knowledgePage.updatedAt,
    })
    .from(knowledgePage)
    .where(
      and(
        eq(knowledgePage.projectId, input.projectID),
        eq(knowledgePage.state, "active"),
        or(
          query<boolean>`to_tsvector('simple'::regconfig, (${knowledgePage.title} || ' '::text) || ${knowledgePage.currentBody}) @@ plainto_tsquery('simple'::regconfig, ${input.query})`,
          ilike(knowledgePage.title, likePattern),
          ilike(knowledgePage.slug, likePattern),
          ilike(knowledgePage.currentBody, likePattern),
        ),
      ),
    )
    .orderBy(desc(knowledgePage.updatedAt), asc(knowledgePage.id))
    .limit(input.limit);
  return {
    results: rows.map((row) => ({
      pageID: row.pageID,
      slug: row.slug,
      title: row.title,
      snippet: buildSnippet(row.body, input.query),
      sourceCommitSha: row.sourceCommitSha,
      updatedAt: iso(row.updatedAt),
    })),
  };
}

export function registerFactoryWikiTools(ctx: ExternalToolContext) {
  ctx.tool(
    "listWikiPages",
    "List active Project Wiki pages without starting compute or inference.",
    listWikiInput,
    false,
    (input) => listWikiPages(ctx, input),
  );

  ctx.tool(
    "readWikiPage",
    "Read a bounded slice of an active Project Wiki page's markdown content and source citations. Starts neither compute nor inference.",
    readWikiInput,
    false,
    (input) => readWikiPage(ctx, input),
  );

  ctx.tool(
    "searchWiki",
    "Search active Project Wiki pages by keyword without starting compute or inference.",
    searchWikiInput,
    false,
    (input) => searchWikiPages(ctx, input),
  );
}
