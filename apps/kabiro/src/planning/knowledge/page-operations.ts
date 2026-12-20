import { and, asc, desc, eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { DbExecutor } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage } from "#db/schema";
import { knowledgeEditInput, movePageOrder } from "#domain/knowledge";
import { canDevelopIn, projectDevelopmentAuthorityIn } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { knowledgePageIconInput, moveKnowledgePageInput } from "../board/contracts";
import type { KnowledgeSearchResult } from "./contracts";
import {
  isMarkdownDocument,
  type KnowledgeDatabase,
  type KnowledgeRepository,
  repositoryTitle,
} from "./repository-source";

export type KnowledgeEdit = typeof knowledgeEditInput._output;

export async function editKnowledgeIn(
  db: DbExecutor,
  pageID: string,
  input: KnowledgeEdit,
  userID: string,
  revisionID: string = crypto.randomUUID(),
) {
  knowledgeEditInput.parse(input);
  const activePage = and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active"));
  const [page] = await db
    .select({
      projectId: knowledgePage.projectId,
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      revisionId: knowledgePage.currentRevisionId,
      version: knowledgePage.version,
    })
    .from(knowledgePage)
    .where(activePage);
  if (!page) throw new CommandError("not-found", "Wiki page not found");
  await projectAuthorityIn(db, userID, page.projectId);
  if (page.title === input.title && page.body === input.body)
    return {
      id: pageID,
      version: page.version,
      title: page.title,
      body: page.body,
      revisionId: page.revisionId,
    };
  if (page.version !== input.expectedVersion)
    throw new CommandError("conflict", "Wiki Page changed. Reload it before saving.");
  await bindAttachmentReferencesIn(db, {
    projectId: page.projectId,
    actorId: userID,
    content: input.body,
    shared: true,
  });
  const [updated] = await db
    .update(knowledgePage)
    .set({
      title: input.title,
      currentBody: input.body,
      currentRevisionId: revisionID,
      version: expression`${knowledgePage.version}+1`,
      updatedAt: expression`now()`,
      updatedBy: userID,
    })
    .where(and(activePage, eq(knowledgePage.version, input.expectedVersion)))
    .returning({ id: knowledgePage.id });
  if (!updated) throw new CommandError("conflict", "Wiki Page changed. Reload it before saving.");
  await notifyInvalidation(db, { projectId: page.projectId, scope: "knowledge" });
  return {
    id: pageID,
    version: page.version + 1,
    title: input.title,
    body: input.body,
    revisionId: revisionID,
  };
}

export async function moveKnowledgePage(
  db: DbExecutor,
  userID: string,
  rawArgs: z.input<typeof moveKnowledgePageInput>,
) {
  const args = moveKnowledgePageInput.parse(rawArgs);
  await projectAuthorityIn(db, userID, args.projectId);
  const pages = await db.query.knowledgePage.findMany({
    columns: { id: true, parentId: true, sortOrder: true, version: true, title: true },
    where: { projectId: args.projectId, state: "active" },
  });
  const current = pages.find((page) => page.id === args.pageId);
  if (!current || current.version !== args.expectedVersion)
    throw new CommandError("conflict", "Wiki page order changed. Try again.");
  let order: string[];
  try {
    order = movePageOrder(pages, args.pageId, args.parentId, args.beforeId);
  } catch (cause) {
    if (cause instanceof CommandError) throw cause;
    const msg = cause instanceof Error ? cause.message : "Wiki page move failed";
    throw new CommandError(
      msg.includes("not found") ? "not-found" : msg.includes("cycle") ? "conflict" : "invalid",
      msg,
    );
  }
  const byId = new Map(pages.map((page) => [page.id, page]));
  const updates: Array<{ id: string; sortOrder: number }> = [];
  let nextVersion = current.version;
  for (const [sortOrder, id] of order.entries()) {
    const page = byId.get(id);
    if (page && (page.sortOrder !== sortOrder || page.parentId !== args.parentId)) {
      updates.push({ id, sortOrder });
      if (id === args.pageId) nextVersion = page.version + 1;
    }
  }
  if (updates.length > 0) {
    const now = new Date();
    await Promise.all(
      updates.map((u) =>
        db
          .update(knowledgePage)
          .set({
            parentId: args.parentId,
            sortOrder: u.sortOrder,
            version: expression`${knowledgePage.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(knowledgePage.id, u.id),
              eq(knowledgePage.projectId, args.projectId),
              eq(knowledgePage.state, "active"),
            ),
          ),
      ),
    );
    await notifyInvalidation(db, { projectId: args.projectId, scope: "knowledge" });
  }
  return { pageId: args.pageId, parentId: args.parentId, version: nextVersion };
}

export async function setKnowledgePageIcon(
  db: DbExecutor,
  userID: string,
  rawArgs: z.input<typeof knowledgePageIconInput>,
) {
  const args = knowledgePageIconInput.parse(rawArgs);
  await projectAuthorityIn(db, userID, args.projectId);
  const [updated] = await db
    .update(knowledgePage)
    .set({
      icon: args.icon,
      version: expression`CASE WHEN ${knowledgePage.icon} = ${args.icon} THEN ${knowledgePage.version} ELSE ${knowledgePage.version} + 1 END`,
      updatedAt: expression`CASE WHEN ${knowledgePage.icon} = ${args.icon} THEN ${knowledgePage.updatedAt} ELSE now() END`,
    })
    .where(
      and(
        eq(knowledgePage.id, args.pageId),
        eq(knowledgePage.projectId, args.projectId),
        eq(knowledgePage.state, "active"),
      ),
    )
    .returning({ id: knowledgePage.id, icon: knowledgePage.icon, version: knowledgePage.version });
  if (!updated) throw new CommandError("not-found", "Wiki page not found.");
  await notifyInvalidation(db, { projectId: args.projectId, scope: "knowledge" });
  return { pageId: updated.id, icon: updated.icon, version: updated.version };
}

const STOP_WORDS = new Set(["about", "from", "have", "that", "this", "what", "which"]);

export function searchExpression(value: string) {
  const terms = [
    ...new Set(
      value
        .toLocaleLowerCase()
        .match(/[\p{L}\p{N}]{3,}/gu)
        ?.filter((term) => !STOP_WORDS.has(term)) ?? [],
    ),
  ].slice(0, 12);
  return terms.length ? terms.join(" | ") : value.replaceAll(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function searchSnippet(body: string, terms: readonly string[]) {
  const text = body
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll(/[#*`>|]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  const lower = text.toLocaleLowerCase();
  const positions = terms.map((term) => lower.indexOf(term)).filter((p) => p >= 0);
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 50);
  const excerpt = text.slice(start, start + 180);
  return `${start ? "…" : ""}${excerpt}${start + excerpt.length < text.length ? "…" : ""}`;
}

export function createKnowledgePages(database: KnowledgeDatabase, repository: KnowledgeRepository) {
  async function searchDocuments(projectID: string, terms: string[]) {
    const current = await repository.inventory(projectID);
    const matches: Array<KnowledgeSearchResult & { rank: number }> = [];
    for (const file of current.files) {
      if (!isMarkdownDocument(file)) continue;
      const title = repositoryTitle(file.path);
      if (!terms.every((t) => `${file.path} ${title}`.toLocaleLowerCase().includes(t))) continue;
      matches.push({
        id: `document:${file.path}`,
        kind: "document",
        title,
        path: file.path,
        snippet: file.path,
        rank: terms.every((t) => title.toLocaleLowerCase().includes(t)) ? 2 : 1,
      });
    }
    return matches.sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path)).slice(0, 50);
  }

  return {
    edit: (pageID: string, input: KnowledgeEdit, userID: string) =>
      database.db.transaction((tx) => editKnowledgeIn(tx, pageID, input, userID)),
    archive: (pageID: string, expectedVersion: number, userID: string) =>
      database.db.transaction(async (tx) => {
        const [scope] = await tx
          .select({ projectId: knowledgePage.projectId })
          .from(knowledgePage)
          .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")));
        if (!scope) throw new CommandError("not-found", "Wiki page not found");
        await projectAuthorityIn(tx, userID, scope.projectId);
        const bump = {
          version: expression`${knowledgePage.version}+1`,
          updatedAt: expression`now()`,
        };
        const [archived] = await tx
          .update(knowledgePage)
          .set({ state: "archived", ...bump })
          .where(
            and(
              eq(knowledgePage.id, pageID),
              eq(knowledgePage.version, expectedVersion),
              eq(knowledgePage.state, "active"),
            ),
          )
          .returning({ id: knowledgePage.id, parentId: knowledgePage.parentId });
        if (!archived)
          throw new CommandError("conflict", "Wiki page changed. Refresh before archiving.");
        await tx
          .update(knowledgePage)
          .set({ parentId: archived.parentId, ...bump })
          .where(and(eq(knowledgePage.parentId, pageID), eq(knowledgePage.state, "active")));
        await notifyInvalidation(tx, { projectId: scope.projectId, scope: "knowledge" });
        return { id: archived.id };
      }),
    async sources(pageID: string, userID: string) {
      const [page] = await database.db
        .select({ projectId: knowledgePage.projectId, citations: knowledgePage.citations })
        .from(knowledgePage)
        .where(eq(knowledgePage.id, pageID));
      if (!page) throw new CommandError("not-found", "Wiki page not found");
      await projectDevelopmentAuthorityIn(database.db, userID, page.projectId);
      return { citations: page.citations };
    },
    async search(projectID: string, query: string, userID: string) {
      const develop = await canDevelopIn(database.db, userID, projectID);
      const text = query.trim();
      if (!text) return [];
      const vector = expression`to_tsvector('simple',${knowledgePage.title}||' '||${knowledgePage.currentBody})`;
      const rank = expression<number>`ts_rank(${vector},plainto_tsquery('simple',${text}))`.as(
        "rank",
      );
      const pages = await database.db
        .select({
          id: knowledgePage.id,
          slug: knowledgePage.slug,
          title: knowledgePage.title,
          headline: expression<string>`ts_headline('simple', ${knowledgePage.currentBody}, plainto_tsquery('simple', ${text}), 'MaxWords=32, MinWords=12, StartSel=, StopSel=, ShortWord=2')`,
          rank,
        })
        .from(knowledgePage)
        .where(
          and(
            eq(knowledgePage.projectId, projectID),
            eq(knowledgePage.state, "active"),
            expression`${vector} @@ plainto_tsquery('simple',${text})`,
          ),
        )
        .orderBy(desc(rank), asc(knowledgePage.title), asc(knowledgePage.id))
        .limit(30);
      const terms = text.toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const results = pages.map((p) => ({
        id: p.id,
        kind: "page" as const,
        title: p.title,
        path: p.slug,
        snippet: searchSnippet(
          p.headline ?? (p as { currentBody?: string }).currentBody ?? "",
          terms,
        ),
        rank: Number(p.rank),
      }));
      return (develop ? [...results, ...(await searchDocuments(projectID, terms))] : results)
        .sort(
          (a, b) =>
            Number(b.kind === "page") - Number(a.kind === "page") ||
            b.rank - a.rank ||
            a.title.localeCompare(b.title) ||
            a.id.localeCompare(b.id),
        )
        .slice(0, 50)
        .map(({ rank: _, ...result }): KnowledgeSearchResult => result);
    },
  };
}
