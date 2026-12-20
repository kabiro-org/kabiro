import { expect, test } from "bun:test";
import { canonicalRequirementContent } from "#domain/requirement";
import type { SystemContract } from "#domain/system-contract";
import { createForgejoClient } from "#forge/forge";
import { createProjectAppPreviews } from "../../apps/kabiro/src/coding/runtime/previews";
import {
  approveTicketRequirement,
  seedDeveloper,
  seedMember,
  seedProjectGraph,
  seedSetupReadinessTask,
  seedTicket,
  seedUser,
  sha,
  type TestDb,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

const revision = sha("a");
const withForgePreviewEnv = <T>(
  handler: (request: Request) => Response | Promise<Response>,
  token: string,
  fn: (database: TestDb, forgeOrigin: string) => Promise<T>,
) =>
  withTestDb(
    (database) =>
      withMockHttpServer(handler, ({ url }) =>
        withEnv(
          {
            KABIRO_FORGEJO_API_URL: `${url}/api/v1/`,
            KABIRO_FORGEJO_PUBLIC_URL: "https://owned-app-preview.invalid",
            KABIRO_FORGEJO_TOKEN: token,
            KABIRO_FORGEJO_OWNER: "owned",
          },
          () => fn(database, url),
        ),
      ),
    { endTimeout: 2 },
  );

test.each(["ready", "paused", "unavailable"] as const)(
  "Development App names come from their admitted revision without compute: %s",
  async (state) => {
    const calls: string[] = [];
    let unavailable = state === "unavailable";
    await withForgePreviewEnv(
      (request) => {
        const url = new URL(request.url);
        calls.push(url.pathname + url.search);
        expect([request.method, url.pathname, url.searchParams.get("ref")]).toEqual([
          "GET",
          "/api/v1/repos/owned/app/contents/.kabiro/system.json",
          revision,
        ]);
        if (unavailable) return new Response(null, { status: 503 });
        return Response.json({
          encoding: "base64",
          sha: sha("b"),
          content: Buffer.from(
            JSON.stringify({
              version: 1,
              primaryApp: "website",
              apps: [
                {
                  id: "website",
                  label: "Declared website",
                  command: ["node", "web.mjs"],
                  port: 4321,
                  healthPath: "/",
                },
                {
                  id: "editor",
                  label: "Declared visual editor",
                  command: ["node", "editor.mjs"],
                  port: 3002,
                  healthPath: "/",
                },
              ],
            }),
          ).toString("base64"),
        });
      },
      "owned-preview-label-fixture",
      async (database, forgeOrigin) => {
        const sql = database.client;
        const workspace = uid();
        const { userId: owner, projectId: project } = await seedProjectGraph(sql, {
          userName: "Mara",
          projectName: "Owned App labels",
          repositoryUrl: `${forgeOrigin}/owned/app.git`,
          membership: { role: "developer", manageProject: false },
        });
        const stranger = await seedUser(sql, { name: "Mara" });
        await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
          VALUES(${workspace},${project},'personal',${owner},'main',${revision},${owner})`;

        const declaredAttempt = async (workspaceID: string, paused = false) => {
          const id = await recordUncreatedWorkspaceAttempt(database, {
            workspaceID,
            createdBy: owner,
            generation: 1,
            connectorURL: "wss://owned-app-preview.invalid/internal/runtime-connect",
          });
          await sql`UPDATE kabiro.runtime_attempt SET state=${paused ? "paused" : "ready"},declared_apps='["app","app-editor"]'::jsonb WHERE id=${id}`;
          return id;
        };

        const attempt = await declaredAttempt(workspace, state === "paused");
        const attempts = [attempt];
        const previews = createProjectAppPreviews(
          database,
          createForgejoClient({
            apiURL: `${forgeOrigin}/api/v1/`,
            token: "owned-preview-label-fixture",
          }),
          () => {
            throw new Error("Must not require Connector");
          },
        );
        await expect(previews(project, stranger)).rejects.toThrow("Project not found");
        expect(calls).toEqual([]);
        await seedMember(sql, project, stranger, { updatedBy: owner });
        await sql`UPDATE auth."user" SET administrator_since=COALESCE(administrator_since,now()) WHERE id=${stranger}`;
        expect([await previews(project, stranger), calls]).toEqual([[], []]);

        if (state === "unavailable") {
          const req = canonicalRequirementContent({
            summary: "Batch",
            acceptanceCriteria: ["Coalesced"],
            nonGoals: [],
          });
          for (let i = 0; i < 5; i++) {
            const ticketID = await seedTicket(sql, project, owner, { title: "Mara" });
            const revID = await approveTicketRequirement(sql, ticketID, owner, req);
            const [changeID, tw] = [uid(), uid()];
            const branch = `kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`;
            await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by) VALUES(${changeID},${project},${ticketID},${revID},${branch},${revision},'active',${owner})`;
            await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by) VALUES(${tw},${project},'ticket',${ticketID},${changeID},${branch},${revision},${owner})`;
            const ta = await declaredAttempt(tw);
            await sql`UPDATE kabiro.change SET runtime_attempt_id=${ta} WHERE id=${changeID}`;
            attempts.push(ta);
          }
        }

        const expected = (ok: boolean) =>
          attempts.flatMap(() =>
            ok
              ? [
                  ["app", "Declared website · Mara"],
                  ["app-editor", "Declared visual editor · Mara"],
                ]
              : [
                  ["app", "App · Mara"],
                  ["app-editor", "editor · Mara"],
                ],
          );
        const first = await previews(project, owner);
        expect(first.map((a) => [a.channel, a.label])).toEqual(expected(state !== "unavailable"));
        expect([
          first.every((a) => attempts.includes(a.attemptID ?? "") && a.projectID === project),
          calls.length,
        ]).toEqual([true, 1]);
        if (state !== "unavailable") {
          expect([
            await previews(project, owner),
            await previews(project, stranger),
            calls.length,
          ]).toEqual([first, [], 1]);
        } else {
          unavailable = false;
          expect([
            (await previews(project, owner)).map((a) => [a.channel, a.label]),
            calls.length,
          ]).toEqual([expected(true), 2]);
        }
        expect([
          (await sql`SELECT id FROM kabiro.agent_turn WHERE project_id=${project}`).length,
          (
            await sql<
              { state: string; revision: string }[]
            >`SELECT state,revision FROM kabiro.runtime_attempt WHERE id=${attempt}`
          )[0],
        ]).toEqual([0, { state: state === "paused" ? "paused" : "ready", revision }]);
      },
    );
  },
  60_000,
);

test.each(["unconfigured", "configuring", "not-started", "ready", "paused"] as const)(
  "declared Project Apps are discoverable without commissioning compute: %s",
  async (state) => {
    const contract: SystemContract = {
      version: 1,
      primaryApp: "web",
      apps: ["web", "forms-web", "forms-api", "forms-admin"].map((id, i) => ({
        id,
        label: ["Website", "Forms editor", "Forms API", "Forms administration"][i] ?? id,
        command: ["node", "dev.mjs"],
        port: 4300 + i,
        healthPath: "/",
      })),
    };
    const calls: string[] = [];
    await withForgePreviewEnv(
      (request) => {
        expect([request.method, request.headers.get("authorization")]).toEqual([
          "GET",
          "Bearer owned-preview-fixture",
        ]);
        const url = new URL(request.url);
        calls.push(url.pathname + url.search);
        if (url.pathname === "/api/v1/repos/owned/acme")
          return Response.json({ name: "acme", default_branch: "main", owner: { login: "owned" } });
        if (url.pathname === "/api/v1/repos/owned/acme/branches/main")
          return Response.json({ name: "main", commit: { id: revision } });
        if (url.pathname === "/api/v1/repos/owned/acme/contents/.kabiro/system.json") {
          if (state === "unconfigured" || state === "configuring")
            return Response.json({ message: "Not confirmed" }, { status: 404 });
          expect(url.searchParams.get("ref")).toBe(revision);
          return Response.json({
            encoding: "base64",
            sha: sha("b"),
            content: Buffer.from(JSON.stringify(contract)).toString("base64"),
          });
        }
        return new Response("Unexpected", { status: 404 });
      },
      "owned-preview-fixture",
      async (database, forgeOrigin) => {
        const sql = database.client;
        let attempt: string | null = null;
        let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
        try {
          const { userId: owner, projectId: project } = await seedProjectGraph(sql, {
            userName: "Reader",
            projectName: "ACME Preview",
            repositoryUrl: "https://owned-app-preview.invalid/owned/acme.git",
            membership: { role: "developer", manageProject: false },
          });
          const contributor = await seedDeveloper(sql, project, owner, {
            name: "Reader",
            role: "product-contributor",
          });
          const stranger = await seedUser(sql, { name: "Stranger" });
          if (state !== "unconfigured")
            await seedSetupReadinessTask(
              sql,
              project,
              owner,
              "configuration",
              state === "configuring" ? "pending" : "ready",
            );
          const hasAttempt = state === "ready" || state === "paused";
          if (hasAttempt) {
            native = await nativeJobsFixture(database, project, contract);
            attempt = await native.startStaging(owner, undefined, revision);
            await sql`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${attempt}`;
          }

          const nativeCalls = native?.calls.length ?? 0;
          const previews = createProjectAppPreviews(
            database,
            createForgejoClient({
              apiURL: `${forgeOrigin}/api/v1/`,
              token: "owned-preview-fixture",
            }),
            () => {
              throw new Error("Must not require live Connector");
            },
          );
          await expect(previews(project, stranger)).rejects.toThrow("Project not found");
          expect(calls).toEqual([]);
          const first = await previews(project, contributor);
          if (state === "unconfigured" || state === "configuring") {
            expect([
              first,
              calls,
              (await sql`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`).length,
            ]).toEqual([[], [], 0]);
            return;
          }
          const expectedAttempt = hasAttempt ? (attempt ?? undefined) : undefined;
          expect(first.map((a) => [a.channel, a.label, a.projectID, a.attemptID])).toEqual([
            ["app", "Staging · Website", project, expectedAttempt],
            ["app-forms-web", "Staging · Forms editor", project, expectedAttempt],
            ["app-forms-api", "Staging · Forms API", project, expectedAttempt],
            ["app-forms-admin", "Staging · Forms administration", project, expectedAttempt],
          ]);
          expect([
            await previews(project, contributor),
            calls.filter((p) => p.includes("/contents/")).length,
            (await sql`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`).length,
            (await sql`SELECT id FROM kabiro.agent_turn WHERE project_id=${project}`).length,
            (
              await sql`SELECT id FROM kabiro.project WHERE id=${project} AND staging_attempt_id IS NOT NULL`
            ).length,
            native?.calls.length ?? 0,
          ]).toEqual([first, 1, hasAttempt ? 1 : 0, 0, hasAttempt ? 1 : 0, nativeCalls]);
          if (hasAttempt)
            expect(
              (
                await sql<
                  { state: string }[]
                >`SELECT state FROM kabiro.runtime_attempt WHERE id=${attempt}`
              )[0]?.state,
            ).toBe(state);
        } finally {
          await native?.close();
        }
      },
    );
  },
  60_000,
);
