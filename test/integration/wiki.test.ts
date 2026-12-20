import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { WikiPageSnapshot } from "#domain/knowledge";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { knowledgeSaveSchema } from "../../apps/kabiro/src/planning/knowledge/contracts";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import { publishWikiPackage } from "../../apps/kabiro/src/planning/knowledge/generation-execution";
import { WikiGenerationError } from "../../apps/kabiro/src/planning/knowledge/generation-workflow";
import {
  editKnowledgeIn,
  moveKnowledgePage,
  setKnowledgePageIcon,
} from "../../apps/kabiro/src/planning/knowledge/page-operations";
import { parseKnowledgeState } from "../../apps/kabiro/src/planning/knowledge/repository-source";
import {
  createWikiSourceUpdates,
  wikiHookSecret,
} from "../../apps/kabiro/src/planning/knowledge/source-updates";
import {
  seedProjectGraph,
  sha,
  type TestDb,
  uid,
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";

const baseSha = sha("a");
const signingKey = "owned-wiki-hook-key-not-a-real-secret";
const offlineEnv = {
  KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1/",
  KABIRO_FORGEJO_PUBLIC_URL: "https://forge.invalid",
  KABIRO_FORGEJO_OWNER: "owned",
  KABIRO_FORGEJO_TOKEN: "offline",
  KABIRO_MODEL_BASE_URL: "https://provider.invalid/v1",
  KABIRO_MODEL_API_KEY: "offline",
  KABIRO_PLANNING_MODEL_BASE_URL: "https://provider.invalid/v1",
  KABIRO_PLANNING_MODEL_API_KEY: "offline",
  KABIRO_PROJECT_AGENT_MODEL: "controlled-wiki",
  KABIRO_AGENT_MODEL_ID: "controlled-wiki",
  KABIRO_MODEL_PROVIDER: "openai",
  KABIRO_PLANNING_MODEL_PROVIDER: "openai",
  KABIRO_AUTH_SECRET: "offline-wiki-wiring-fixture-signing-secret",
};

const seedWiki = (db: TestDb, p: string) =>
  seedProjectGraph(db.client, {
    userName: "Wiki Author",
    projectSlug: `${p}-${uid()}`,
    projectName: "Owned Wiki",
    repositoryUrl: "https://forge.invalid/owned/wiki.git",
    defaultBranch: "main",
    actorTemplatePath: ".kabiro/actor-template.json",
    membership: { role: "developer", manageProject: false },
  });

const addPage = async (
  db: TestDb,
  projectId: string,
  userId: string,
  slug: string,
  body: string,
  opts: { generatedBody?: string; parentId?: string | null; sortOrder?: number } = {},
) => {
  const id = uid();
  await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,state,parent_id,sort_order,icon,current_revision_id,current_body,generated_body,version,source_commit_sha,created_by)
    VALUES(${id},${projectId},${slug},${slug},'active',${opts.parentId ?? null},${opts.sortOrder ?? 0},'knowledge',NULL,${body},${opts.generatedBody ?? body},1,${baseSha},${userId})`;
  return id;
};

test(
  "Wiki search, tree mutations, checked publication, shutdown abort, and HMAC webhooks",
  () =>
    withTestDb((db) =>
      withEnv(offlineEnv, async () => {
        const { projectId, userId } = await seedWiki(db, "wiki");
        const root = await addPage(db, projectId, userId, "root", "Invoice webhook flow.");
        const child = await addPage(db, projectId, userId, "child", "Details.", {
          parentId: root,
          sortOrder: 1,
        });
        let reads = 0;
        const reader = {
          getDefaultBranch: async () => ({ name: "main", headSha: baseSha }),
          listFiles: async () => [{ path: "docs/invoices.md", sha: "b-inv", size: 60 }],
          getFileInfo: async (_r: unknown, path: string) => {
            reads++;
            const content =
              path === "docs/invoices.md"
                ? "# Invoices\n\nWebhook retries handle transient errors."
                : "# P";
            return { path, sha: `b-${path}`, size: Buffer.byteLength(content), content };
          },
        };
        const ctl = createKnowledgeController(db, reader);
        try {
          expect(
            (await ctl.search(projectId, "invoice", userId)).map((r) => r.kind).sort(),
          ).toEqual(["document", "page"]);
          const before = reads;
          await ctl.search(projectId, "invoice", userId);
          expect(reads).toBe(before);
          await expect(
            db.db.transaction((tx) =>
              moveKnowledgePage(tx, userId, {
                projectId,
                pageId: root,
                parentId: child,
                beforeId: null,
                expectedVersion: 1,
              }),
            ),
          ).rejects.toThrow("cycle");
          await db.db.transaction((tx) =>
            setKnowledgePageIcon(tx, userId, {
              projectId,
              pageId: root,
              icon: "home",
              expectedVersion: 1,
            }),
          );
          expect(
            (await createPlanningService(db).listKnowledgeOutline(userId, projectId)).pages.find(
              (p) => p.id === root,
            )?.icon,
          ).toBe("home");
          expect(
            knowledgeSaveSchema.parse(
              await db.db.transaction((tx) =>
                editKnowledgeIn(
                  tx,
                  root,
                  { expectedVersion: 2, title: "Root v2", body: "Human." },
                  userId,
                ),
              ),
            ).version,
          ).toBe(3);
          await ctl.archive(root, 3, userId);
          expect(
            (
              await db.client`SELECT parent_id AS "parentId", state FROM kabiro.knowledge_page WHERE id=${child}`
            )[0],
          ).toEqual({ parentId: null, state: "active" });
        } finally {
          await ctl.close();
        }

        const guideID = await addPage(db, projectId, userId, "guide", "Human.", {
          generatedBody: "Original.",
        });
        const [genID, attemptID, nextSha, now] = [uid(), uid(), sha("b"), new Date().toISOString()];
        const gen = {
          pageCount: null,
          failure: null,
          modelConnectionId: null,
          modelConnectionVersion: null,
          progress: null,
          completedAt: null,
          id: genID,
          projectId,
          state: "running",
          sourceCommitSha: nextSha,
          createdBy: userId,
          modelId: "controlled-wiki",
          attemptId: attemptID,
          createdAt: now,
          updatedAt: now,
        };
        await db.client`UPDATE kabiro.project SET knowledge_state=jsonb_build_object('generation',${JSON.stringify(gen)}::text::jsonb,'lastSucceededCommitSha',NULL::text,'sourceUpdate',knowledge_state->'sourceUpdate') WHERE id=${projectId}`;
        const pages = await db.client<
          WikiPageSnapshot[]
        >`SELECT id,slug,title,current_body AS body,version::int AS version,current_revision_id AS "revisionId",parent_id AS "parentId",state,citations FROM kabiro.knowledge_page WHERE project_id=${projectId}`;
        const pub = (
          complete: boolean,
          out: Parameters<typeof publishWikiPackage>[1]["output"]["pages"],
        ) =>
          publishWikiPackage(db, {
            generationID: genID,
            attemptID,
            projectID: projectId,
            userID: userId,
            commitSha: nextSha,
            pages,
            complete,
            output: { pages: out },
          });
        await expect(
          pub(false, [
            {
              id: guideID,
              slug: "guide",
              title: "Guide",
              body: "Conflict.",
              parentSlug: null,
              sources: ["README.md"],
            },
          ]),
        ).rejects.toBeInstanceOf(WikiGenerationError);
        expect(
          await pub(true, [
            {
              id: null,
              slug: "setup",
              title: "Setup",
              body: "Install.",
              parentSlug: null,
              sources: ["README.md"],
            },
          ]),
        ).toBeTruthy();
        const [proj] = await db.client<
          { ks: Record<string, unknown> }[]
        >`SELECT knowledge_state AS ks FROM kabiro.project WHERE id=${projectId}`;
        const parsed = parseKnowledgeState(proj?.ks);
        expect([
          parsed.generation?.state,
          parsed.generation?.pageCount,
          parsed.lastSucceededCommitSha,
          "generations" in (proj?.ks ?? {}),
        ]).toEqual(["succeeded", 1, nextSha, false]);

        let reconciled = 0;
        const done = Promise.withResolvers<void>();
        const updates = createWikiSourceUpdates({
          database: db,
          forge: {
            listPushHooks: async () => [],
            createPushHook: async () => 42,
            configurePushHook: async (_r, id) => id,
          },
          apiURL: offlineEnv.KABIRO_FORGEJO_API_URL,
          publicURL: offlineEnv.KABIRO_FORGEJO_PUBLIC_URL,
          owner: offlineEnv.KABIRO_FORGEJO_OWNER,
          receiverURL: "https://kabiro.invalid",
          signingKey,
          reconcile: async () => {
            reconciled++;
            done.resolve();
          },
        });
        await updates.ensure(projectId);
        const payload = JSON.stringify({
          ref: "refs/heads/main",
          after: nextSha,
          repository: { full_name: "owned/wiki", default_branch: "main" },
        });
        const post = (sig: string) =>
          updates.receive(
            new Request(`https://kabiro.invalid/api/wiki/source-events/${projectId}`, {
              method: "POST",
              headers: { "x-forgejo-event": "push", "x-forgejo-signature": sig },
              body: payload,
            }),
            projectId,
          );
        expect((await post("0".repeat(64))).status).toBe(403);
        expect(
          (
            await post(
              createHmac("sha256", wikiHookSecret(signingKey, projectId))
                .update(payload)
                .digest("hex"),
            )
          ).status,
        ).toBe(202);
        await done.promise;
        const [hp] = await db.client<
          { ks: Record<string, unknown> }[]
        >`SELECT knowledge_state AS ks FROM kabiro.project WHERE id=${projectId}`;
        expect([
          reconciled >= 1,
          parseKnowledgeState(hp?.ks).sourceUpdate?.state,
          "sourceUpdates" in (hp?.ks ?? {}),
        ]).toEqual([true, "ready", false]);

        const { projectId: pAbort, userId: uAbort } = await seedWiki(db, "abort");
        const started = Promise.withResolvers<void>();
        let aborted = false;
        const abortCtl = createKnowledgeController(db, reader, async (input) => {
          started.resolve();
          await new Promise<void>((_, reject) =>
            input.signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(input.signal.reason);
              },
              { once: true },
            ),
          );
          return { pages: [] };
        });
        expect((await abortCtl.generate(pAbort, uAbort))?.state).toBe("pending");
        await started.promise;
        await abortCtl.close();
        expect(aborted).toBe(true);
      }),
    ),
  60_000,
);
