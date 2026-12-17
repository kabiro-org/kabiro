import { and, asc, desc, eq, sql as expression } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage } from "#db/schema";
import type { knowledgeEditInput } from "#domain/knowledge";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { KnowledgeSearchResult } from "./contracts";
import { editKnowledge } from "./edit";
import {
  isMarkdownDocument,
  type KnowledgeDatabase,
  type KnowledgeRepository,
  repositoryTitle,
} from "./repository-source";

const STOP_WORDS = new Set(["about", "from", "have", "that", "this", "what", "which"]);
const MAX_DOCUMENT_SEARCH_RESULTS = 50;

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

export type KnowledgeEdit = typeof knowledgeEditInput._output;

export function createKnowledgePages(
  database: KnowledgeDatabase,
  repository: KnowledgeRepository,
  providedAccess?: Pick<
    ReturnType<typeof createAccessController>,
    "requireDevelopment" | "canDevelop"
  >,
) {
  const access = providedAccess ?? createAccessController(database);
  const edit = (pageID: string, input: KnowledgeEdit, userID: string) =>
    editKnowledge(database, pageID, input, userID);

  async function requirePage(pageID: string) {
    const [page] = await database.db
      .select({
        projectId: knowledgePage.projectId,
        citations: knowledgePage.citations,
      })
      .from(knowledgePage)
      .where(eq(knowledgePage.id, pageID));
    if (!page) throw new CommandError("not-found", "Wiki page not found");
    return page;
  }

  async function searchDocuments(projectID: string, terms: string[]) {
    const current = await repository.inventory(projectID);
    const matches: Array<KnowledgeSearchResult & { rank: number }> = [];
    for (const file of current.files) {
      if (!isMarkdownDocument(file)) continue;
      const title = repositoryTitle(file.path);
      const heading = `${file.path} ${title}`.toLocaleLowerCase();
      if (!terms.every((t) => heading.includes(t))) continue;
      const titleLower = title.toLocaleLowerCase();
      matches.push({
        id: `document:${file.path}`,
        kind: "document",
        title,
        path: file.path,
        snippet: file.path,
        rank: terms.every((t) => titleLower.includes(t)) ? 2 : 1,
      });
    }
    return matches
      .sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path))
      .slice(0, MAX_DOCUMENT_SEARCH_RESULTS);
  }

  return {
    edit,
    async archive(pageID: string, expectedVersion: number, userID: string) {
      return database.client.begin(async (tx) => {
        const db = drizzleTransaction(tx);
        const [scope] = await db
          .select({ projectId: knowledgePage.projectId })
          .from(knowledgePage)
          .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")));
        if (!scope) throw new CommandError("not-found", "Wiki page not found");
        await projectAuthorityIn(tx, userID, scope.projectId);
        const bump = {
          version: expression`${knowledgePage.version}+1`,
          updatedAt: expression`now()`,
        };
        const [archived] = await db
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
        await db
          .update(knowledgePage)
          .set({ parentId: archived.parentId, ...bump })
          .where(and(eq(knowledgePage.parentId, pageID), eq(knowledgePage.state, "active")));
        await notifyInvalidation(db, { projectId: scope.projectId, scope: "knowledge" });
        return { id: archived.id };
      });
    },
    async sources(pageID: string, userID: string) {
      const page = await requirePage(pageID);
      await access.requireDevelopment(userID, page.projectId);
      return { citations: page.citations };
    },
    async search(projectID: string, query: string, userID: string) {
      const develop = await access.canDevelop(userID, projectID);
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
          currentBody: knowledgePage.currentBody,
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
        snippet: searchSnippet(p.currentBody, terms),
        rank: Number(p.rank),
      }));
      const combined = develop
        ? [...results, ...(await searchDocuments(projectID, terms))]
        : results;
      return combined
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
