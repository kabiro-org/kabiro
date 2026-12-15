import { and, asc, desc, eq, sql as expression } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage, project as projectTable } from "#db/schema";
import type { knowledgeEditInput } from "#domain/knowledge";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { editKnowledge } from "./edit";
import {
  createAsyncCache,
  isMarkdownDocument,
  type KnowledgeDatabase,
  type KnowledgeRepository,
  repositoryTitle,
} from "./repository-source";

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

type SearchCacheEntry = { path: string; sha: string; title: string; body: string };
const loweredIndex = new WeakMap<SearchCacheEntry, { heading: string; full: string }>();
const indexedText = (doc: SearchCacheEntry) => {
  let cached = loweredIndex.get(doc);
  if (!cached) {
    const heading = `${doc.path} ${doc.title}`.toLocaleLowerCase();
    cached = { heading, full: `${heading} ${doc.body.toLocaleLowerCase()}` };
    loweredIndex.set(doc, cached);
  }
  return cached;
};

function createDocumentSearchCache() {
  const cache = createAsyncCache<SearchCacheEntry[]>(32, 32 * 1024 * 1024);
  return {
    get: (key: string, load: () => Promise<SearchCacheEntry[]>) =>
      cache(key, load, {
        bytes: (docs) => docs.reduce((total, doc) => total + Buffer.byteLength(doc.body), 0),
        limit: 16 * 1024 * 1024,
        error: "Repository documents exceed the full-text search size limit.",
      }),
  };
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
  const documentSearchCache = createDocumentSearchCache();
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
    const files = current.files.filter(isMarkdownDocument);
    if (files.length > 2_000 || files.reduce((t, f) => t + f.size, 0) > 16 * 1024 * 1024)
      throw new CommandError(
        "unavailable",
        "Repository documents exceed the full-text search size limit.",
      );
    const corpus = await documentSearchCache.get(
      `${current.project.repositoryURL}:${current.commitSha}`,
      async () => {
        const read: SearchCacheEntry[] = [];
        await runBounded(files, 16, async (file) => {
          const { body } = await repository.documentContent(current, file.path);
          read.push({ path: file.path, sha: file.sha, title: repositoryTitle(file.path), body });
        });
        return read.sort((a, b) => a.path.localeCompare(b.path));
      },
    );
    return corpus.flatMap((doc) => {
      const idx = indexedText(doc);
      if (!terms.every((t) => idx.full.includes(t))) return [];
      return [
        {
          id: `document:${doc.path}`,
          kind: "document" as const,
          title: doc.title,
          path: doc.path,
          snippet: searchSnippet(doc.body, terms),
          rank: terms.every((t) => idx.heading.includes(t)) ? 2 : 0.5,
        },
      ];
    });
  }

  return {
    edit,
    async archive(pageID: string, expectedVersion: number, userID: string) {
      return database.client.begin(async (tx) => {
        const db = drizzleTransaction(tx);
        const [scope] = await db
          .select({ projectId: knowledgePage.projectId, parentId: knowledgePage.parentId })
          .from(knowledgePage)
          .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")));
        if (!scope) throw new CommandError("not-found", "Wiki page not found");
        await projectAuthorityIn(tx, userID, scope.projectId);
        await db
          .select({ id: projectTable.id })
          .from(projectTable)
          .where(eq(projectTable.id, scope.projectId))
          .for("update");
        const [current] = await db
          .select({ parentId: knowledgePage.parentId })
          .from(knowledgePage)
          .where(
            and(
              eq(knowledgePage.id, pageID),
              eq(knowledgePage.version, expectedVersion),
              eq(knowledgePage.state, "active"),
            ),
          );
        if (!current)
          throw new CommandError("conflict", "Wiki page changed. Refresh before archiving.");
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
          .returning({ id: knowledgePage.id });
        if (!archived)
          throw new CommandError("conflict", "Wiki page changed. Refresh before archiving.");
        await db
          .update(knowledgePage)
          .set({ parentId: current.parentId, ...bump })
          .where(and(eq(knowledgePage.parentId, pageID), eq(knowledgePage.state, "active")));
        await notifyInvalidation(db, { projectId: scope.projectId, scope: "knowledge" });
        return archived;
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
      if (!develop) return results;
      const documents = await searchDocuments(projectID, terms);
      return [...results, ...documents]
        .sort(
          (a, b) =>
            Number(b.kind === "page") - Number(a.kind === "page") ||
            b.rank - a.rank ||
            a.title.localeCompare(b.title) ||
            a.id.localeCompare(b.id),
        )
        .slice(0, 50);
    },
  };
}
