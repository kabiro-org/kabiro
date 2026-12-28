import { and, asc, desc, eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { DbExecutor } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage } from "#db/schema";
import { knowledgeCreateInput, knowledgeEditInput, movePageOrder } from "#domain/knowledge";
import { canDevelopIn, projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { moveKnowledgePageInput } from "../board/contracts";
import type { KnowledgeSearchResult } from "./contracts";
import {
  isMarkdownDocument,
  type KnowledgeDatabase,
  type KnowledgeRepository,
  repositoryTitle,
} from "./repository-source";

export type KnowledgeEdit = typeof knowledgeEditInput._output;

const slugifyPageTitle = (title: string) =>
  title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || "page";

export async function createKnowledgePageIn(
  db: DbExecutor,
  rawInput: z.input<typeof knowledgeCreateInput>,
  userID: string,
  preferredID?: string,
) {
  const input = knowledgeCreateInput.parse(rawInput);
  await projectAuthorityIn(db, userID, input.projectId);
  if (input.parentId) {
    const [parent] = await db
      .select({ id: knowledgePage.id })
      .from(knowledgePage)
      .where(
        and(
          eq(knowledgePage.id, input.parentId),
          eq(knowledgePage.projectId, input.projectId),
          eq(knowledgePage.state, "active"),
        ),
      );
    if (!parent) throw new CommandError("not-found", "Parent page not found");
  }
  const existing = await db
    .select({ slug: knowledgePage.slug })
    .from(knowledgePage)
    .where(eq(knowledgePage.projectId, input.projectId));
  const used = new Set(existing.map((r) => r.slug));
  const base = slugifyPageTitle(input.title);
  let slug = base;
  for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
  await bindAttachmentReferencesIn(db, {
    projectId: input.projectId,
    actorId: userID,
    content: input.body,
    shared: true,
  });
  const id = preferredID ?? crypto.randomUUID();
  let inserted = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const candidate =
      attempt === 0 ? slug : `${base.slice(0, 110)}-${crypto.randomUUID().slice(0, 8)}`;
    const [created] = await db
      .insert(knowledgePage)
      .values({
        id,
        projectId: input.projectId,
        slug: candidate,
        title: input.title,
        currentBody: input.body,
        parentId: input.parentId ?? null,
        sortOrder: existing.length,
        icon: input.icon ?? "knowledge",
        createdBy: userID,
        updatedBy: userID,
      })
      .onConflictDoNothing({ target: [knowledgePage.projectId, knowledgePage.slug] })
      .returning({ id: knowledgePage.id });
    if (created) {
      slug = candidate;
      inserted = true;
      break;
    }
  }
  if (!inserted)
    throw new CommandError("conflict", "Could not allocate a unique slug for this Wiki page");
  await notifyInvalidation(db, [
    { projectId: input.projectId, scope: "knowledge", resourceId: input.projectId },
    { projectId: input.projectId, scope: "knowledge", resourceId: id },
  ]);
  return { id, slug, version: 1, title: input.title, body: input.body };
}

export async function editKnowledgeIn(
  db: DbExecutor,
  pageID: string,
  input: KnowledgeEdit,
  userID: string,
  expectedProjectID?: string,
) {
  knowledgeEditInput.parse(input);
  const active = and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active"));
  const [page] = await db
    .select({
      projectId: knowledgePage.projectId,
      title: knowledgePage.title,
      body: knowledgePage.currentBody,
      version: knowledgePage.version,
    })
    .from(knowledgePage)
    .where(active);
  if (!page || (expectedProjectID && page.projectId !== expectedProjectID))
    throw new CommandError("not-found", "Wiki page not found");
  await projectAuthorityIn(db, userID, page.projectId);
  if (page.title === input.title && page.body === input.body)
    return { id: pageID, version: page.version, title: page.title, body: page.body };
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
      version: expression`${knowledgePage.version}+1`,
      updatedAt: expression`now()`,
      updatedBy: userID,
    })
    .where(and(active, eq(knowledgePage.version, input.expectedVersion)))
    .returning({ id: knowledgePage.id });
  if (!updated) throw new CommandError("conflict", "Wiki Page changed. Reload it before saving.");
  await notifyInvalidation(db, [
    { projectId: page.projectId, scope: "knowledge", resourceId: pageID },
    ...(input.title !== page.title
      ? [{ projectId: page.projectId, scope: "knowledge" as const, resourceId: page.projectId }]
      : []),
  ]);
  return { id: pageID, version: page.version + 1, title: input.title, body: input.body };
}

export async function moveKnowledgePage(
  db: DbExecutor,
  userID: string,
  rawArgs: z.input<typeof moveKnowledgePageInput>,
) {
  const args = moveKnowledgePageInput.parse(rawArgs);
  await projectAuthorityIn(db, userID, args.projectId);
  const pages = await db.query.knowledgePage.findMany({
    columns: { id: true, parentId: true, sortOrder: true, title: true },
    where: { projectId: args.projectId, state: "active" },
  });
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
  const byId = new Map(pages.map((p) => [p.id, p]));
  const updates = order
    .map((id, sortOrder) => ({ id, sortOrder, page: byId.get(id) }))
    .filter(
      (u) => u.page && (u.page.sortOrder !== u.sortOrder || u.page.parentId !== args.parentId),
    );
  if (updates.length) {
    const now = new Date();
    await Promise.all(
      updates.map((u) =>
        db
          .update(knowledgePage)
          .set({ parentId: args.parentId, sortOrder: u.sortOrder, updatedAt: now })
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
  return { pageId: args.pageId, parentId: args.parentId };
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
  const pos = terms.map((term) => lower.indexOf(term)).filter((p) => p >= 0);
  const start = Math.max(0, (pos.length ? Math.min(...pos) : 0) - 50);
  const excerpt = text.slice(start, start + 180);
  return `${start ? "…" : ""}${excerpt}${start + excerpt.length < text.length ? "…" : ""}`;
}

export function createKnowledgePages(database: KnowledgeDatabase, repository: KnowledgeRepository) {
  return {
    create: (input: z.input<typeof knowledgeCreateInput>, userID: string) =>
      database.db.transaction((tx) => createKnowledgePageIn(tx, input, userID)),
    edit: (pageID: string, input: KnowledgeEdit, userID: string) =>
      database.db.transaction((tx) => editKnowledgeIn(tx, pageID, input, userID)),
    archive: (pageID: string, userID: string) =>
      database.db.transaction(async (tx) => {
        const [scope] = await tx
          .select({ projectId: knowledgePage.projectId })
          .from(knowledgePage)
          .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")));
        if (!scope) throw new CommandError("not-found", "Wiki page not found");
        await projectAuthorityIn(tx, userID, scope.projectId);
        const [archived] = await tx
          .update(knowledgePage)
          .set({ state: "archived", updatedAt: expression`now()` })
          .where(and(eq(knowledgePage.id, pageID), eq(knowledgePage.state, "active")))
          .returning({ id: knowledgePage.id, parentId: knowledgePage.parentId });
        if (!archived) throw new CommandError("not-found", "Wiki page not found");
        await tx
          .update(knowledgePage)
          .set({ parentId: archived.parentId, updatedAt: expression`now()` })
          .where(and(eq(knowledgePage.parentId, pageID), eq(knowledgePage.state, "active")));
        await notifyInvalidation(tx, { projectId: scope.projectId, scope: "knowledge" });
        return { id: archived.id };
      }),
    async search(projectID: string, query: string, userID: string) {
      const develop = await canDevelopIn(database.db, userID, projectID);
      const text = query.trim();
      if (!text) return [];
      const vector = expression`kabiro.research_vector(${knowledgePage.title}, ${knowledgePage.currentBody})`;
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
        snippet: searchSnippet(p.headline ?? "", terms),
        rank: Number(p.rank),
      }));
      const docs = develop
        ? (await repository.inventory(projectID)).files
            .filter(isMarkdownDocument)
            .flatMap((file) => {
              const title = repositoryTitle(file.path);
              return terms.every((t) => `${file.path} ${title}`.toLocaleLowerCase().includes(t))
                ? [
                    {
                      id: `document:${file.path}`,
                      kind: "document" as const,
                      title,
                      path: file.path,
                      snippet: file.path,
                      rank: terms.every((t) => title.toLocaleLowerCase().includes(t)) ? 2 : 1,
                    },
                  ]
                : [];
            })
        : [];
      return [...results, ...docs]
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
