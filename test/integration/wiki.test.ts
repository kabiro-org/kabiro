import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { drizzleTransaction } from "#db/client";
import type { WikiPageSnapshot } from "#domain/knowledge";
import {
  moveKnowledgePage,
  setKnowledgePageIcon,
} from "../../apps/kabiro/src/planning/board/knowledge-mutations";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { knowledgeSaveSchema } from "../../apps/kabiro/src/planning/knowledge/contracts";
import {
  createKnowledgeController,
  createKnowledgeService,
} from "../../apps/kabiro/src/planning/knowledge/controller";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import { WikiHumanEditConflict } from "../../apps/kabiro/src/planning/knowledge/generation-support";
import { publishWikiPackage } from "../../apps/kabiro/src/planning/knowledge/publication";
import {
  type KnowledgeGenerationRecord,
  parseKnowledgeState,
} from "../../apps/kabiro/src/planning/knowledge/repository-source";
import {
  createWikiSourceUpdates,
  wikiHookSecret,
} from "../../apps/kabiro/src/planning/knowledge/source-updates";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import {
  seedProjectGraph,
  type TestDb,
  uid,
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";

const baseSha = "a".repeat(40);
const signingKey = "owned-wiki-hook-key-not-a-real-secret";
type Db = TestDb;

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

const seedWikiProject = (db: Db, prefix: string) => {
  const projectId = uid();
  const userId = uid();
  return seedProjectGraph(db.client, {
    userId,
    userName: "Wiki Author",
    email: `${prefix}-${userId}@kabiro.invalid`,
    projectId,
    projectSlug: `${prefix}-${projectId}`,
    projectName: "Owned Wiki",
    repositoryUrl: "https://forge.invalid/owned/wiki.git",
    defaultBranch: "main",
    actorTemplatePath: ".kabiro/actor-template.json",
    membership: { role: "developer", manageProject: false },
  });
};

async function addPage(
  db: Db,
  projectId: string,
  createdBy: string,
  slug: string,
  title: string,
  body: string,
  opts: {
    id?: string;
    generatedBody?: string;
    commitSha?: string;
    state?: "active" | "archived";
    parentId?: string | null;
    sortOrder?: number;
  } = {},
) {
  const id = opts.id ?? uid();
  await db.client`INSERT INTO kabiro.knowledge_page(
    id,project_id,slug,title,state,parent_id,sort_order,icon,current_revision_id,
    current_body,generated_body,version,source_commit_sha,created_by
  ) VALUES(
    ${id},${projectId},${slug},${title},${opts.state ?? "active"},${opts.parentId ?? null},
    ${opts.sortOrder ?? 0},'knowledge',NULL,${body},${opts.generatedBody ?? body},1,
    ${opts.commitSha ?? baseSha},${createdBy}
  )`;
  return id;
}

async function seedGeneration(
  db: Db,
  projectId: string,
  userId: string,
  fields: Partial<KnowledgeGenerationRecord> & {
    id: string;
    state: KnowledgeGenerationRecord["state"];
    sourceCommitSha: string;
  },
) {
  const now = new Date().toISOString();
  const gen: KnowledgeGenerationRecord = {
    projectId,
    pageCount: null,
    failure: null,
    createdBy: userId,
    modelId: "controlled-wiki",
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: fields.state === "succeeded" || fields.state === "failed" ? now : null,
    ...fields,
  };
  await db.client`UPDATE kabiro.project
    SET knowledge_state = jsonb_build_object(
      'generation', ${JSON.stringify(gen)}::jsonb,
      'lastSucceededCommitSha', ${fields.state === "succeeded" ? fields.sourceCommitSha : null}::text,
      'sourceUpdate', knowledge_state->'sourceUpdate'
    )
    WHERE id=${projectId}`;
}

const fakeReader = (files: Record<string, string>, headSha = baseSha) => {
  let blobReads = 0;
  return {
    blobReads: () => blobReads,
    reader: {
      getDefaultBranch: async () => ({ name: "main", headSha }),
      listFiles: async () =>
        Object.entries(files).map(([path, content]) => ({
          path,
          sha: `blob-${path}-${headSha.slice(0, 6)}`,
          size: Buffer.byteLength(content),
        })),
      getFileInfo: async (_repo: unknown, path: string) => {
        blobReads++;
        const content = files[path];
        if (content === undefined) throw new Error("Missing file");
        return { path, sha: `blob-${path}`, size: Buffer.byteLength(content), content };
      },
    },
  };
};

describe("Wiki search, tree organization, and human edits", () => {
  test(
    "Wiki search combines active pages and repository Markdown docs while caching blob reads",
    () =>
      withTestDb((db) =>
        withEnv(offlineEnv, async () => {
          const { projectId, userId } = await seedWikiProject(db, "search");
          await addPage(db, projectId, userId, "billing", "Billing Guide", "Invoice webhook flow.");
          const fake = fakeReader({
            "docs/invoices.md": "# Invoices\n\nWebhook retries handle transient errors.",
            "src/index.ts": "export const ok = true;",
          });
          const ctl = createKnowledgeController(db, fake.reader);
          try {
            const first = await ctl.search(projectId, "webhook", userId);
            expect(first.map((r) => r.kind).sort()).toEqual(["document", "page"]);
            const readsAfterFirst = fake.blobReads();
            await ctl.search(projectId, "retries", userId);
            expect(fake.blobReads()).toBe(readsAfterFirst);
          } finally {
            await ctl.close();
          }
        }),
      ),
    30_000,
  );

  test(
    "moveKnowledgePage, setKnowledgePageIcon, editKnowledgeIn, and archive enforce versions and preserve children",
    () =>
      withTestDb((db) =>
        withEnv(offlineEnv, async () => {
          const { projectId, userId } = await seedWikiProject(db, "org");
          const root = await addPage(db, projectId, userId, "root", "Root", "Overview.");
          const child = await addPage(db, projectId, userId, "child", "Child", "Details.", {
            parentId: root,
            sortOrder: 1,
          });

          // Reject cycle when moving root under child.
          await expect(
            db.client.begin((tx) =>
              moveKnowledgePage(drizzleTransaction(tx), userId, {
                projectId,
                pageId: root,
                parentId: child,
                beforeId: null,
                expectedVersion: 1,
              }),
            ),
          ).rejects.toThrow("cycle");

          await db.client.begin((tx) =>
            setKnowledgePageIcon(drizzleTransaction(tx), userId, {
              projectId,
              pageId: root,
              icon: "home",
              expectedVersion: 1,
            }),
          );
          const planning = createPlanningService(db);
          const outline = await planning.listKnowledgeOutline(userId, projectId);
          expect(outline.pages.find((p) => p.id === root)?.icon).toBe("home");

          // Manual edit bumps version and validates with knowledgeSaveSchema.
          const saved = knowledgeSaveSchema.parse(
            await db.client.begin((tx) =>
              editKnowledgeIn(
                tx,
                root,
                { expectedVersion: 2, title: "Root v2", body: "Updated human copy." },
                userId,
              ),
            ),
          );
          expect(saved.version).toBe(3);

          // Archiving parent re-parents active children to root level.
          const ctl = createKnowledgeController(db, fakeReader({}).reader);
          try {
            await ctl.archive(root, 3, userId);
            const [reparented] = await db.client<{ parentId: string | null; state: string }[]>`
              SELECT parent_id AS "parentId", state FROM kabiro.knowledge_page WHERE id=${child}`;
            expect(reparented).toEqual({ parentId: null, state: "active" });
          } finally {
            await ctl.close();
          }
        }),
      ),
    30_000,
  );
});

describe("Wiki generation, checked publication, and single-object knowledgeState", () => {
  test(
    "publishWikiPackage detects human edit conflicts and records single-object generation + lastSucceededCommitSha",
    () =>
      withTestDb((db) =>
        withEnv(offlineEnv, async () => {
          const { projectId, userId } = await seedWikiProject(db, "pub");
          const pageID = await addPage(
            db,
            projectId,
            userId,
            "guide",
            "Guide",
            "Human paragraph.",
            {
              generatedBody: "Original paragraph.",
            },
          );
          const genID = uid();
          const attemptID = uid();
          const nextSha = "b".repeat(40);
          await seedGeneration(db, projectId, userId, {
            id: genID,
            state: "running",
            sourceCommitSha: nextSha,
            attemptId: attemptID,
          });
          const snapshots = await db.client<WikiPageSnapshot[]>`
            SELECT id,slug,title,current_body AS body,version::int AS version,
              current_revision_id AS "revisionId",parent_id AS "parentId",state,citations
            FROM kabiro.knowledge_page WHERE project_id=${projectId}`;

          // Overlapping human edit raises WikiHumanEditConflict without overwriting.
          await expect(
            publishWikiPackage(db, {
              generationID: genID,
              attemptID,
              projectID: projectId,
              userID: userId,
              commitSha: nextSha,
              pages: snapshots,
              complete: false,
              output: {
                pages: [
                  {
                    id: pageID,
                    slug: "guide",
                    title: "Guide",
                    body: "Conflicting AI paragraph.",
                    parentSlug: null,
                    sources: ["README.md"],
                  },
                ],
              },
            }),
          ).rejects.toBeInstanceOf(WikiHumanEditConflict);

          // Non-conflicting new page publication completes generation and sets lastSucceededCommitSha.
          const published = await publishWikiPackage(db, {
            generationID: genID,
            attemptID,
            projectID: projectId,
            userID: userId,
            commitSha: nextSha,
            pages: snapshots,
            complete: true,
            output: {
              pages: [
                {
                  id: null,
                  slug: "setup",
                  title: "Setup",
                  body: "Install dependencies.",
                  parentSlug: null,
                  sources: ["README.md"],
                },
              ],
            },
          });
          expect(published).toBeTruthy();
          const [proj] = await db.client<{ ks: Record<string, unknown> }[]>`
            SELECT knowledge_state AS ks FROM kabiro.project WHERE id=${projectId}`;
          const parsed = parseKnowledgeState(proj?.ks);
          expect(parsed.generation?.state).toBe("succeeded");
          expect(parsed.generation?.pageCount).toBe(1);
          expect(parsed.lastSucceededCommitSha).toBe(nextSha);
          expect("generations" in (proj?.ks ?? {})).toBe(false);
        }),
      ),
    30_000,
  );

  test(
    "Wiki service generate & shutdown lifecycle aborts in-flight generation cleanly",
    () =>
      withTestDb((db) =>
        withEnv(offlineEnv, async () => {
          const { projectId, userId } = await seedWikiProject(db, "shutdown");
          const fake = fakeReader({ "README.md": "# Project\n\nOverview." });
          const started = Promise.withResolvers<void>();
          let aborted = false;
          const ctl = createKnowledgeController(db, fake.reader, async (input) => {
            started.resolve();
            await new Promise<void>((_, reject) => {
              input.signal.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(input.signal.reason);
                },
                { once: true },
              );
            });
            return { pages: [] };
          });
          const service = createKnowledgeService({
            controller: ctl,
            access: createAccessController(db),
            observeRetry: async () => {},
          });
          const gen = await service.generate(userId, projectId);
          expect(gen?.state).toBe("pending");
          await started.promise;
          await ctl.close();
          expect(aborted).toBe(true);
          expect(
            await db.client`SELECT id FROM kabiro.knowledge_page WHERE project_id=${projectId}`,
          ).toHaveLength(0);
        }),
      ),
    30_000,
  );
});

describe("Wiki source-update webhooks", () => {
  test(
    "HMAC-verified push webhook records single-object sourceUpdate and drains via reconcile",
    () =>
      withTestDb((db) =>
        withEnv(offlineEnv, async () => {
          const { projectId, userId } = await seedWikiProject(db, "hook");
          const nextSha = "c".repeat(40);
          await seedGeneration(db, projectId, userId, {
            id: uid(),
            state: "succeeded",
            sourceCommitSha: nextSha,
          });
          let reconciled = 0;
          const updates = createWikiSourceUpdates({
            database: db,
            forge: {
              listPushHooks: async () => [],
              createPushHook: async () => 42,
              configurePushHook: async (_r, id) => id,
              getDefaultBranch: async () => ({ name: "main", headSha: nextSha }),
            },
            apiURL: offlineEnv.KABIRO_FORGEJO_API_URL,
            publicURL: offlineEnv.KABIRO_FORGEJO_PUBLIC_URL,
            owner: offlineEnv.KABIRO_FORGEJO_OWNER,
            receiverURL: "https://kabiro.invalid",
            signingKey,
            reconcile: async () => {
              reconciled++;
            },
          });
          await updates.ensure(projectId);

          const payload = JSON.stringify({
            ref: "refs/heads/main",
            after: nextSha,
            repository: { full_name: "owned/wiki", default_branch: "main" },
          });
          const sig = createHmac("sha256", wikiHookSecret(signingKey, projectId))
            .update(payload)
            .digest("hex");

          // Invalid signature rejected with 403.
          const bad = await updates.receive(
            new Request(`https://kabiro.invalid/api/wiki/source-events/${projectId}`, {
              method: "POST",
              headers: { "x-forgejo-event": "push", "x-forgejo-signature": "0".repeat(64) },
              body: payload,
            }),
            projectId,
          );
          expect(bad.status).toBe(403);

          // Valid signature accepted with 202 and stored as single sourceUpdate object.
          const ok = await updates.receive(
            new Request(`https://kabiro.invalid/api/wiki/source-events/${projectId}`, {
              method: "POST",
              headers: { "x-forgejo-event": "push", "x-forgejo-signature": sig },
              body: payload,
            }),
            projectId,
          );
          expect(ok.status).toBe(202);
          await db.client`UPDATE kabiro.project
            SET knowledge_state = jsonb_set(knowledge_state, '{sourceUpdate,nextAttemptAt}', to_jsonb((now() - interval '1 second')::text))
            WHERE id=${projectId}`;
          expect(await updates.drain()).toBe(true);
          expect(reconciled).toBeGreaterThanOrEqual(1);
          const [proj] = await db.client<{ ks: Record<string, unknown> }[]>`
            SELECT knowledge_state AS ks FROM kabiro.project WHERE id=${projectId}`;
          const parsed = parseKnowledgeState(proj?.ks);
          expect(parsed.sourceUpdate?.handledVersion).toBe("1");
          expect("sourceUpdates" in (proj?.ks ?? {})).toBe(false);
        }),
      ),
    30_000,
  );
});
