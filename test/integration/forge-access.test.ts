import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalRequirementContent } from "#domain/requirement";
import { createForgejoClient } from "#forge/forge";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createProjectAppPreviews } from "../../apps/kabiro/src/coding/runtime/previews";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { createForgeAccessReconciliation } from "../../apps/kabiro/src/platform/access/forge";
import { fixture } from "../fixtures/change-agent-turns";
import {
  seedProjectGraph,
  seedSetupReadinessTask,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

test(
  "branch protection, reconciliation, and Forge origin admission enforce configured Forgejo boundaries",
  () =>
    withTestDb(
      async (database) => {
        const sql = database.client;
        const owned = await fixture(undefined, undefined, database);
        try {
          const repo = `build-turn-${owned.projectID.replaceAll("-", "").slice(0, 12)}`;
          const [rev, publicURL, slug] = [
            "a".repeat(40),
            "https://git.owned.invalid",
            `public-${owned.projectID}`,
          ];

          await sql`UPDATE kabiro.project SET repository_url=${`${publicURL}/kabiro/${repo}.git`} WHERE id=${owned.projectID}`;
          const protections: Array<{ protectedFiles?: string | undefined }> = [];
          let loseProtect = false;
          const access = createForgeAccessReconciliation({
            database,
            owner: "kabiro",
            forge: {
              protectBranch: async (i) => {
                protections.push(i);
                if (loseProtect) throw new Error("ack lost");
              },
            },
          });
          await access.protectChange(owned.changeID, ["dev-a", "dev-b"]);
          loseProtect = true;
          await expect(access.protectChange(owned.changeID, ["dev-a"])).rejects.toThrow("ack lost");
          loseProtect = false;
          await access.protectMain(owned.projectID, repo, "main");
          expect(protections.at(-1)?.protectedFiles).toBe(
            ".forgejo/workflows/kabiro-verification.yml",
          );

          const mockForge = {
            getDefaultBranch: async () => ({ name: "main", headSha: rev }),
            getBranch: async (_r: unknown, name: string) => ({ name, headSha: rev }),
            ensureBranch: async (_r: unknown, name: string) => ({ name, headSha: rev }),
          } as unknown as ReturnType<typeof createForgejoClient>;
          await withMockHttpServer(
            (req) => {
              const p = new URL(req.url).pathname;
              if (p === `/api/v1/repos/owned/${slug}` || p === "/api/v1/repos/owned/app")
                return Response.json({
                  name: p.endsWith("/app") ? "app" : slug,
                  owner: { login: "owned" },
                  default_branch: "main",
                });
              if (p.endsWith("/branches/main"))
                return Response.json({ name: "main", commit: { id: rev } });
              return Response.json({
                encoding: "base64",
                sha: "b".repeat(40),
                content: Buffer.from(
                  '{"version":1,"primaryApp":"web","apps":[{"id":"web","label":"Site","command":["node","s.mjs"],"port":4300,"healthPath":"/"}]}',
                ).toString("base64"),
              });
            },
            ({ url: forgeOrigin }) =>
              withEnv(
                {
                  KABIRO_FORGEJO_API_URL: `${forgeOrigin}/api/v1/`,
                  KABIRO_FORGEJO_PUBLIC_URL: publicURL,
                  KABIRO_FORGEJO_TOKEN: "tok",
                  KABIRO_FORGEJO_OWNER: "owned",
                },
                async () => {
                  const changes = createChangeController(
                    database,
                    {
                      stop: async () => {
                        throw Error("no");
                      },
                    },
                    undefined,
                    undefined,
                    mockForge,
                  );
                  const content = canonicalRequirementContent({
                    summary: "Origin",
                    acceptanceCriteria: ["Exact"],
                    nonGoals: [],
                  });
                  const digest = createHash("sha256").update(content).digest("hex");
                  for (const [repoUrl, allowed] of [
                    [`${publicURL}/owned/repo.git`, true],
                    ["file:///owned/repo.git", false],
                  ] as const) {
                    const [pid, tid, rid] = [uid(), uid(), uid()];
                    await seedProjectGraph(sql, {
                      existingUserId: owned.userID,
                      projectId: pid,
                      projectSlug: `p-${pid}`,
                      projectName: "P",
                      repositoryUrl: repoUrl,
                      membership: { role: "developer", manageProject: false },
                      ticket: { id: tid, title: "T" },
                    });
                    await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by) VALUES(${rid},${tid},'requirement',1,${content},${digest},${owned.userID})`;
                    await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${rid},requirement_approved_by=${owned.userID},requirement_approved_at=now() WHERE id=${tid}`;
                    const adm = { commandID: uid(), revisionID: rid, admitBuild: async () => {} };
                    if (allowed) {
                      const ch = await changes.start(tid, owned.userID, adm);
                      if (!ch) throw Error("Not admitted");
                      await eventually(
                        () => changes.get(ch.id),
                        (c) => c?.state === "active",
                        "Not active",
                      );
                    } else await expect(changes.start(tid, owned.userID, adm)).rejects.toThrow();
                  }

                  const previewProjectID = uid();
                  await seedProjectGraph(sql, {
                    existingUserId: owned.userID,
                    projectId: previewProjectID,
                    projectSlug: `preview-${previewProjectID}`,
                    projectName: "Preview",
                    repositoryUrl: `${publicURL}/owned/app.git`,
                    membership: { role: "product-contributor", manageProject: false },
                  });
                  await seedSetupReadinessTask(
                    sql,
                    previewProjectID,
                    owned.userID,
                    "configuration",
                    "ready",
                  );
                  const previewForge = createForgejoClient({
                    apiURL: `${forgeOrigin}/api/v1/`,
                    token: "tok",
                  });
                  const previews = createProjectAppPreviews(database, previewForge, () => {
                    throw Error("no");
                  });
                  expect((await previews(previewProjectID, owned.userID))[0]).toMatchObject({
                    channel: "app",
                    port: 4300,
                    state: "not-started",
                  });
                  await sql`UPDATE kabiro.project SET repository_url='file:///owned/app.git' WHERE id=${previewProjectID}`;
                  await expect(previews(previewProjectID, owned.userID)).rejects.toThrow(
                    "configured Kabiro Forgejo",
                  );

                  expect(kabiroForgeSource(`${publicURL}/owned/${slug}.git`)).toEqual({
                    owner: "owned",
                    name: slug,
                  });
                  expect(() => kabiroForgeSource("file:///owned/x.git")).toThrow();
                },
              ),
          );
        } finally {
          owned.restoreEnvironment();
        }
      },
      { endTimeout: 0 },
    ),
  60_000,
);
