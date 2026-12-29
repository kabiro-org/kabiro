import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createForgejoClient } from "#forge/forge";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import {
  editKnowledgeIn,
  moveKnowledgePage,
} from "../../apps/kabiro/src/planning/knowledge/page-operations";
import {
  createWikiSourceUpdates,
  wikiHookSecret,
} from "../../apps/kabiro/src/planning/knowledge/source-updates";
import {
  seedKnowledgePage,
  seedProjectGraph,
  sha,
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
  KABIRO_AUTH_SECRET: "offline-wiki-wiring-fixture-signing-secret",
};

test.each(["deleted", "disabled"] as const)(
  "periodic repository hook repair uses native inventory after a hook is %s externally",
  (damage) =>
    withTestDb((db) =>
      withEnv(offlineEnv, async () => {
        const { projectId } = await seedProjectGraph(db.client, {
          repositoryUrl: "https://forge.invalid/owned/wiki.git",
        });
        const hooks: Array<{
          id: number;
          active: boolean;
          events: string[];
          branch_filter: string;
          config: { url: string };
        }> = [];
        let writes = 0;
        const forge = createForgejoClient({
          apiURL: offlineEnv.KABIRO_FORGEJO_API_URL,
          token: "offline",
          fetch: async (_url, init) => {
            if (!init?.method || init.method === "GET") return Response.json(hooks);
            writes++;
            const hook = JSON.parse(String(init.body));
            hooks.splice(0, hooks.length, { ...hook, id: 42 });
            return Response.json({ id: 42 });
          },
        });
        const updates = createWikiSourceUpdates({
          database: db,
          forge,
          receiverURL: "https://kabiro.invalid",
          signingKey,
          hookEvents: ["push", "pull_request"],
          reconcile: async () => {},
        });
        await updates.ensure(projectId);
        expect(writes).toBe(1);
        await updates.repair();
        expect(writes).toBe(1);
        if (damage === "deleted") hooks.splice(0);
        else {
          const hook = hooks[0];
          if (!hook) throw new Error("Native hook was not created");
          hook.active = false;
        }
        await updates.repair();
        expect(writes).toBe(2);
        expect(hooks[0]).toMatchObject({
          active: true,
          events: ["pull_request", "push"],
          branch_filter: "*",
        });
        await updates.repair();
        expect(writes).toBe(2);
      }),
    ),
  60_000,
);

test(
  "Wiki create, search, tree mutations, edit/archive, and HMAC repository webhooks",
  () =>
    withTestDb((db) =>
      withEnv(offlineEnv, async () => {
        const { projectId, userId } = await seedProjectGraph(db.client, {
          userName: "Wiki Author",
          projectName: "Owned Wiki",
          repositoryUrl: "https://forge.invalid/owned/wiki.git",
          membership: { role: "developer", manageProject: false },
        });
        const root = await seedKnowledgePage(
          db.client,
          projectId,
          userId,
          "root",
          "root",
          "Invoice webhook flow.",
        );
        const child = await seedKnowledgePage(
          db.client,
          projectId,
          userId,
          "child",
          "child",
          "Details.",
          { parentId: root, sortOrder: 1 },
        );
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

        const created1 = await ctl.create(
          { projectId, title: "Architecture Guide", body: "Overview." },
          userId,
        );
        const created2 = await ctl.create(
          { projectId, title: "Architecture Guide", body: "Second." },
          userId,
        );
        expect([created1.slug, created2.slug]).toEqual([
          "architecture-guide",
          "architecture-guide-2",
        ]);

        expect((await ctl.search(projectId, "invoice", userId)).map((r) => r.kind).sort()).toEqual([
          "document",
          "page",
        ]);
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
            }),
          ),
        ).rejects.toThrow("cycle");
        expect(
          (
            await db.db.transaction((tx) =>
              editKnowledgeIn(
                tx,
                root,
                { expectedVersion: 1, title: "Root v2", body: "Human." },
                userId,
              ),
            )
          ).version,
        ).toBe(2);
        await ctl.archive(root, userId);
        expect(await db.client`SELECT id FROM kabiro.knowledge_page WHERE id=${root}`).toHaveLength(
          0,
        );
        expect(
          (
            await db.client`SELECT parent_id AS "parentId" FROM kabiro.knowledge_page WHERE id=${child}`
          )[0],
        ).toEqual({ parentId: null });

        let reconciled = 0;
        const done = Promise.withResolvers<void>();
        const updates = createWikiSourceUpdates({
          database: db,
          forge: {
            listPushHooks: async () => [],
            createPushHook: async () => 42,
            configurePushHook: async (_r, id) => id,
          },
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
          after: sha("b"),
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
        expect(reconciled).toBeGreaterThanOrEqual(1);
      }),
    ),
  60_000,
);
