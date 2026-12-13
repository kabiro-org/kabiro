import { describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { drizzleTransaction } from "#db/client";
import type { WikiPageSnapshot } from "#domain/knowledge";
import { ModelExecutionBoundError } from "../../apps/kabiro/src/agents/models/execution-policy";
import {
  moveKnowledgePage,
  setKnowledgePageIcon,
} from "../../apps/kabiro/src/planning/board/knowledge-mutations";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import {
  knowledgeHistorySchema,
  knowledgeSaveSchema,
} from "../../apps/kabiro/src/planning/knowledge/contracts";
import {
  createKnowledgeController,
  createKnowledgeService,
} from "../../apps/kabiro/src/planning/knowledge/controller";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import { generateWiki } from "../../apps/kabiro/src/planning/knowledge/generation-agent";
import {
  WikiHumanEditConflict,
  WikiSourceEvidenceError,
  WikiTopicPlanError,
  WikiTopicQualityError,
} from "../../apps/kabiro/src/planning/knowledge/generation-failure";
import {
  publishWikiPackage,
  WikiPublicationConflict,
} from "../../apps/kabiro/src/planning/knowledge/publication";
import {
  createWikiSourceUpdates,
  wikiHookSecret,
} from "../../apps/kabiro/src/planning/knowledge/source-updates";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { envForgejoClient } from "../fixtures/forge";
import {
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { withEnv } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const baseSha = "a".repeat(40);
const signingKey = "owned-wiki-hook-key-not-a-real-secret";
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const offlineEnv = {
  KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1/",
  KABIRO_FORGEJO_PUBLIC_URL: "https://forge.invalid",
  KABIRO_FORGEJO_OWNER: "owned",
  KABIRO_FORGEJO_TOKEN: "offline-not-a-credential",
  KABIRO_MODEL_BASE_URL: "https://provider.invalid/v1",
  KABIRO_MODEL_API_KEY: "offline-not-a-credential",
  KABIRO_PLANNING_MODEL_BASE_URL: "https://provider.invalid/v1",
  KABIRO_PLANNING_MODEL_API_KEY: "offline-not-a-credential",
  KABIRO_PROJECT_AGENT_MODEL: "controlled-wiki",
  KABIRO_AGENT_MODEL_ID: "controlled-wiki",
  KABIRO_MODEL_PROVIDER: "openai",
  KABIRO_PLANNING_MODEL_PROVIDER: "openai",
  KABIRO_AUTH_SECRET: "offline-wiki-wiring-fixture-signing-secret",
};

const controlledEnv = {
  KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
  KABIRO_FORGEJO_TOKEN: "controlled",
  KABIRO_FORGEJO_OWNER: "owned",
  KABIRO_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
  KABIRO_MODEL_API_KEY: "controlled",
  KABIRO_PROJECT_AGENT_MODEL: "controlled-wiki",
};

const withDb = <T>(run: (db: Db) => Promise<T>, maxConnections?: number) =>
  withOwnedResource(kabiroProcess, async (host) => {
    const db = host.connect(maxConnections);
    try {
      return await run(db);
    } finally {
      await db.client.end();
    }
  });

const rev = (
  id: string,
  ordinal: number,
  kind: "human" | "generated",
  title: string,
  body: string,
  sourceCommitSha: string,
  createdBy: string,
) =>
  JSON.stringify([
    {
      id,
      ordinal,
      kind,
      title,
      body,
      sourceCommitSha,
      createdBy,
      citations: [],
      generationId: null,
      createdAt: new Date().toISOString(),
    },
  ]);

async function addPage(
  db: Db,
  projectId: string,
  createdBy: string,
  slug: string,
  title: string,
  body: string,
  o: {
    id?: string;
    generatedBody?: string;
    commitSha?: string;
    state?: "active" | "archived";
    parentId?: string | null;
    sortOrder?: number;
    icon?: string | null;
    version?: number;
    revisionId?: string | null;
    revisions?: string;
  } = {},
) {
  const id = o.id ?? uid();
  await db.client`INSERT INTO kabiro.knowledge_page(
    id,project_id,slug,title,state,parent_id,sort_order,icon,current_revision_id,
    current_body,generated_body,version,source_commit_sha,revisions,created_by
  ) VALUES(
    ${id},${projectId},${slug},${title},${o.state ?? "active"},${o.parentId ?? null},
    ${o.sortOrder ?? 0},${o.icon ?? null},${o.revisionId ?? null},${body},
    ${o.generatedBody ?? body},${o.version ?? 1},${o.commitSha ?? baseSha},
    ${o.revisions ?? "[]"}::jsonb,${createdBy}
  )`;
  return id;
}

const pageSnapshots = (db: Db, pageID: string) =>
  db.client<WikiPageSnapshot[]>`
    SELECT id,slug,title,current_body AS body,version::int AS version,
      current_revision_id AS "revisionId",parent_id AS "parentId",state,citations
    FROM kabiro.knowledge_page WHERE id=${pageID}`;

const addGen = (
  db: Db,
  projectId: string,
  createdBy: string,
  id: string,
  state: "pending" | "running" | "succeeded" | "failed",
  sourceCommitSha: string,
  extra: { pageCount?: number | null; modelId?: string | null; attemptId?: string | null } = {},
) => {
  const now = new Date().toISOString();
  const entry = {
    id,
    projectId,
    state,
    sourceCommitSha,
    createdBy,
    pageCount: extra.pageCount ?? null,
    failure: null,
    modelId: extra.modelId ?? null,
    attemptId: extra.attemptId ?? null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: state === "succeeded" || state === "failed" ? now : null,
  };
  return db.client`UPDATE kabiro.project
    SET knowledge_state = jsonb_set(knowledge_state, '{generations}',
      COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([entry])}::jsonb)
    WHERE id=${projectId}`;
};

const patchSourceUpdates = (db: Db, projectID: string, patch: Record<string, unknown>) =>
  db.client`UPDATE kabiro.project
    SET knowledge_state = jsonb_set(knowledge_state, '{sourceUpdates}',
      (SELECT jsonb_agg(su || ${JSON.stringify(patch)}::jsonb)
       FROM jsonb_array_elements(COALESCE(knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su))
    WHERE id=${projectID}`;

const withWikiEnv = <T>(
  opts: {
    prefix: string;
    role?: "developer" | "product-contributor";
    defaultBranch?: string;
    repoUrl?: string;
    actorTemplatePath?: string;
    env: Record<string, string>;
    blockNetwork?: boolean;
  },
  run: (ctx: {
    db: Db;
    userID: string;
    projectID: string;
    fetchSpy?: ReturnType<typeof spyOn>;
    onCleanup: (fn: () => Promise<void> | void) => void;
  }) => Promise<T>,
) =>
  withEnv(opts.env, () =>
    withDb(async (db) => {
      const cleanups: Array<() => Promise<void> | void> = [];
      const fetchSpy = opts.blockNetwork
        ? spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network admitted"))
        : undefined;
      try {
        const userId = uid(),
          projectId = uid();
        await seedProjectGraph(db.client, {
          userId,
          userName: "Owned Wiki author",
          email: `${opts.prefix}-${userId}@kabiro.invalid`,
          projectId,
          projectSlug: `${opts.prefix}-${projectId}`,
          projectName: "Owned Wiki",
          repositoryUrl: opts.repoUrl ?? "https://forge.invalid/owned/wiki.git",
          defaultBranch: opts.defaultBranch ?? "main",
          actorTemplatePath: opts.actorTemplatePath ?? ".kabiro/actor-template.json",
          membership: { role: opts.role ?? "developer", manageProject: false },
        });
        return await run({
          db,
          userID: userId,
          projectID: projectId,
          fetchSpy,
          onCleanup: (fn) => cleanups.push(fn),
        });
      } finally {
        for (const fn of cleanups.reverse()) await fn();
        fetchSpy?.mockRestore();
      }
    }),
  );

const withResumeWiki = <T>(
  opts: {
    prefix: string;
    role: "developer" | "product-contributor";
    getCommit: () => string;
    analyze: Parameters<typeof createKnowledgeController>[2];
  },
  run: (ctx: {
    database: Db;
    wiki: ReturnType<typeof createKnowledgeController>;
    userID: string;
    projectID: string;
    pageID: string;
  }) => Promise<T>,
) =>
  withWikiEnv(
    {
      prefix: opts.prefix,
      role: opts.role,
      repoUrl: "http://127.0.0.1:9/owned/wiki.git",
      env: controlledEnv,
    },
    async ({ db: database, userID, projectID, onCleanup }) => {
      const pageID = uid();
      const wiki = createKnowledgeController(
        database,
        {
          getDefaultBranch: async () => ({ name: "main", headSha: opts.getCommit() }),
          listFiles: async () => [{ path: "src/main.ts", sha: opts.getCommit(), size: 64 }],
          getFileInfo: async () => ({
            sha: opts.getCommit(),
            content: "export const current = true;",
          }),
        },
        opts.analyze,
      );
      onCleanup(() => wiki.close());
      return run({ database, wiki, userID, projectID, pageID });
    },
  );

function pushRequest(projectID: string, overrides: object = {}, signature = true) {
  const body = JSON.stringify({
    ref: "refs/heads/main",
    after: "b".repeat(40),
    repository: { full_name: "kabiro/app", default_branch: "main" },
    ...overrides,
  });
  return new Request("https://kabiro.example", {
    method: "POST",
    body,
    headers: {
      "x-forgejo-event": "push",
      "x-forgejo-signature": signature
        ? createHmac("sha256", wikiHookSecret(signingKey, projectID)).update(body).digest("hex")
        : "0".repeat(64),
    },
  });
}

const withSourceUpdates = <T>(
  slugPrefix: string,
  run: (ctx: {
    database: Db;
    projectID: string;
    userID: string;
    insertSucceededGen: (sha: string) => Promise<unknown>;
    readVersions: () => Promise<{ event: string; handled: string } | undefined>;
  }) => Promise<T>,
) =>
  withDb(async (database) => {
    const projectID = uid();
    const { userId } = await seedProjectGraph(database.client, {
      userName: "Owned source author",
      projectId: projectID,
      projectSlug: `${slugPrefix}-${projectID}`,
      projectName: "Hook fixture",
      repositoryUrl: "https://forge.example/kabiro/app.git",
      membership: false,
    });
    return run({
      database,
      projectID,
      userID: userId,
      insertSucceededGen: (sha) => addGen(database, projectID, userId, uid(), "succeeded", sha),
      readVersions: async () =>
        (
          await database.client<{ event: string; handled: string }[]>`
            SELECT su->>'eventVersion' AS event, su->>'handledVersion' AS handled
            FROM kabiro.project p, jsonb_array_elements(COALESCE(p.knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su
            WHERE p.id=${projectID}`
        ).at(-1),
    });
  });

describe("Wiki search and tree organization", () => {
  test("Wiki search combines active pages and source documents without repeating exact reads", () => {
    const cfg = {
      KABIRO_FORGEJO_OWNER: "owned-wiki",
      KABIRO_FORGEJO_API_URL: "https://forge.owned-wiki.invalid/api/v1/",
      KABIRO_FORGEJO_PUBLIC_URL: "https://forge.owned-wiki.invalid",
      KABIRO_FORGEJO_TOKEN: "controlled-read-only",
    };
    return withEnv(cfg, () =>
      withDb(async (database) => {
        const [projectID, userID, contributor] = [uid(), uid(), uid()];
        let commit = baseSha,
          treeReads = 0,
          contentReads = 0;
        const blob = "b".repeat(40);
        const knowledge = createKnowledgeController(database, {
          getDefaultBranch: async () => ({ name: "main", headSha: commit }),
          listFiles: async () => {
            treeReads++;
            return [{ path: "docs/nested/runbook.md", sha: blob, size: 30 }];
          },
          getFileInfo: async () => {
            contentReads++;
            return { sha: blob, content: "## Release\nRestart the web service safely." };
          },
        });
        await seedProjectGraph(database.client, {
          userId: userID,
          userName: "Owned Wiki administrator",
          email: `wiki-admin-${projectID}@kabiro.local`,
          projectId: projectID,
          projectSlug: `wiki-search-${projectID}`,
          projectName: "Wiki search",
          repositoryUrl: `${cfg.KABIRO_FORGEJO_PUBLIC_URL}/${cfg.KABIRO_FORGEJO_OWNER}/wiki.git`,
          membership: false,
        });
        await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${userID}`;
        for (const state of ["active", "archived"] as const)
          await addPage(
            database,
            projectID,
            userID,
            state,
            "Release overview",
            "Release safely with a rollback plan.",
            { state, commitSha: commit },
          );
        await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${contributor},'Wiki reader',${`wiki-reader-${projectID}@kabiro.local`},true)`;
        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${contributor},'product-contributor',${userID})`;

        expect(
          (await knowledge.search(projectID, "release", contributor)).map((r) => r.kind),
        ).toEqual(["page"]);
        expect(treeReads).toBe(0);
        const results = await knowledge.search(projectID, "release", userID);
        expect(results.map((r) => r.kind)).toEqual(["page", "document"]);
        expect(results.find((r) => r.kind === "document")?.path).toBe("docs/nested/runbook.md");
        expect(results.find((r) => r.kind === "page")?.snippet).toContain("rollback");
        await knowledge.documents(projectID);
        expect((await knowledge.document(projectID, "docs/nested/runbook.md")).body).toContain(
          "Restart",
        );
        await knowledge.search(projectID, "release", userID);
        expect([treeReads, contentReads]).toEqual([1, 1]);
        commit = "c".repeat(40);
        await knowledge.search(projectID, "release", userID);
        expect([treeReads, contentReads]).toEqual([2, 1]);
        await expect(knowledge.document(projectID, "../hidden.md")).rejects.toMatchObject({
          status: 404,
        });
        expect(contentReads).toBe(1);
      }, 1),
    );
  });

  test(
    "Wiki organization is authorized, race-safe and separate from text revisions",
    () =>
      withDb(async (database) => {
        const [userId, projectId, otherProjectId, a, b, foreign] = [
          uid(),
          uid(),
          uid(),
          uid(),
          uid(),
          uid(),
        ];
        const move = (
          pageId: string,
          parentId: string | null,
          expectedVersion = 1,
          pid = projectId,
        ) =>
          database.db.transaction((tx) =>
            moveKnowledgePage(tx, userId, {
              projectId: pid,
              pageId,
              parentId,
              beforeId: null,
              expectedVersion,
            }),
          );
        await seedProjectGraph(database.client, {
          userId,
          userName: "Owned Wiki Developer",
          email: `wiki-tree-${userId}@kabiro.local`,
          projectId,
          projectSlug: `wiki-tree-${projectId}`,
          projectName: "Wiki tree",
          repositoryUrl: "https://example.invalid/tree.git",
          membership: { role: "developer", manageProject: false },
        });
        await seedProjectGraph(database.client, {
          existingUserId: userId,
          projectId: otherProjectId,
          projectSlug: `wiki-tree-${otherProjectId}`,
          projectName: "Wiki tree",
          repositoryUrl: "https://example.invalid/tree.git",
          membership: false,
        });
        for (const [id, project, title, sortOrder] of [
          [a, projectId, "A", 0],
          [b, projectId, "B", 1],
          [foreign, otherProjectId, "Private", 0],
        ] as const)
          await addPage(database, project, userId, `page-${id}`, title, "Human product framing.", {
            id,
            sortOrder,
          });
        await expect(move(foreign, null, 1, otherProjectId)).rejects.toThrow("Project not found");
        await expect(move(a, foreign)).rejects.toThrow("Parent page not found");
        await expect(move(a, a)).rejects.toThrow("cycle");
        const concurrent = await Promise.allSettled([move(a, b), move(b, a)]);
        expect(concurrent.filter((o) => o.status === "fulfilled")).toHaveLength(1);
        const rows = await database.client<
          Array<{ id: string; parentId: string | null; version: number; body: string }>
        >`
          SELECT id,parent_id AS "parentId",version::float8 AS version,current_body AS body FROM kabiro.knowledge_page WHERE project_id=${projectId}`;
        expect(rows.every((row) => row.body === "Human product framing.")).toBe(true);
        const moved = fixtureValue(
          rows.find((row) => row.parentId),
          "moved page",
        );
        expect(moved.version).toBe(2);
        await expect(move(moved.id, null)).rejects.toThrow("order changed");
        await database.db.transaction((tx) =>
          setKnowledgePageIcon(tx, userId, {
            projectId,
            pageId: moved.id,
            expectedVersion: moved.version,
            icon: "home",
          }),
        );
        const [icon] = await database.client<Array<{ icon: string; version: number }>>`
          SELECT icon,version::float8 AS version FROM kabiro.knowledge_page WHERE id=${moved.id}`;
        expect(icon).toEqual({ icon: "home", version: moved.version + 1 });
        await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectId} AND user_id=${userId}`;
        await expect(move(a, null, 3)).rejects.toThrow("Project not found");
        await expect(
          database.client`UPDATE kabiro.knowledge_page SET parent_id=${foreign} WHERE id=${a}`.execute(),
        ).rejects.toThrow();
        await database.client`UPDATE kabiro.knowledge_page SET parent_id=NULL WHERE project_id=${projectId}`;
        const direct = await Promise.allSettled([
          database.client`UPDATE kabiro.knowledge_page SET parent_id=${b} WHERE id=${a}`,
          database.client`UPDATE kabiro.knowledge_page SET parent_id=${a} WHERE id=${b}`,
        ]);
        expect(direct.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      }),
    90_000,
  );

  test("read-only planning queries skip FOR SHARE locks and moveKnowledgePage batches updates with unnest", () =>
    withDb(async (database) => {
      const [userId, projectId, first, second] = [uid(), uid(), uid(), uid()];
      await seedProjectGraph(database.client, {
        userId,
        userName: "Planning Lock Auditor",
        email: `planning-locks-${userId}@kabiro.local`,
        projectId,
        projectSlug: `planning-locks-${projectId}`,
        projectName: "Planning Locks",
        repositoryUrl: "https://example.invalid/locks.git",
        membership: { role: "developer", manageProject: false },
      });
      await addPage(database, projectId, userId, "first", "First", "Body 1", {
        id: first,
        sortOrder: 0,
        icon: "knowledge",
      });
      await addPage(database, projectId, userId, "second", "Second", "Body 2", {
        id: second,
        sortOrder: 1,
        icon: "knowledge",
      });

      const statements: string[] = [];
      const wrapSql = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(obj, prop, receiver) {
            if (prop === "unsafe") {
              const orig = Reflect.get(obj, prop, receiver) as (...args: unknown[]) => unknown;
              return (query: string, ...rest: unknown[]) => {
                statements.push(query);
                return orig.apply(obj, [query, ...rest]);
              };
            }
            if (prop === "begin") {
              const orig = Reflect.get(obj, prop, receiver) as (...args: unknown[]) => unknown;
              return (...args: unknown[]) => {
                const last = args.at(-1);
                if (typeof last === "function") {
                  const wrapped = (tx: object) => last(wrapSql(tx));
                  return orig.apply(obj, [...args.slice(0, -1), wrapped]);
                }
                return orig.apply(obj, args);
              };
            }
            return Reflect.get(obj, prop, receiver);
          },
        });
      const trackedClient = wrapSql(database.client);
      const trackedDatabase = {
        ...database,
        client: trackedClient,
        db: drizzleTransaction(trackedClient),
      };
      const service = createPlanningService(trackedDatabase);
      await service.getProjectBoard(userId, projectId);
      await service.listTrashTickets(userId, projectId);
      await service.findTickets(userId, projectId, "invoice");
      await service.listKnowledgeOutline(userId, projectId);
      await service.getKnowledgePage(userId, projectId, first);

      const authQueries = statements.filter((s) => s.includes("AS allowed"));
      expect(authQueries).toHaveLength(5);
      for (const q of authQueries) {
        expect(q).not.toContain("FOR SHARE");
      }

      statements.length = 0;
      const moved = await trackedDatabase.db.transaction((tx) =>
        moveKnowledgePage(tx, userId, {
          projectId,
          pageId: second,
          expectedVersion: 1,
          parentId: null,
          beforeId: first,
        }),
      );
      expect(moved).toEqual({ pageId: second, parentId: null, version: 2 });
      expect(statements.some((s) => s.includes("AS allowed") && s.includes("FOR SHARE"))).toBe(
        true,
      );
      const pageUpdates = statements.filter((s) =>
        s.toLowerCase().includes("update kabiro.knowledge_page"),
      );
      expect(pageUpdates).toHaveLength(1);
      expect(pageUpdates[0]).toContain("unnest(");
    }));
});

describe("Wiki revisions and human edits", () => {
  test(
    "Wiki saves deduplicate retry, reject stale writes and restore immutably with current authority",
    () =>
      withEnv(
        {
          KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
          KABIRO_FORGEJO_TOKEN: "unused-test-token",
          KABIRO_FORGEJO_OWNER: "owned",
        },
        () =>
          withDb(async (database) => {
            const [userId, outsider, projectId, pageId] = [uid(), uid(), uid(), uid()];
            const knowledge = createKnowledgeController(database, envForgejoClient());
            const origin = "https://owned-wiki-revisions.test";
            const endpoint = await compiledKabiroEndpoint({
              origin,
              services: {
                knowledge: createKnowledgeService({
                  controller: knowledge,
                  access: createAccessController(database),
                  observeRetry: async () => {},
                }),
              } as unknown as KabiroServices,
              session: async (req) => ({
                user: { id: req.headers.get("x-owned-actor") === outsider ? outsider : userId },
              }),
              maintenance: async () => false,
              requireFresh: async () => {},
            });
            const native = async (name: string, args: unknown[], actor = userId) =>
              serverCall(
                Promise.resolve(
                  fixtureValue(
                    await decodeResponse<ServerResult<unknown>>(
                      await endpoint(
                        await kabiroFunctionRequest(origin, name, args, { "x-owned-actor": actor }),
                      ),
                    ),
                    "Wiki function result",
                  ),
                ),
              );
            const savePage = (expectedVersion: number, body: string, actor = userId) =>
              native(
                "saveKnowledgePage",
                [pageId, { expectedVersion, title: "Guide", body }],
                actor,
              );

            await seedProjectGraph(database.client, {
              userId,
              userName: "Wiki author",
              email: `wiki-revisions-${userId}@kabiro.local`,
              projectId,
              projectSlug: `wiki-revisions-${projectId}`,
              projectName: "Revision fixture",
              repositoryUrl: "https://example.invalid/owned/wiki.git",
              membership: { role: "product-contributor", manageProject: false },
            });
            await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${outsider},'Wiki author',${`wiki-revisions-${outsider}@kabiro.local`},true)`;
            await addPage(database, projectId, userId, "guide", "Guide", "Original.", {
              id: pageId,
            });

            const saved = knowledgeSaveSchema.parse(await savePage(1, "Human revision."));
            expect(saved.version).toBe(2);
            expect(knowledgeSaveSchema.parse(await savePage(1, "Human revision.")).revisionId).toBe(
              saved.revisionId,
            );
            await expect(savePage(1, "Stale.")).rejects.toMatchObject({ status: 409 });
            await expect(savePage(2, "Unauthorized.", outsider)).rejects.toMatchObject({
              status: 404,
            });
            const latest = knowledgeSaveSchema.parse(await savePage(2, "Newer revision."));
            const restored = knowledgeSaveSchema.parse(
              await native("restoreKnowledgePage", [
                pageId,
                fixtureValue(saved.revisionId, "saved.revisionId"),
                latest.version,
              ]),
            );
            expect(restored.body).toBe("Human revision.");
            expect(restored.revisionId).not.toBe(saved.revisionId);

            const { revisions } = knowledgeHistorySchema.parse(
              await native("getKnowledgeHistory", [pageId]),
            );
            expect(revisions).toHaveLength(3);
            for (const key of ["sourceCommitSha", "generatedBody", "citations"])
              expect(revisions[0]).not.toHaveProperty(key);
            const originalDate = (await knowledge.history(pageId, userId))[0]?.["createdAt"];
            if (typeof originalDate !== "string")
              throw new Error("Owned revision timestamp is missing");
            const firstRev = fixtureValue(revisions[0], "revisions[0]");
            expect(firstRev.createdAt).toBe(originalDate);
            expect(Number.isFinite(new Date(firstRev.createdAt).getTime())).toBe(true);
            await expect(native("getKnowledgeSources", [pageId])).rejects.toMatchObject({
              status: 403,
            });
            await expect(native("getKnowledgeHistory", [pageId], outsider)).rejects.toMatchObject({
              status: 404,
            });

            await database.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${projectId} AND user_id=${userId}`;
            expect(
              knowledgeHistorySchema.parse(await native("getKnowledgeHistory", [pageId]))
                .revisions[0],
            ).toHaveProperty("sourceCommitSha");
            expect(await native("getKnowledgeSources", [pageId])).toEqual({ citations: [] });
            expect(revisions[1]?.["body"]).toBe("Newer revision.");

            const child = await addPage(database, projectId, userId, "child", "Child", "Child.", {
              parentId: pageId,
            });
            await native("archiveKnowledgePage", [pageId, restored.version]);
            expect(
              (
                await database.client<
                  Array<{ parentId: string | null; state: string }>
                >`SELECT parent_id AS "parentId",state FROM kabiro.knowledge_page WHERE id=${child}`
              )[0],
            ).toEqual({ parentId: null, state: "active" });
            await expect(savePage(restored.version, "Resurrect.")).rejects.toMatchObject({
              status: 404,
            });
          }),
      ),
    30_000,
  );

  test.each([
    { repeated: false, conflict: false },
    { repeated: true, conflict: false },
    { repeated: false, conflict: true },
  ])(
    "regeneration retains human text, separate generated bases and atomic conflicts: %j",
    ({ repeated, conflict }) =>
      withDb(async (database) => {
        const [userID, projectID, pageID, humanRevision, outsiderID] = [
          uid(),
          uid(),
          uid(),
          uid(),
          uid(),
        ];
        const note =
          "Manual acceptance note: use synthetic requests only. Do not enter customer personal data.";
        const base = conflict ? "The color is blue." : "The application is still a starter.";
        const human = conflict ? "The color is green." : `${base}\n\n${note}`;
        await seedProjectGraph(database.client, {
          userId: userID,
          userName: "Wiki owner",
          email: `${userID}@kabiro.invalid`,
          projectId: projectID,
          projectSlug: `human-wiki-${projectID}`,
          projectName: "Human Wiki fixture",
          repositoryUrl: "https://forge.invalid/owned/wiki.git",
          membership: { role: "developer", manageProject: false },
        });
        await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${outsiderID},'Unrelated author',${`${outsiderID}@kabiro.invalid`})`;
        await addPage(database, projectID, userID, "overview", "Overview", human, {
          id: pageID,
          revisionId: humanRevision,
          generatedBody: base,
          version: 2,
          revisions: rev(humanRevision, 1, "human", "Overview", human, baseSha, userID),
        });
        const drafts = conflict
          ? ["The color is red."]
          : [
              "Staff can now manage their own persisted support requests.",
              "Staff can reopen resolved support requests and combine filters.",
            ];
        for (const [index, draft] of drafts.entries()) {
          const [generationID, attemptID] = [uid(), uid()];
          const sha = String(index + 1).repeat(40);
          await addGen(database, projectID, userID, generationID, "running", sha, {
            attemptId: attemptID,
          });
          const input = {
            generationID,
            attemptID,
            projectID,
            userID,
            commitSha: sha,
            pages: await pageSnapshots(database, pageID),
            complete: true,
            output: {
              pages: [
                {
                  id: pageID,
                  slug: "overview",
                  title: "Overview",
                  parentSlug: null,
                  body: repeated ? `${draft}\n\n${note}` : draft,
                  sources: ["src/app.ts"],
                },
                ...(conflict
                  ? [
                      {
                        id: null,
                        slug: "unpublished-child",
                        title: "Unpublished child",
                        parentSlug: "overview",
                        body: "This package must roll back.",
                        sources: ["src/app.ts"],
                      },
                    ]
                  : []),
              ],
            },
          };
          await expect(
            publishWikiPackage(database, { ...input, userID: outsiderID }),
          ).rejects.toThrow("Project not found");
          await expect(
            publishWikiPackage(database, { ...input, attemptID: uid() }),
          ).rejects.toThrow("no longer owns publication");
          const publication = publishWikiPackage(database, input);
          if (conflict) await expect(publication).rejects.toThrow("overlaps human text edits");
          else await publication;
          const [saved] = await database.client<
            Array<{ body: string; generated: string; sha: string }>
          >`
            SELECT current_body AS body,generated_body AS generated,source_commit_sha AS sha FROM kabiro.knowledge_page WHERE id=${pageID}`;
          expect(saved).toEqual(
            conflict
              ? { body: human, generated: base, sha: baseSha }
              : { body: `${draft}\n\n${note}`, generated: draft, sha },
          );
          if (conflict)
            expect(
              await database.client`SELECT id FROM kabiro.knowledge_page WHERE project_id=${projectID}`,
            ).toHaveLength(1);
        }
        const [original] = await database.client<Array<{ body: string; kind: string }>>`
          SELECT rev->>'body' AS body, rev->>'kind' AS kind FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE id=${pageID} AND rev->>'id'=${humanRevision}`;
        expect(original).toEqual({ body: human, kind: "human" });
      }),
    30_000,
  );

  test(
    "Wiki publication waits on the Project lock and rejects a concurrent manual revision atomically",
    () =>
      withEnv(
        {
          KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1/",
          KABIRO_FORGEJO_OWNER: "owned",
          KABIRO_FORGEJO_TOKEN: "owned-unused-token",
        },
        () =>
          withDb(async (database) => {
            const [userID, projectID, pageID, generationID, attemptID] = [
              uid(),
              uid(),
              uid(),
              uid(),
              uid(),
            ];
            const [entered, release] = [
              Promise.withResolvers<void>(),
              Promise.withResolvers<void>(),
            ];
            let writer: Promise<unknown> | undefined;
            let publication: ReturnType<typeof publishWikiPackage> | undefined;
            let knowledge: ReturnType<typeof createKnowledgeController> | undefined;
            try {
              await seedProjectGraph(database.client, {
                userId: userID,
                userName: "Wiki author",
                email: `${userID}@kabiro.invalid`,
                projectId: projectID,
                projectSlug: `lock-${projectID}`,
                projectName: "Publication lock",
                repositoryUrl: "https://forge.invalid/owned/wiki.git",
                membership: { role: "developer", manageProject: false },
              });
              await addPage(database, projectID, userID, "guide", "Guide", "Previous guide.", {
                id: pageID,
              });
              await addGen(database, projectID, userID, generationID, "running", "b".repeat(40), {
                attemptId: attemptID,
              });
              const pages = await pageSnapshots(database, pageID);
              writer = database.client.begin(async (sql) => {
                await sql`SELECT id FROM kabiro.project WHERE id=${projectID} FOR NO KEY UPDATE`;
                entered.resolve();
                await release.promise;
                return editKnowledgeIn(
                  sql,
                  pageID,
                  { expectedVersion: 1, title: "Guide", body: "Manual product framing." },
                  userID,
                );
              });
              await entered.promise;
              publication = publishWikiPackage(database, {
                generationID,
                attemptID,
                projectID,
                userID,
                commitSha: "b".repeat(40),
                pages,
                complete: false,
                output: {
                  pages: [
                    {
                      id: null,
                      slug: "unpublished",
                      title: "Unpublished",
                      body: "Must not be saved.",
                      parentSlug: null,
                      sources: ["src/app.ts"],
                    },
                  ],
                },
              });
              let contended = false;
              for (let i = 0; i < 100 && !contended; i++) {
                const [lock] = await database.client<{ waiting: boolean }[]>`
                  SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
                    AND wait_event_type='Lock' AND lower(query) LIKE '%for no key update%') AS waiting`;
                if (lock?.waiting) contended = true;
                else await Bun.sleep(10);
              }
              expect(contended).toBe(true);
              release.resolve();
              await writer;
              expect(await publication).toBe(false);
              expect(await database.client`SELECT id FROM kabiro.knowledge_page`).toHaveLength(1);
              expect(
                (
                  await database.client<
                    { kind: string; body: string }[]
                  >`SELECT rev->>'kind' AS kind, rev->>'body' AS body FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE id=${pageID}`
                )[0],
              ).toEqual({ kind: "human", body: "Manual product framing." });
              expect(
                (
                  await database.client<{ state: string; count: number | null }[]>`
                  SELECT gen->>'state' AS state,(gen->>'pageCount')::int AS count FROM kabiro.project p,
                    jsonb_array_elements(COALESCE(p.knowledge_state->'generations','[]'::jsonb)) AS gen
                  WHERE p.id=${projectID} AND gen->>'id'=${generationID}`
                )[0],
              ).toEqual({ state: "running", count: null });
              let inferences = 0;
              knowledge = createKnowledgeController(database, envForgejoClient(), async () => {
                inferences++;
                return { pages: [] };
              });
              const first = fixtureValue(
                (await knowledge.history(pageID, userID))[0],
                "Manual revision",
              );
              expect(first.sourceCommitSha).toBe(baseSha);
              const [timestamp] = await database.client<{ at: string }[]>`
                SELECT rev->>'createdAt' AS at FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE id=${pageID} AND rev->>'id'=${first.id}`;
              expect(first.createdAt).toBe(fixtureValue(timestamp, "Manual revision timestamp").at);
              expect(await knowledge.sources(pageID, userID)).toEqual({ citations: [] });
              const restored = await knowledge.restore(pageID, first.id, 2, userID);
              expect(restored.version).toBe(3);
              expect(restored.revisionId).not.toBe(first.id);
              const childID = await addPage(
                database,
                projectID,
                userID,
                "child",
                "Child",
                "Retained child.",
                { parentId: pageID },
              );
              await knowledge.archive(pageID, restored.version, userID);
              expect(
                (
                  await database.client`SELECT parent_id AS parent,state,version::int AS version, current_body AS body FROM kabiro.knowledge_page WHERE id=${childID}`
                )[0],
              ).toEqual({ parent: null, state: "active", version: 2, body: "Retained child." });
              expect(await knowledge.history(pageID, userID)).toHaveLength(2);
              expect(inferences).toBe(0);
            } finally {
              release.resolve();
              await Promise.allSettled([writer, publication]);
              await knowledge?.close();
            }
          }),
      ),
    30_000,
  );
});

describe("Wiki generation", () => {
  test.each(["version", "revision", "state"] as const)(
    "owned PostgreSQL Wiki publication keeps baselines private and fences changed %s",
    (drift) =>
      withWikiEnv(
        { prefix: "wiring", blockNetwork: true, env: offlineEnv },
        async ({ db, userID, projectID, fetchSpy, onCleanup }) => {
          const generationID = uid();
          const commit = "3e221e212b256976b9835629693c2a07b4c9396e";
          const note = "Human handover: arrange the review with the release team.";
          const base = "Old generated overview.";
          const row = {
            id: uid(),
            slug: "overview",
            title: "Overview",
            body: `${base}\n\n${note}`,
            generatedBody: base,
            version: 3,
            revisionId: String(uid()),
            parentId: null,
            state: "active",
            citations: [{ path: "README.md", commitSha: baseSha }],
          };
          const inline = {
            ...row,
            id: uid(),
            revisionId: uid(),
            slug: "guide",
            title: "Guide",
            body: "The color is green.",
            generatedBody: "The color is blue.",
          };
          let calls = 0;
          const generatedRevisions = () =>
            db.client`SELECT rev->>'id' AS id FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE rev->>'kind'='generated'`;
          const wiki = createKnowledgeController(
            db,
            {
              getDefaultBranch: async () => ({ name: "main", headSha: commit }),
              listFiles: async () => [{ path: "README.md", sha: "b".repeat(40), size: 20 }],
              getFileInfo: async () => ({
                sha: "b".repeat(40),
                content: "# Project\n\nCurrent guidance.",
              }),
            },
            async (input) => {
              calls++;
              expect(input.pages).toHaveLength(2);
              for (const p of input.pages) expect(p).not.toHaveProperty("generatedBody");
              const prepare = fixtureValue(input.preparePublication, "publication preparation");
              const publish = fixtureValue(input.publish, "checked publication");
              const output = (body: string, page = row) => ({
                pages: [
                  {
                    id: page.id,
                    slug: page.slug,
                    title: page.title,
                    body,
                    parentSlug: null,
                    sources: ["README.md"],
                  },
                ],
              });
              expect(() => prepare(output("The color is red.", inline))).toThrow(
                WikiHumanEditConflict,
              );
              if (calls === 1) {
                const first = output("Current generated overview.");
                const checked = prepare(first);
                expect(checked.pages[0]?.body).toBe(`Current generated overview.\n\n${note}`);
                const published = await publish(first);
                for (const p of published) expect(p).not.toHaveProperty("generatedBody");
                expect(published.find((p) => p.id === row.id)?.body).toBe(checked.pages[0]?.body);
                const [saved] = await db.client<
                  { body: string; generatedBody: string; version: number; revisionId: string }[]
                >`
                  SELECT current_body AS body,generated_body AS "generatedBody",version::integer AS version,current_revision_id AS "revisionId" FROM kabiro.knowledge_page WHERE id=${row.id}`;
                Object.assign(row, fixtureValue(saved, "published page"));
                expect(row.generatedBody).toBe("Current generated overview.");
                expect(
                  (
                    await db.client<
                      { body: string }[]
                    >`SELECT rev->>'body' AS body FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE id=${row.id} AND rev->>'id'=${row.revisionId}`
                  )[0],
                ).toEqual({ body: checked.pages[0]?.body ?? "" });
                const next = output("A later generated overview.");
                expect(prepare(next).pages[0]?.body).toBe(`A later generated overview.\n\n${note}`);
                if (drift === "state") {
                  inline.state = "archived";
                  await db.client`UPDATE kabiro.knowledge_page SET state='archived' WHERE id=${inline.id}`;
                } else {
                  row.body += "\n\nA concurrent human note.";
                  if (drift === "version") row.version++;
                  else {
                    row.revisionId = uid();
                    await db.client`UPDATE kabiro.knowledge_page SET revisions = revisions || ${rev(row.revisionId, 5, "human", row.title, row.body, commit, userID)}::jsonb WHERE id=${row.id}`;
                  }
                  await db.client`UPDATE kabiro.knowledge_page SET current_body=${row.body},version=${row.version},current_revision_id=${row.revisionId} WHERE id=${row.id}`;
                }
                await expect(publish(next)).rejects.toThrow(WikiPublicationConflict);
                expect(await generatedRevisions()).toHaveLength(1);
                throw new WikiPublicationConflict("Retry the changed snapshot");
              }
              expect(calls).toBe(2);
              expect(input.completedPageIDs).toEqual([row.id]);
              if (drift === "state")
                expect(input.pages.find((p) => p.id === inline.id)?.state).toBe("archived");
              else
                expect(input.pages.find((p) => p.id === row.id)?.body).toContain(
                  "A concurrent human note.",
                );
              return { pages: [] };
            },
          );
          onCleanup(() => wiki.close());
          for (const page of [row, inline])
            await addPage(db, projectID, userID, page.slug, page.title, page.body, {
              id: page.id,
              revisionId: page.revisionId,
              generatedBody: page.generatedBody,
              version: page.version,
              revisions: rev(page.revisionId, 3, "human", page.title, page.body, baseSha, userID),
            });
          await addGen(db, projectID, userID, generationID, "pending", commit, {
            modelId: "controlled-wiki",
          });
          await wiki.recover();
          await wiki.settle();
          expect(calls).toBe(2);
          expect((await wiki.generation(projectID))?.state).toBe("succeeded");
          expect(await generatedRevisions()).toHaveLength(1);
          expect(row.generatedBody).toBe("Current generated overview.");
          expect(row.body).toBe(
            `Current generated overview.\n\n${note}${drift === "state" ? "" : "\n\nA concurrent human note."}`,
          );
          expect(fetchSpy).not.toHaveBeenCalled();
        },
      ),
    30_000,
  );

  test.each(["README", "README.md"])(
    "extensionless README reaches the real checked Wiki bootstrap without inventing a source path: %s",
    (path) =>
      withWikiEnv(
        {
          prefix: "readme",
          defaultBranch: "master",
          repoUrl: "http://127.0.0.1:9/owned/wiki",
          env: controlledEnv,
        },
        async ({ db, userID, projectID, onCleanup }) => {
          const commit = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";
          const blob = "980a0d5f19a64b4b30a87d4206aade58726b60e3";
          const text = "Hello World!\n";
          const packets: Array<{
            paths: string[];
            sources: Array<{ path: string; content: string }>;
          }> = [];
          const plannerPackets: unknown[] = [];
          await withMockHttpServer(
            async (request) => {
              const input = (await request.json()) as {
                messages: Array<{ role: string; content: string }>;
              };
              const system = input.messages
                .filter((m) => m.role === "system")
                .map((m) => m.content)
                .join("\n");
              let output: unknown = { issues: [], advisory: [] };
              if (system.includes("Research manifests and core flows")) {
                plannerPackets.push(input);
                output = {
                  topics: [
                    {
                      slug: "overview",
                      title: "Hello World",
                      purpose: "Introduce the greeting documented by the repository.",
                      paths: [path],
                      pageIDs: [],
                      parentSlug: null,
                    },
                  ],
                };
              } else if (system.includes("Review the whole proposed Wiki topic plan"))
                output = { findings: [] };
              else if (system.includes("Investigate the topic's seed files"))
                output = { pages: [{ body: "The repository says Hello World!", sources: [path] }] };
              return Response.json({
                id: "owned-readme-bootstrap",
                object: "chat.completion",
                created: 1,
                model: "controlled-wiki",
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: JSON.stringify(output) },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              });
            },
            async ({ url }) => {
              const wiki = createKnowledgeController(
                db,
                {
                  getDefaultBranch: async () => ({ name: "master", headSha: commit }),
                  listFiles: async () => [{ path, sha: blob, size: 13 }],
                  getFileInfo: async (_repo, requestedPath, ref) => {
                    expect([requestedPath, ref]).toEqual([path, commit]);
                    return { sha: blob, content: text };
                  },
                },
                async (input) => {
                  packets.push({
                    paths: input.inventory.map((f) => f.path),
                    sources: input.sources,
                  });
                  return generateWiki({
                    ...input,
                    connection: {
                      provider: "openai",
                      baseURL: `${url}/v1`,
                      apiKey: "owned-test-not-a-secret",
                    },
                  });
                },
              );
              onCleanup(() => wiki.settle());
              await wiki.generate(projectID, userID);
              await wiki.settle();
              expect(packets).toEqual([{ paths: [path], sources: [{ path, content: text }] }]);
              expect(plannerPackets).toHaveLength(1);
              expect((await wiki.generation(projectID))?.["state"]).toBe("succeeded");
              const [page] = await db.client<
                Array<{ body: string; citations: Array<{ path: string; commitSha: string }> }>
              >`
                SELECT current_body AS body,citations FROM kabiro.knowledge_page WHERE project_id=${projectID}`;
              expect(page).toEqual({
                body: "The repository says Hello World!",
                citations: [{ path, commitSha: commit }],
              });
            },
          );
        },
      ),
    30_000,
  );

  test.each([
    ".kabiro/actor-template.json",
    "ops/native/project-runtime.json",
    "ops/native/project-runtime",
  ])(
    "Wiki bootstrap retains the configured native contract within its initial source budget: %s",
    (actorTemplatePath) =>
      withWikiEnv(
        { prefix: "native-wiki", actorTemplatePath, blockNetwork: true, env: offlineEnv },
        async ({ db, userID, projectID, fetchSpy, onCleanup }) => {
          const files = [
            { path: "README.md", content: "# Native Project\n" },
            { path: actorTemplatePath, content: '{"containers":[{"name":"work"}]}' },
            { path: ".kabiro/system.json", content: '{"apps":[]}' },
            ...Array.from({ length: 60 }, (_, i) => ({
              path: `packages/package-${i}/package.json`,
              content: JSON.stringify({ name: `package-${i}` }),
            })),
          ].map((f, i) => ({
            ...f,
            sha: (i + 1).toString(16).padStart(40, "0"),
            size: f.content.length,
          }));
          const packets: Array<{ sources: Array<{ path: string; content: string }> }> = [];
          const wiki = createKnowledgeController(
            db,
            {
              getDefaultBranch: async () => ({ name: "main", headSha: baseSha }),
              listFiles: async () => files,
              getFileInfo: async (_repo, path, revision) => {
                expect(revision).toBe(baseSha);
                const file = fixtureValue(
                  files.find((c) => c.path === path),
                  path,
                );
                return { sha: file.sha, content: file.content };
              },
            },
            async (input) => {
              packets.push(input);
              return { pages: [] };
            },
          );
          onCleanup(() => wiki.close());
          await wiki.generate(projectID, userID);
          await wiki.settle();
          expect(packets).toHaveLength(1);
          expect(packets[0]).toMatchObject({ actorTemplatePath });
          expect(packets[0]?.sources).toHaveLength(8);
          expect(packets[0]?.sources).toEqual(
            expect.arrayContaining(
              files
                .filter((f) => [actorTemplatePath, ".kabiro/system.json"].includes(f.path))
                .map(({ path, content }) => ({ path, content })),
            ),
          );
          expect((await wiki.generation(projectID))?.state).toBe("succeeded");
          expect(fetchSpy).not.toHaveBeenCalled();
        },
      ),
    30_000,
  );

  test.each([false, true])(
    "Wiki generation fences concurrent human revisions, preserves organization and deduplicates no-op updates, progressive=%s",
    (progressive) =>
      withWikiEnv(
        {
          prefix: "wiki-generation",
          role: "product-contributor",
          repoUrl: "http://127.0.0.1:9/owned/wiki.git",
          env: controlledEnv,
        },
        async ({ db, userID: user, projectID: project, onCleanup }) => {
          const page = uid();
          let commit = baseSha,
            calls = 0,
            noop = false,
            failure = false,
            interruptAfterPackage = false;
          let failureCause: Error = new Error("Provider failure including controlled-private-key");
          let inventoryReceived: string[] = [];
          let expectedCompleted: string[] | undefined;
          const allowedPaths = [
            "drizzle/0000_auth.sql",
            "src/web.css",
            "index.html",
            "tools/workspace.mjs",
            "tools/config.cjs",
          ];
          const blockedPaths = [
            ".env.sql",
            ".env.production.json",
            ".env.development.mjs",
            "src/credentials.sql",
            "src/credentials.cjs",
            ".kabiro/README",
            "nested/.kabiro/README",
            "node_modules/README",
            "secrets/README",
            "../README",
            "/README",
            "large/README",
          ];
          const wiki = createKnowledgeController(
            db,
            {
              getDefaultBranch: async () => ({ name: "main", headSha: commit }),
              listFiles: async () => [
                { path: "src/main.ts", sha: commit, size: 32 },
                { path: "package.json", sha: "b".repeat(40), size: 10 },
                ...allowedPaths.map((path) => ({ path, sha: commit, size: 32 })),
                ...blockedPaths.map((path) => ({
                  path,
                  sha: commit,
                  size: path === "large/README" ? 512_001 : 32,
                })),
              ],
              getFileInfo: async (_repo: unknown, path: string) => ({
                sha: path === "package.json" ? "b".repeat(40) : commit,
                content:
                  path === "package.json" ? '{"name":"app"}' : "export const behavior='current';",
              }),
            },
            async (input) => {
              calls++;
              if (expectedCompleted) expect(input.completedPageIDs).toEqual(expectedCompleted);
              if (failure) throw failureCause;
              const paths = input.inventory.map((e) => e.path);
              inventoryReceived = paths;
              for (const p of allowedPaths) expect(paths).toContain(p);
              for (const p of blockedPaths) expect(paths).not.toContain(p);
              await input.readFiles(allowedPaths);
              await expect(input.readFiles([".env.sql"])).rejects.toThrow(
                "Wiki source read is unavailable",
              );
              await input.readFiles(["src/main.ts"]);
              const current = fixtureValue(
                input.pages.find((v) => v.id === page),
                "current Wiki fixture",
              );
              if (calls === 1) {
                const recorded = {
                  phase: "writing",
                  topicsTotal: 2,
                  topicsDone: 1,
                  currentTopic: "Guide",
                };
                await input.progress?.(recorded as never);
                const [row] = await db.client<Array<{ progress: unknown }>>`
                  SELECT NULLIF(gen->'progress','null'::jsonb) AS progress FROM kabiro.project p,
                    jsonb_array_elements(COALESCE(p.knowledge_state->'generations','[]'::jsonb)) AS gen
                  WHERE p.id=${project} AND gen->>'state'='running'`;
                expect(row?.progress).toEqual(recorded);
                await wiki.edit(
                  page,
                  {
                    expectedVersion: current.version,
                    title: current.title,
                    body: "Human business purpose added during analysis.",
                  },
                  user,
                );
              }
              const output = {
                pages: noop
                  ? []
                  : [
                      {
                        id: page,
                        slug: "guide",
                        title: current.title,
                        body: `${current.body}\n\nVerified current behavior.`,
                        parentSlug: null,
                        sources: [
                          "src/main.ts",
                          "drizzle/0000_auth.sql",
                          "src/web.css",
                          "index.html",
                        ],
                      },
                    ],
              };
              if (progressive) {
                await fixtureValue(input.publish, "input.publish")(output);
                if (interruptAfterPackage) throw new Error("Lost worker after checked publication");
                return { pages: [] };
              }
              return output;
            },
          );
          onCleanup(() => wiki.settle());
          const completed = () =>
            eventually(
              () => wiki.generation(project),
              (v) => v?.["state"] === "succeeded" || v?.["state"] === "failed",
              "Generation did not finish",
            );

          await addPage(db, project, user, "guide", "Human guide", "Original business purpose.", {
            id: page,
            commitSha: commit,
            icon: "home",
            sortOrder: 7,
          });
          await Promise.all([wiki.generate(project, user), wiki.generate(project, user)]);
          const initial = await completed();
          expect(inventoryReceived).toContain("drizzle/0000_auth.sql");
          expect(initial?.["state"]).toBe("succeeded");
          expect(initial?.["progress"]).toEqual({
            phase: "done",
            topicsTotal: 2,
            topicsDone: 2,
            currentTopic: null,
          });
          expect(calls).toBe(2);
          const [saved] = await db.client<
            Array<{ body: string; icon: string; order: number; version: number }>
          >`
            SELECT current_body AS body,icon,sort_order AS "order",version::integer AS version FROM kabiro.knowledge_page WHERE id=${page}`;
          expect(saved).toMatchObject({
            body: "Human business purpose added during analysis.\n\nVerified current behavior.",
            icon: "home",
            order: 7,
          });
          const revisions = await wiki.history(page, user);
          expect(revisions).toHaveLength(2);
          expect(revisions[0]?.["kind"]).toBe("generated");

          noop = true;
          commit = "c".repeat(40);
          await wiki.reconcile(project);
          expect((await completed())?.["state"]).toBe("succeeded");
          expect(await wiki.history(page, user)).toHaveLength(2);
          if (progressive) {
            process.env["KABIRO_MODEL_API_KEY"] = "controlled";
            commit = "f".repeat(40);
            failure = noop = false;
            interruptAfterPackage = true;
            await wiki.generate(project, user);
            const interrupted = await completed();
            expect(interrupted?.["state"]).toBe("failed");
            expect(await wiki.history(page, user)).toHaveLength(3);
            await db.client`UPDATE kabiro.project SET knowledge_state = jsonb_set(knowledge_state, '{generations}',
              (SELECT jsonb_agg(CASE WHEN gen->>'id' = ${String(interrupted?.["id"])}
                THEN gen || jsonb_build_object('state', 'running', 'attemptId', ${uid()}::text, 'completedAt', NULL)
                ELSE gen END) FROM jsonb_array_elements(COALESCE(knowledge_state->'generations', '[]'::jsonb)) AS gen)) WHERE id=${project}`;
            interruptAfterPackage = false;
            noop = true;
            expectedCompleted = [page];
            await wiki.recover();
            const recovered = await completed();
            expect([recovered?.["id"], recovered?.["state"]]).toEqual([
              interrupted?.["id"],
              "succeeded",
            ]);
            expect(await wiki.history(page, user)).toHaveLength(3);
            expectedCompleted = undefined;
          }
          const priorCalls = calls;
          await wiki.reconcile(project);
          expect(calls).toBe(priorCalls);
          failure = true;
          commit = "d".repeat(40);
          await wiki.reconcile(project);
          expect((await completed())?.["state"]).toBe("failed");
          const failedGen = await wiki.generation(project);
          expect(failedGen?.["failure"]).not.toContain("controlled-private-key");
          const failedCalls = calls;
          await wiki.reconcile(project);
          await wiki.settle();
          expect((await wiki.generation(project))?.["id"]).toBe(failedGen?.["id"]);
          expect(calls).toBe(failedCalls);
          await wiki.generate(project, user);
          await wiki.settle();
          expect((await wiki.generation(project))?.["id"]).not.toBe(failedGen?.["id"]);
          expect(calls).toBe(failedCalls + 1);
          const [retained] = await db.client<
            Array<{ body: string }>
          >`SELECT current_body AS body FROM kabiro.knowledge_page WHERE id=${page}`;
          expect(retained?.body).toBe(
            progressive ? `${saved?.body}\n\nVerified current behavior.` : saved?.body,
          );

          for (const [index, cause, message] of [
            [
              "1",
              new WikiTopicPlanError("Unknown seed paths: controlled-private-key"),
              "topic plan",
            ],
            [
              "2",
              new WikiTopicQualityError("private-topic", ["controlled-private-key"]),
              "source and quality checks",
            ],
            ["3", new ModelExecutionBoundError("requests"), "configured model execution bounds"],
            ["4", new WikiSourceEvidenceError(["controlled-private-key"]), "had not inspected"],
          ] as const) {
            failureCause = cause;
            commit = index.repeat(40);
            await wiki.generate(project, user);
            const outcome = await completed();
            expect(outcome?.["state"]).toBe("failed");
            expect(outcome?.["failure"]).toContain(message);
            expect(outcome?.["failure"]).not.toContain("controlled-private-key");
            expect(await wiki.history(page, user)).toHaveLength(progressive ? 3 : 2);
          }
          delete process.env["KABIRO_MODEL_API_KEY"];
          commit = "e".repeat(40);
          await wiki.generate(project, user);
          expect((await completed())?.["state"]).toBe("failed");
          expect(await wiki.history(page, user)).toHaveLength(progressive ? 3 : 2);
        },
      ),
    30_000,
  );
});

describe("Wiki retry and shutdown lifecycle", () => {
  test.each([false, true])(
    "an explicit Wiki retry reuses only checked partial publication at the same commit: partial=%j",
    (partial) => {
      let commit = baseSha,
        calls = 0,
        targetPageID = "";
      return withResumeWiki(
        {
          prefix: "resume-wiki",
          role: "developer",
          getCommit: () => commit,
          analyze: async (input) => {
            calls++;
            await input.readFiles(["src/main.ts"]);
            expect(input.completedPageIDs).toEqual(calls === 2 && partial ? [targetPageID] : []);
            if (calls === 2 && partial) return { pages: [] };
            const output = {
              pages: [
                {
                  id: targetPageID,
                  slug: "guide",
                  title: "Guide",
                  body: `Checked source ${commit}.`,
                  parentSlug: null,
                  sources: ["src/main.ts"],
                },
              ],
            };
            if (calls === 1) {
              if (partial) await fixtureValue(input.publish, "input.publish")(output);
              throw new ModelExecutionBoundError("requests");
            }
            return output;
          },
        },
        async ({ database, wiki, userID, projectID, pageID }) => {
          targetPageID = pageID;
          const [initialGenerationID, initialRevisionID] = [uid(), uid()];
          await addGen(database, projectID, userID, initialGenerationID, "succeeded", commit, {
            pageCount: 1,
          });
          await addPage(database, projectID, userID, "guide", "Guide", "Previous accepted guide.", {
            id: pageID,
            revisionId: initialRevisionID,
            commitSha: commit,
            revisions: rev(
              initialRevisionID,
              1,
              "generated",
              "Guide",
              "Previous accepted guide.",
              commit,
              userID,
            ),
          });

          await wiki.generate(projectID, userID);
          await wiki.settle();
          const failed = await wiki.generation(projectID);
          expect(failed?.["state"]).toBe("failed");
          await wiki.generate(projectID, userID);
          await wiki.settle();
          const retried = await wiki.generation(projectID);
          expect(retried?.["id"]).not.toBe(failed?.["id"]);
          expect(retried?.["state"]).toBe("succeeded");
          expect(calls).toBe(2);
          expect(await wiki.history(pageID, userID)).toHaveLength(2);

          commit = "b".repeat(40);
          await wiki.generate(projectID, userID);
          await wiki.settle();
          expect((await wiki.generation(projectID))?.["state"]).toBe("succeeded");
          expect(calls).toBe(3);
          expect(await wiki.history(pageID, userID)).toHaveLength(3);
        },
      );
    },
    30_000,
  );

  test("Wiki shutdown aborts admitted analysis without publishing or changing a manual revision", () => {
    const entered = Promise.withResolvers<void>();
    return withResumeWiki(
      {
        prefix: "shutdown",
        role: "product-contributor",
        getCommit: () => baseSha,
        analyze: async (input) => {
          const signal = fixtureValue(input.signal, "Wiki lifetime signal");
          entered.resolve();
          return new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            if (signal.aborted) reject(signal.reason);
          });
        },
      },
      async ({ database, wiki, userID, projectID, pageID }) => {
        const revisionID = uid();
        await addPage(database, projectID, userID, "guide", "Guide", "Manual product framing.", {
          id: pageID,
          revisionId: revisionID,
          generatedBody: "Previous base.",
          revisions: rev(
            revisionID,
            1,
            "human",
            "Guide",
            "Manual product framing.",
            baseSha,
            userID,
          ),
        });
        const admitted = await wiki.generate(projectID, userID);
        await entered.promise;
        await wiki.close();
        const stopped = await wiki.generation(projectID);
        expect([stopped?.id, stopped?.state]).toEqual([admitted?.id, "failed"]);
        const [page] =
          await database.client`SELECT current_body AS body,current_revision_id AS revision,version::integer AS version FROM kabiro.knowledge_page WHERE id=${pageID}`;
        expect(page).toEqual({ body: "Manual product framing.", revision: revisionID, version: 1 });
        expect(await wiki.history(pageID, userID)).toHaveLength(1);
        await expect(wiki.generate(projectID, userID)).rejects.toThrow("shutting down");
      },
    );
  }, 30_000);
});

describe("Wiki source-update webhooks", () => {
  test(
    "Wiki webhook intent recovers ambiguous creates, coalesces signed pushes and fences stale heads",
    () =>
      withSourceUpdates(
        "hook",
        async ({ database, projectID, insertSucceededGen, readVersions }) => {
          let hooks: Array<{
            id: number;
            active: boolean;
            events: string[];
            targetURL: string;
            branchFilter: string;
          }> = [];
          let creates = 0,
            head = baseSha,
            reconciles = 0,
            imagePreparations = 0;
          const controller = createWikiSourceUpdates({
            database,
            apiURL: "https://forge.example/api/v1",
            owner: "kabiro",
            receiverURL: "https://kabiro.example",
            signingKey,
            ...{
              prepareProject: async () => {
                imagePreparations++;
                throw new Error("Kabiro has no image producer");
              },
            },
            forge: {
              listPushHooks: async () => hooks,
              createPushHook: async (_repo, targetURL) => {
                expect(
                  await database.client`SELECT su->>'projectId' AS project_id FROM kabiro.project p,
                jsonb_array_elements(COALESCE(p.knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su WHERE p.id=${projectID}`,
                ).toHaveLength(1);
                creates++;
                hooks = [
                  { id: 7, targetURL, active: true, events: ["push"], branchFilter: "main" },
                ];
                throw new Error("Ambiguous transport after creation");
              },
              configurePushHook: async (_repo, id) => id,
              getDefaultBranch: async () => ({ name: "main", headSha: head }),
            },
            reconcile: async () => {
              reconciles++;
              await insertSucceededGen(baseSha);
            },
          });
          const dueNow = () =>
            patchSourceUpdates(database, projectID, {
              nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
            });
          try {
            await controller.ensure(projectID);
            await controller.ensure(projectID);
            expect(creates).toBe(1);
            const [ready] =
              await database.client`SELECT su->>'state' AS hook_state, (su->>'hookId')::bigint AS hook_id FROM kabiro.project p,
          jsonb_array_elements(COALESCE(p.knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su WHERE p.id=${projectID}`;
            expect([ready?.["hook_state"], Number(ready?.["hook_id"])]).toEqual(["ready", 7]);
            for (const [req, status] of [
              [pushRequest(projectID, {}, false), 403],
              [
                pushRequest(projectID, {
                  repository: { full_name: "kabiro/other", default_branch: "main" },
                }),
                403,
              ],
              [pushRequest(projectID, { ref: "refs/heads/topic" }), 204],
              [pushRequest(projectID), 202],
              [pushRequest(projectID), 202],
            ] as const)
              expect((await controller.receive(req, projectID)).status).toBe(status);
            await controller.drain();
            await dueNow();
            await controller.drain();
            expect(reconciles).toBe(1);
            expect(await readVersions()).toEqual({ event: "2", handled: "2" });

            head = "c".repeat(40);
            await controller.receive(pushRequest(projectID), projectID);
            await controller.drain();
            await dueNow();
            await controller.drain();
            expect(await readVersions()).toEqual({ event: "3", handled: "2" });
            await controller.repair();
            expect(imagePreparations).toBe(0);
          } finally {
            await controller.drain();
          }
        },
      ),
    60_000,
  );

  test(
    "Wiki drain retains a newer signed event while acknowledging its captured bigint version",
    () =>
      withSourceUpdates(
        "counter",
        async ({ database, projectID, insertSucceededGen, readVersions }) => {
          const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
          let calls = 0;
          const controller = createWikiSourceUpdates({
            database,
            apiURL: "https://forge.example/api/v1",
            owner: "kabiro",
            receiverURL: "https://kabiro.example",
            signingKey,
            forge: {
              listPushHooks: async () => [],
              createPushHook: async () => 7,
              configurePushHook: async (_repo, id) => id,
              getDefaultBranch: async () => ({ name: "main", headSha: baseSha }),
            },
            reconcile: async () => {
              if (++calls === 1) {
                entered.resolve();
                await release.promise;
              }
            },
          });
          try {
            await controller.ensure(projectID);
            await insertSucceededGen(baseSha);
            await patchSourceUpdates(database, projectID, {
              eventVersion: "9007199254740993",
              handledVersion: "9007199254740992",
              nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
            });
            const first = controller.drain();
            await Promise.race([
              entered.promise,
              first.then(() => {
                throw new Error("The pending source event was not claimed");
              }),
            ]);
            try {
              expect(
                (await controller.receive(pushRequest(projectID, { after: baseSha }), projectID))
                  .status,
              ).toBe(202);
            } finally {
              release.resolve();
            }
            await first;
            expect(await readVersions()).toEqual({
              event: "9007199254740994",
              handled: "9007199254740993",
            });
            await controller.drain();
            expect(await readVersions()).toEqual({
              event: "9007199254740994",
              handled: "9007199254740994",
            });
            expect(calls).toBe(2);
          } finally {
            release.resolve();
            await controller.drain();
          }
        },
      ),
    60_000,
  );
});
