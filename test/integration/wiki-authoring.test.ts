import { describe, expect, test } from "bun:test";
import type { WikiPageSnapshot } from "#domain/knowledge";
import { moveKnowledgePage, setKnowledgePageIcon } from "../../apps/kabiro/src/planning/board/api";
import {
  knowledgeHistorySchema,
  knowledgeSaveSchema,
} from "../../apps/kabiro/src/planning/knowledge/contracts";
import {
  createKnowledgeController,
  createKnowledgeService,
} from "../../apps/kabiro/src/planning/knowledge/controller";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import { publishWikiPackage } from "../../apps/kabiro/src/planning/knowledge/publication";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { envForgejoClient } from "../fixtures/forge";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();

describe("Wiki search and tree organization", () => {
  test("Wiki search combines active pages and source documents without repeating exact reads", async () => {
    const host = await kabiroProcess();
    const database = host.connect(1);
    const projectID = uid(),
      userID = uid(),
      contributor = uid();
    const cfg = {
      KABIRO_FORGEJO_OWNER: "owned-wiki",
      KABIRO_FORGEJO_API_URL: "https://forge.owned-wiki.invalid/api/v1/",
      KABIRO_FORGEJO_PUBLIC_URL: "https://forge.owned-wiki.invalid",
      KABIRO_FORGEJO_TOKEN: "controlled-read-only",
    };
    const previous = Object.entries(cfg).map(([k]) => [k, process.env[k]] as const);
    Object.assign(process.env, cfg);
    let commit = "a".repeat(40),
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
    try {
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${userID},'Owned Wiki administrator',${`wiki-admin-${projectID}@kabiro.local`},true)`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${userID}`;
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${projectID},${`wiki-search-${projectID}`},'Wiki search',${`${cfg.KABIRO_FORGEJO_PUBLIC_URL}/${cfg.KABIRO_FORGEJO_OWNER}/wiki.git`},'main','.kabiro/actor-template.json',${userID})`;
      for (const state of ["active", "archived"] as const)
        await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,state,current_body,generated_body,source_commit_sha,created_by)
          VALUES(${uid()},${projectID},${state},'Release overview',${state},'Release safely with a rollback plan.','Release safely with a rollback plan.',${commit},${userID})`;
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
      expect(treeReads).toBe(1);
      expect(contentReads).toBe(1);
      commit = "c".repeat(40);
      await knowledge.search(projectID, "release", userID);
      expect(treeReads).toBe(2);
      expect(contentReads).toBe(1);
      await expect(knowledge.document(projectID, "../hidden.md")).rejects.toMatchObject({
        status: 404,
      });
      expect(contentReads).toBe(1);
    } finally {
      await database.client`DELETE FROM kabiro.knowledge_page WHERE project_id=${projectID}`;
      await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectID}`;
      await database.client`DELETE FROM auth."user" WHERE id=${contributor}`;
      await database.client`DELETE FROM kabiro.project WHERE id=${projectID}`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${userID}`;
      await database.client`DELETE FROM auth."user" WHERE id=${userID}`;
      await database.client.end();
      await host.dispose();
      for (const [k, v] of previous)
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  });

  test("Wiki organization is authorized, race-safe and separate from text revisions", async () => {
    const owned = await kabiroProcess();
    const database = owned.connect();
    const userId = uid();
    const administrator = userId;
    const projectId = uid();
    const otherProjectId = uid();
    const a = uid(),
      b = uid(),
      foreign = uid();
    const move = (pageId: string, parentId: string | null, expectedMetadataVersion = 1) =>
      database.db.transaction((tx) =>
        moveKnowledgePage(tx, userId, {
          projectId,
          pageId,
          parentId,
          beforeId: null,
          expectedMetadataVersion,
        }),
      );
    try {
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${userId},'Owned Wiki Developer',${`wiki-tree-${userId}@kabiro.local`},true)`;
      for (const id of [projectId, otherProjectId])
        await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by) VALUES(${id},${`wiki-tree-${id}`},'Wiki tree','https://example.invalid/tree.git','main','.kabiro/actor-template.json',${administrator})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectId},${userId},'developer',${administrator})`;
      for (const [id, project, title, order] of [
        [a, projectId, "A", 0],
        [b, projectId, "B", 1],
        [foreign, otherProjectId, "Private", 0],
      ] as const)
        await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,sort_order,current_body,generated_body,source_commit_sha,created_by) VALUES(${id},${project},${`page-${id}`},${title},${order},'Human product framing.','Human product framing.',${"a".repeat(40)},${administrator})`;
      await expect(
        database.db.transaction((tx) =>
          moveKnowledgePage(tx, userId, {
            projectId: otherProjectId,
            pageId: foreign,
            parentId: null,
            beforeId: null,
            expectedMetadataVersion: 1,
          }),
        ),
      ).rejects.toThrow("Project not found");
      await expect(move(a, foreign)).rejects.toThrow("Parent page not found");
      await expect(move(a, a)).rejects.toThrow("cycle");
      const concurrent = await Promise.allSettled([move(a, b), move(b, a)]);
      expect(concurrent.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const rows = await database.client<
        Array<{
          id: string;
          parentId: string | null;
          version: number;
          metadataVersion: number;
          body: string;
        }>
      >`SELECT id,parent_id AS "parentId",version::float8 AS version,metadata_version::float8 AS "metadataVersion",current_body AS body FROM kabiro.knowledge_page WHERE project_id=${projectId}`;
      expect(rows.every((row) => row.version === 1 && row.body === "Human product framing.")).toBe(
        true,
      );
      const moved = rows.find((row) => row.parentId);
      expect(moved).toBeDefined();
      if (!moved) throw new Error("Expected one moved page");
      await expect(move(moved.id, null)).rejects.toThrow("order changed");
      await database.db.transaction((tx) =>
        setKnowledgePageIcon(tx, userId, {
          projectId,
          pageId: moved.id,
          expectedMetadataVersion: moved.metadataVersion,
          icon: "home",
        }),
      );
      const [icon] = await database.client<
        Array<{ icon: string; version: number }>
      >`SELECT icon,version::float8 AS version FROM kabiro.knowledge_page WHERE id=${moved.id}`;
      expect(icon).toEqual({ icon: "home", version: 1 });
      await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectId} AND user_id=${userId}`;
      await expect(move(a, null, 3)).rejects.toThrow("Project not found");
      await expect(
        (async () => {
          await database.client`UPDATE kabiro.knowledge_page SET parent_id=${foreign} WHERE id=${a}`;
        })(),
      ).rejects.toThrow();
      await database.client`UPDATE kabiro.knowledge_page SET parent_id=NULL WHERE project_id=${projectId}`;
      const direct = await Promise.allSettled([
        database.client`UPDATE kabiro.knowledge_page SET parent_id=${b} WHERE id=${a}`,
        database.client`UPDATE kabiro.knowledge_page SET parent_id=${a} WHERE id=${b}`,
      ]);
      expect(direct.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    } finally {
      await database.client`DELETE FROM kabiro.knowledge_page WHERE project_id IN (${projectId},${otherProjectId})`;
      await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectId}`;
      await database.client`DELETE FROM kabiro.project WHERE id IN (${projectId},${otherProjectId})`;
      await database.client`DELETE FROM auth."user" WHERE id=${userId}`;
      await database.client.end();
      await owned.dispose();
    }
  }, 90_000);
});

describe("Wiki revisions and human edits", () => {
  test("Wiki saves deduplicate retry, reject stale writes and restore immutably with current authority", async () => {
    const owned = await kabiroProcess();
    const database = owned.connect();
    const userId = uid(),
      outsider = uid(),
      projectId = uid(),
      pageId = uid();
    const env = {
      KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
      KABIRO_FORGEJO_TOKEN: "unused-test-token",
      KABIRO_FORGEJO_OWNER: "owned",
    };
    const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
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
    const native = async (name: string, args: unknown[], actor = userId) => {
      const result = await decodeResponse<ServerResult<unknown>>(
        await endpoint(await kabiroFunctionRequest(origin, name, args, { "x-owned-actor": actor })),
      );
      if (!result) throw new Error("Owned Wiki function returned no result");
      return serverCall(Promise.resolve(result));
    };
    const savePage = (expectedVersion: number, body: string, actor = userId) =>
      native("saveKnowledgePage", [pageId, { expectedVersion, title: "Guide", body }], actor);
    try {
      for (const id of [userId, outsider])
        await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Wiki author',${`wiki-revisions-${id}@kabiro.local`},true)`;
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${projectId},${`wiki-revisions-${projectId}`},'Revision fixture','https://example.invalid/owned/wiki.git','main','.kabiro/actor-template.json',${userId})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectId},${userId},'product-contributor',${userId})`;
      await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${pageId},${projectId},'guide','Guide','Original.','Original.',${"a".repeat(40)},${userId})`;

      const saved = knowledgeSaveSchema.parse(await savePage(1, "Human revision."));
      expect(saved.version).toBe(2);
      expect(knowledgeSaveSchema.parse(await savePage(1, "Human revision.")).revisionId).toBe(
        saved.revisionId,
      );
      await expect(savePage(1, "Stale.")).rejects.toMatchObject({ status: 409 });
      await expect(savePage(2, "Unauthorized.", outsider)).rejects.toMatchObject({ status: 404 });
      const latest = knowledgeSaveSchema.parse(await savePage(2, "Newer revision."));
      if (!saved.revisionId) throw new Error("Missing immutable revision");

      const restored = knowledgeSaveSchema.parse(
        await native("restoreKnowledgePage", [pageId, saved.revisionId, latest.version]),
      );
      expect(restored.body).toBe("Human revision.");
      expect(restored.revisionId).not.toBe(saved.revisionId);

      const { revisions } = knowledgeHistorySchema.parse(
        await native("getKnowledgeHistory", [pageId]),
      );
      expect(revisions).toHaveLength(3);
      expect(revisions[0]).not.toHaveProperty("sourceCommitSha");
      expect(revisions[0]).not.toHaveProperty("generatedBody");
      expect(revisions[0]).not.toHaveProperty("citations");
      expect(typeof revisions[0]?.createdAt).toBe("string");
      const originalDate = (await knowledge.history(pageId, userId))[0]?.["createdAt"];
      if (typeof originalDate !== "string") throw new Error("Owned revision timestamp is missing");
      const firstRev = fixtureValue(revisions[0], "revisions[0]");
      expect(firstRev.createdAt).toBe(originalDate);
      expect(Number.isFinite(new Date(firstRev.createdAt).getTime())).toBe(true);
      await expect(native("getKnowledgeSources", [pageId])).rejects.toMatchObject({ status: 403 });
      await expect(native("getKnowledgeHistory", [pageId], outsider)).rejects.toMatchObject({
        status: 404,
      });

      await database.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${projectId} AND user_id=${userId}`;
      expect(
        knowledgeHistorySchema.parse(await native("getKnowledgeHistory", [pageId])).revisions[0],
      ).toHaveProperty("sourceCommitSha");
      expect(await native("getKnowledgeSources", [pageId])).toEqual({ citations: [] });
      expect(revisions[1]?.["body"]).toBe("Newer revision.");

      const child = uid();
      await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,parent_id,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${child},${projectId},'child','Child',${pageId},'Child.','Child.',${"a".repeat(40)},${userId})`;
      await native("archiveKnowledgePage", [pageId, restored.version]);
      expect(
        (
          await database.client<
            Array<{ parentId: string | null; state: string }>
          >`SELECT parent_id AS "parentId",state FROM kabiro.knowledge_page WHERE id=${child}`
        )[0],
      ).toEqual({ parentId: null, state: "active" });
      await expect(savePage(restored.version, "Resurrect.")).rejects.toMatchObject({ status: 404 });
    } finally {
      await database.client.end();
      await owned.dispose();
      for (const [k, v] of Object.entries(previous))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  }, 30_000);

  test.each([
    { repeated: false, conflict: false },
    { repeated: true, conflict: false },
    { repeated: false, conflict: true },
  ])(
    "regeneration retains human text, separate generated bases and atomic conflicts: %j",
    async ({ repeated, conflict }) => {
      const owned = await kabiroProcess();
      const database = owned.connect();
      const userID = uid();
      const projectID = uid();
      const pageID = uid();
      const humanRevision = uid();
      const outsiderID = uid();
      const note =
        "Manual acceptance note: use synthetic requests only. Do not enter customer personal data.";
      const base = conflict ? "The color is blue." : "The application is still a starter.";
      const human = conflict ? "The color is green." : `${base}\n\n${note}`;
      try {
        await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${userID},'Wiki owner',${`${userID}@kabiro.invalid`})`;
        await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${outsiderID},'Unrelated author',${`${outsiderID}@kabiro.invalid`})`;
        await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${projectID},${`human-wiki-${projectID}`},'Human Wiki fixture','https://forge.invalid/owned/wiki.git','main','.kabiro/actor-template.json',${userID})`;
        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
          VALUES(${projectID},${userID},'developer',${userID})`;
        const initialRevisions = JSON.stringify([
          {
            id: humanRevision,
            ordinal: 1,
            kind: "human",
            title: "Overview",
            body: human,
            sourceCommitSha: "a".repeat(40),
            citations: [],
            generationId: null,
            createdBy: userID,
            createdAt: new Date().toISOString(),
          },
        ]);
        await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,version,source_commit_sha,revisions,created_by)
          VALUES(${pageID},${projectID},'overview','Overview',${humanRevision},${human},${base},2,${"a".repeat(40)},${initialRevisions}::jsonb,${userID})`;
        const drafts = conflict
          ? ["The color is red."]
          : [
              "Staff can now manage their own persisted support requests.",
              "Staff can reopen resolved support requests and combine filters.",
            ];
        for (const [index, draft] of drafts.entries()) {
          const generationID = uid();
          const attemptID = uid();
          const sha = String(index + 1).repeat(40);
          const now = new Date().toISOString();
          await database.client`UPDATE kabiro.project
            SET knowledge_state = jsonb_set(
              knowledge_state,
              '{generations}',
              COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([
                {
                  id: generationID,
                  projectId: projectID,
                  state: "running",
                  sourceCommitSha: sha,
                  pageCount: null,
                  conflictCount: null,
                  failure: null,
                  createdBy: userID,
                  modelId: null,
                  attemptId: attemptID,
                  modelConnectionId: null,
                  modelConnectionVersion: null,
                  progress: null,
                  createdAt: now,
                  updatedAt: now,
                  completedAt: null,
                },
              ])}::jsonb
            )
            WHERE id=${projectID}`;
          const pages = await database.client<WikiPageSnapshot[]>`
            SELECT id,slug,title,current_body AS body,version::int AS version,
              current_revision_id AS "revisionId",parent_id AS "parentId",state,citations
            FROM kabiro.knowledge_page WHERE id=${pageID}`;
          const input = {
            generationID,
            attemptID,
            projectID,
            userID,
            commitSha: sha,
            pages,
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
            SELECT current_body AS body,generated_body AS generated,source_commit_sha AS sha
            FROM kabiro.knowledge_page WHERE id=${pageID}`;
          expect(saved).toEqual(
            conflict
              ? { body: human, generated: base, sha: "a".repeat(40) }
              : { body: `${draft}\n\n${note}`, generated: draft, sha },
          );
          if (conflict) {
            const pages =
              await database.client`SELECT id FROM kabiro.knowledge_page WHERE project_id=${projectID}`;
            expect(pages).toHaveLength(1);
          }
        }
        const [original] = await database.client<Array<{ body: string; kind: string }>>`
          SELECT rev->>'body' AS body, rev->>'kind' AS kind
          FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev
          WHERE id=${pageID} AND rev->>'id'=${humanRevision}`;
        expect(original).toEqual({ body: human, kind: "human" });
      } finally {
        await database.client.end();
        await owned.dispose();
      }
    },
    30_000,
  );

  test("Wiki publication waits on the Project lock and rejects a concurrent manual revision atomically", async () => {
    const owned = await kabiroProcess();
    const database = owned.connect();
    const userID = uid();
    const projectID = uid();
    const pageID = uid();
    const generationID = uid();
    const attemptID = uid();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let writer: Promise<unknown> | undefined;
    let publication: ReturnType<typeof publishWikiPackage> | undefined;
    let knowledge: ReturnType<typeof createKnowledgeController> | undefined;
    const configuration = {
      KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1/",
      KABIRO_FORGEJO_OWNER: "owned",
      KABIRO_FORGEJO_TOKEN: "owned-unused-token",
    };
    const before = Object.fromEntries(
      Object.keys(configuration).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, configuration);
    try {
      await database.client`INSERT INTO auth."user"(id,name,email)
        VALUES(${userID},'Wiki author',${`${userID}@kabiro.invalid`})`;
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${projectID},${`lock-${projectID}`},'Publication lock','https://forge.invalid/owned/wiki.git',
          'main','.kabiro/actor-template.json',${userID})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${projectID},${userID},'developer',${userID})`;
      await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${pageID},${projectID},'guide','Guide','Previous guide.','Previous guide.',${"a".repeat(40)},${userID})`;
      const now = new Date().toISOString();
      await database.client`UPDATE kabiro.project
        SET knowledge_state = jsonb_set(
          knowledge_state,
          '{generations}',
          COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([
            {
              id: generationID,
              projectId: projectID,
              state: "running",
              sourceCommitSha: "b".repeat(40),
              pageCount: null,
              conflictCount: null,
              failure: null,
              createdBy: userID,
              modelId: null,
              attemptId: attemptID,
              modelConnectionId: null,
              modelConnectionVersion: null,
              progress: null,
              createdAt: now,
              updatedAt: now,
              completedAt: null,
            },
          ])}::jsonb
        )
        WHERE id=${projectID}`;
      const pages = await database.client<WikiPageSnapshot[]>`
        SELECT id,slug,title,current_body AS body,version::integer AS version,
          current_revision_id AS "revisionId",parent_id AS "parentId",state,citations
        FROM kabiro.knowledge_page WHERE id=${pageID}`;
      writer = database.client.begin(async (sql) => {
        await sql`SELECT id FROM kabiro.project WHERE id=${projectID} FOR NO KEY UPDATE`;
        entered.resolve();
        await release.promise;
        return editKnowledgeIn(
          sql,
          pageID,
          {
            expectedVersion: 1,
            title: "Guide",
            body: "Manual product framing.",
          },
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
      for (let observation = 0; observation < 100; observation++) {
        const [lock] = await database.client<{ waiting: boolean }[]>`
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND wait_event_type='Lock' AND lower(query) LIKE '%for no key update%') AS waiting`;
        if (lock?.waiting) {
          contended = true;
          break;
        }
        await Bun.sleep(10);
      }
      expect(contended).toBe(true);
      release.resolve();
      await writer;
      expect(await publication).toBe(false);
      expect(await database.client`SELECT id FROM kabiro.knowledge_page`).toHaveLength(1);
      const [revision] = await database.client<{ kind: string; body: string }[]>`
        SELECT rev->>'kind' AS kind, rev->>'body' AS body
        FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev
        WHERE id=${pageID}`;
      expect(revision).toEqual({ kind: "human", body: "Manual product framing." });
      const [generation] = await database.client<{ state: string; count: number | null }[]>`
        SELECT gen->>'state' AS state,(gen->>'pageCount')::int AS count
        FROM kabiro.project p,
          jsonb_array_elements(COALESCE(p.knowledge_state->'generations','[]'::jsonb)) AS gen
        WHERE p.id=${projectID} AND gen->>'id'=${generationID}`;
      expect(generation).toEqual({ state: "running", count: null });
      let inferences = 0;
      knowledge = createKnowledgeController(database, envForgejoClient(), async () => {
        inferences++;
        return { pages: [] };
      });
      const history = await knowledge.history(pageID, userID);
      const first = history[0];
      if (!first) throw new Error("Manual revision is missing");
      expect(first.sourceCommitSha).toBe("a".repeat(40));
      const [timestamp] = await database.client<{ at: string }[]>`
        SELECT rev->>'createdAt' AS at
        FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev
        WHERE id=${pageID} AND rev->>'id'=${first.id}`;
      if (!timestamp) throw new Error("Manual revision timestamp is missing");
      expect(first.createdAt).toBe(timestamp.at);
      expect(await knowledge.sources(pageID, userID)).toEqual({ citations: [] });
      const restored = await knowledge.restore(pageID, first.id, 2, userID);
      expect(restored.version).toBe(3);
      expect(restored.revisionId).not.toBe(first.id);
      const childID = uid();
      await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,parent_id,
        current_body,generated_body,source_commit_sha,created_by)
        VALUES(${childID},${projectID},'child','Child',${pageID},'Retained child.','Retained child.',${"a".repeat(40)},${userID})`;
      await knowledge.archive(pageID, restored.version, userID);
      const [child] = await database.client`
        SELECT parent_id AS parent,state,version::int AS version,metadata_version::int AS metadata,
          current_body AS body FROM kabiro.knowledge_page WHERE id=${childID}`;
      expect(child).toEqual({
        parent: null,
        state: "active",
        version: 1,
        metadata: 2,
        body: "Retained child.",
      });
      expect(await knowledge.history(pageID, userID)).toHaveLength(2);
      expect(inferences).toBe(0);
    } finally {
      release.resolve();
      await Promise.allSettled([writer, publication]);
      await knowledge?.close();
      await database.client.end();
      await owned.dispose();
      for (const [key, value] of Object.entries(before))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  }, 30_000);
});
