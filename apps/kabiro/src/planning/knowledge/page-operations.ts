import { and, asc, desc, eq, sql as expression, inArray } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { authUser, knowledgePage, project as projectTable } from "#db/schema";
import type { knowledgeEditInput } from "#domain/knowledge";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { editKnowledge, readKnowledgeRevisions } from "./edit";
import {
  createBoundedAsyncCache,
  isMarkdownDocument,
  type KnowledgeDatabase,
  type KnowledgeRepository,
  repositoryTitle,
} from "./repository-source";

export function searchExpression(value: string) {
  const terms = [
    ...new Set(
      value
        .toLocaleLowerCase()
        .match(/[\p{L}\p{N}]{3,}/gu)
        ?.filter(
          (term) => !["about", "from", "have", "that", "this", "what", "which"].includes(term),
        ) ?? [],
    ),
  ].slice(0, 12);
  return terms.length ? terms.join(" | ") : value.replaceAll(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function searchSnippet(body: string, terms: readonly string[]) {
  const text = body
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll(/[#*`>|]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  const lower = text.toLocaleLowerCase();
  const positions = terms.map((term) => lower.indexOf(term)).filter((position) => position >= 0);
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 50);
  const excerpt = text.slice(start, start + 180);
  return `${start ? "…" : ""}${excerpt}${start + excerpt.length < text.length ? "…" : ""}`;
}

type SearchCacheEntry = { path: string; sha: string; title: string; body: string };

export function createDocumentSearchCache() {
  const cache = createBoundedAsyncCache<SearchCacheEntry[]>({
    maxEntries: 8,
    maxTotalBytes: 32 * 1024 * 1024,
    measureBytes: (documents) =>
      documents.reduce(
        (total, document) => total + new TextEncoder().encode(document.body).byteLength,
        0,
      ),
  });
  return {
    get(key: string, load: () => Promise<SearchCacheEntry[]>) {
      return cache.get(key, load, {
        bytes: 16 * 1024 * 1024,
        error: "Repository documents exceed the full-text search size limit.",
      });
    },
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

  function edit(pageID: string, input: KnowledgeEdit, userID: string, restoring = false) {
    return editKnowledge(database, pageID, input, userID, restoring);
  }

  async function searchDocuments(projectID: string, terms: string[]) {
    const current = await repository.inventory(projectID);
    const files = current.files.filter(isMarkdownDocument);
    if (
      files.length > 2_000 ||
      files.reduce((total, file) => total + file.size, 0) > 16 * 1024 * 1024
    )
      throw new CommandError(
        "unavailable",
        "Repository documents exceed the full-text search size limit.",
      );
    const corpus = await documentSearchCache.get(
      `${current.project.repositoryURL}:${current.commitSha}`,
      async () => {
        const read: Array<{ path: string; sha: string; title: string; body: string }> = [];
        // Coalesce full-text indexing, bound concurrent reads and reuse unchanged blobs across commits.
        await runBounded(files, 4, async (file) => {
          const { body } = await repository.documentContent(current, file.path);
          read.push({ path: file.path, sha: file.sha, title: repositoryTitle(file.path), body });
        });
        return read.sort((left, right) => left.path.localeCompare(right.path));
      },
    );
    const documents: Array<{
      id: string;
      kind: "document";
      title: string;
      path: string;
      snippet: string;
      rank: number;
    }> = [];
    for (const { path, title, body } of corpus) {
      const heading = `${path} ${title}`.toLocaleLowerCase();
      const full = `${heading} ${body.toLocaleLowerCase()}`;
      if (!terms.every((term) => full.includes(term))) continue;
      documents.push({
        id: `document:${path}`,
        kind: "document",
        title,
        path,
        snippet: searchSnippet(body, terms),
        rank: terms.every((term) => heading.includes(term)) ? 2 : 0.5,
      });
    }
    return documents;
  }

  async function requirePage(pageID: string) {
    const [page] = await database.db
      .select({ projectId: knowledgePage.projectId, citations: knowledgePage.citations })
      .from(knowledgePage)
      .where(eq(knowledgePage.id, pageID));
    if (!page) throw new CommandError("not-found", "Wiki page not found");
    return page;
  }

  return {
    edit,
    async archive(pageID: string, expectedVersion: number, userID: string) {
      return database.client.begin(async (transaction) => {
        const db = drizzleTransaction(transaction);
        const [scope] = await db
          .select({ projectId: knowledgePage.projectId })
          .from(knowledgePage)
          .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")));
        if (!scope) throw new CommandError("not-found", "Wiki page not found");
        await projectAuthorityIn(transaction, userID, scope.projectId);
        await db
          .select({ id: projectTable.id })
          .from(projectTable)
          .where(eq(projectTable.id, scope.projectId))
          .for("update");
        const activeAtVersion = and(
          eq(knowledgePage.id, pageID),
          eq(knowledgePage.version, expectedVersion),
          eq(knowledgePage.state, "active"),
        );
        const [page] = await db
          .select({ parentId: knowledgePage.parentId })
          .from(knowledgePage)
          .where(activeAtVersion)
          .for("update");
        if (!page)
          throw new CommandError("conflict", "Wiki page changed. Refresh before archiving.");
        await db
          .update(knowledgePage)
          .set({
            parentId: page.parentId,
            version: expression`${knowledgePage.version}+1`,
            updatedAt: expression`now()`,
          })
          .where(and(eq(knowledgePage.parentId, pageID), eq(knowledgePage.state, "active")));
        const rows = await db
          .update(knowledgePage)
          .set({
            state: "archived",
            version: expression`${knowledgePage.version}+1`,
            updatedAt: expression`now()`,
          })
          .where(activeAtVersion)
          .returning({ id: knowledgePage.id });
        if (!rows[0])
          throw new CommandError("conflict", "Wiki page changed. Refresh before archiving.");
        await notifyInvalidation(db, { projectId: scope.projectId, scope: "knowledge" });
        return rows[0];
      });
    },
    async restore(pageID: string, revisionID: string, expectedVersion: number, userID: string) {
      const [page] = await database.db
        .select({ revisions: knowledgePage.revisions })
        .from(knowledgePage)
        .where(eq(knowledgePage.id, pageID));
      const revision = (await readKnowledgeRevisions(page?.revisions)).find(
        (entry) => entry.id === revisionID,
      );
      if (!page || !revision) throw new CommandError("not-found", "Revision not found");
      return edit(
        pageID,
        { expectedVersion, title: revision.title, body: revision.body },
        userID,
        true,
      );
    },
    async sources(pageID: string, userID: string) {
      const page = await requirePage(pageID);
      await access.requireDevelopment(userID, page.projectId);
      return { citations: page.citations };
    },
    async history(pageID: string, userID: string) {
      const [page] = await database.db
        .select({ projectId: knowledgePage.projectId, revisions: knowledgePage.revisions })
        .from(knowledgePage)
        .where(eq(knowledgePage.id, pageID));
      if (!page) throw new CommandError("not-found", "Wiki page not found");
      const develop = await access.canDevelop(userID, page.projectId);
      const revisions = await readKnowledgeRevisions(page.revisions);
      const authorIds = [
        ...new Set(revisions.map((revision) => revision.createdBy).filter(Boolean)),
      ];
      const authors = authorIds.length
        ? new Map(
            (
              await database.db
                .select({ id: authUser.id, name: authUser.name })
                .from(authUser)
                .where(inArray(authUser.id, authorIds))
            ).map((user) => [user.id, user.name]),
          )
        : new Map<string, string | null>();
      return [...revisions]
        .sort((left, right) => right.ordinal - left.ordinal)
        .map((revision) => ({
          id: revision.id,
          ordinal: revision.ordinal,
          kind: revision.kind,
          title: revision.title,
          body: revision.body,
          ...(develop ? { sourceCommitSha: revision.sourceCommitSha } : {}),
          createdAt: revision.createdAt,
          author: authors.get(revision.createdBy) ?? null,
        }));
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
      const results = pages.map((page) => ({
        id: page.id,
        kind: "page" as const,
        title: page.title,
        path: page.slug,
        snippet: searchSnippet(page.currentBody, terms),
        rank: Number(page.rank),
      }));
      if (!develop) return results;
      const documents = await searchDocuments(projectID, terms);
      // Wiki pages come first. Their ts_rank scale is far below the document scores,
      // so a shared rank sort would push every Wiki match behind the repository files.
      return [...results, ...documents]
        .sort(
          (left, right) =>
            Number(right.kind === "page") - Number(left.kind === "page") ||
            right.rank - left.rank ||
            left.title.localeCompare(right.title) ||
            left.id.localeCompare(right.id),
        )
        .slice(0, 50);
    },
  };
}
