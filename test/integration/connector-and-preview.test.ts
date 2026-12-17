import { expect, test } from "bun:test";
import { canonicalRequirementContent } from "#domain/requirement";
import type { SystemContract } from "#domain/system-contract";
import { createProjectAppPreviews } from "../../apps/kabiro/src/platform/access/runtime";
import {
  approveTicketRequirement,
  seedDeveloper,
  seedMember,
  seedProjectGraph,
  seedSetupReadinessTask,
  seedTicket,
  seedUser,
  type TestDb,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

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
    const revision = "a".repeat(40);
    const calls: string[] = [];
    let sourceUnavailable = state === "unavailable";
    await withForgePreviewEnv(
      (request) => {
        expect(request.method).toBe("GET");
        const url = new URL(request.url);
        calls.push(url.pathname + url.search);
        expect(url.pathname).toBe("/api/v1/repos/owned/app/contents/.kabiro/system.json");
        expect(url.searchParams.get("ref")).toBe(revision);
        if (sourceUnavailable) return new Response(null, { status: 503 });
        return Response.json({
          encoding: "base64",
          sha: "b".repeat(40),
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
        const workspace = uid();
        const { userId: owner, projectId: project } = await seedProjectGraph(database.client, {
          userName: "Mara",
          projectName: "Owned App labels",
          repositoryUrl: `${forgeOrigin}/owned/app.git`,
          membership: { role: "developer", manageProject: false },
        });
        const stranger = await seedUser(database.client, { name: "Mara" });
        await database.client`INSERT INTO kabiro.development_workspace(
          id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
          VALUES(${workspace},${project},'personal',${owner},'main',${revision},${owner})`;

        async function declaredAttempt(workspaceID: string, createdBy: string, paused = false) {
          const id = await recordUncreatedWorkspaceAttempt(database, {
            workspaceID,
            createdBy,
            generation: 1,
            parentHash: "c".repeat(64),
            childHash: "d".repeat(64),
            connectorURL: "wss://owned-app-preview.invalid/internal/runtime-connect",
          });
          await database.client`UPDATE kabiro.runtime_attempt
            SET state=${paused ? "paused" : "ready"},declared_apps='["app","app-editor"]'::jsonb WHERE id=${id}`;
          return id;
        }

        const attempt = await declaredAttempt(workspace, owner, state === "paused");
        const attempts: string[] = [attempt];
        const previews = createProjectAppPreviews(database, () => {
          throw new Error("Declared App names must not start or require a Connector");
        });
        await expect(previews(project, stranger)).rejects.toThrow("Project not found");
        expect(calls).toEqual([]);
        await seedMember(database.client, project, stranger, { updatedBy: owner });
        await database.client`UPDATE auth."user" SET administrator_since=COALESCE(administrator_since,now()) WHERE id=${stranger}`;
        expect(await previews(project, stranger)).toEqual([]);
        expect(calls).toEqual([]);

        if (state === "unavailable") {
          const requirementContent = canonicalRequirementContent({
            summary: "Batch preview label discovery",
            acceptanceCriteria: ["Failed revision lookups are coalesced across batches"],
            nonGoals: [],
          });
          for (let index = 0; index < 5; index++) {
            const ticketID = await seedTicket(database.client, project, owner, { title: "Mara" });
            const requirementRevisionID = await approveTicketRequirement(
              database.client,
              ticketID,
              owner,
              requirementContent,
            );
            const [changeID, ticketWorkspace] = [uid(), uid()];
            const branch = `kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`;
            await database.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
              VALUES(${changeID},${project},${ticketID},${requirementRevisionID},${branch},${revision},'active',${owner})`;
            await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by)
              VALUES(${ticketWorkspace},${project},'ticket',${ticketID},${changeID},${branch},${revision},${owner})`;
            const ticketAttempt = await declaredAttempt(ticketWorkspace, owner);
            await database.client`UPDATE kabiro.change SET runtime_attempt_id=${ticketAttempt} WHERE id=${changeID}`;
            attempts.push(ticketAttempt);
          }
        }

        const first = await previews(project, owner);
        expect(first.map((app) => [app.channel, app.label])).toEqual(
          state === "unavailable"
            ? attempts.flatMap(() => [
                ["app", "App · Mara"],
                ["app-editor", "editor · Mara"],
              ])
            : [
                ["app", "Declared website · Mara"],
                ["app-editor", "Declared visual editor · Mara"],
              ],
        );
        expect(
          first.every((app) => attempts.includes(app.attemptID ?? "") && app.projectID === project),
        ).toBe(true);
        expect(calls).toHaveLength(1);
        if (state !== "unavailable") {
          expect(await previews(project, owner)).toEqual(first);
          expect(calls).toHaveLength(1);
          expect(await previews(project, stranger)).toEqual([]);
          expect(calls).toHaveLength(1);
        } else {
          sourceUnavailable = false;
          const recovered = await previews(project, owner);
          expect(recovered.map((app) => [app.channel, app.label])).toEqual(
            attempts.flatMap(() => [
              ["app", "Declared website · Mara"],
              ["app-editor", "Declared visual editor · Mara"],
            ]),
          );
          expect(calls).toHaveLength(2);
        }
        expect(
          await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${project}`,
        ).toHaveLength(0);
        const [retained] = await database.client<{ state: string; revision: string }[]>`
          SELECT state,revision FROM kabiro.runtime_attempt WHERE id=${attempt}`;
        expect(retained).toEqual({ state: state === "paused" ? "paused" : "ready", revision });
      },
    );
  },
  60_000,
);

test.each([
  "unconfigured",
  "configuring",
  "first-open",
  "not-started",
  "stopped",
  "failed",
  "starting",
  "ready",
  "paused",
] as const)(
  "declared Project Apps are discoverable without commissioning compute: %s",
  async (state) => {
    const revision = "a".repeat(40);
    const contract: SystemContract = {
      version: 1,
      primaryApp: "web",
      apps: ["web", "forms-web", "forms-api", "forms-admin"].map((id, index) => ({
        id,
        label: ["Website", "Forms editor", "Forms API", "Forms administration"][index] ?? id,
        command: ["node", "dev.mjs"],
        port: 4300 + index,
        healthPath: "/",
      })),
    };
    const calls: string[] = [];
    await withForgePreviewEnv(
      (request) => {
        expect(request.method).toBe("GET");
        expect(request.headers.get("authorization")).toBe("Bearer owned-preview-fixture");
        const url = new URL(request.url);
        calls.push(url.pathname + url.search);
        if (url.pathname === "/api/v1/repos/owned/acme")
          return Response.json({
            name: "acme",
            default_branch: "main",
            owner: { login: "owned" },
          });
        if (url.pathname === "/api/v1/repos/owned/acme/branches/main")
          return Response.json({ name: "main", commit: { id: revision } });
        if (url.pathname === "/api/v1/repos/owned/acme/contents/.kabiro/system.json") {
          if (state === "unconfigured" || state === "configuring")
            return Response.json({ message: "Configuration is not confirmed" }, { status: 404 });
          expect(url.searchParams.get("ref")).toBe(revision);
          return Response.json({
            encoding: "base64",
            sha: "b".repeat(40),
            content: Buffer.from(JSON.stringify(contract)).toString("base64"),
          });
        }
        return new Response("Unexpected fixture request", { status: 404 });
      },
      "owned-preview-fixture",
      async (database) => {
        let attempt: string | null = null;
        let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
        try {
          const { userId: owner, projectId: project } = await seedProjectGraph(database.client, {
            userName: "Owned preview reader",
            projectName: "Owned ACME Preview",
            repositoryUrl: "https://owned-app-preview.invalid/owned/acme.git",
            membership: { role: "developer", manageProject: false },
          });
          const contributor = await seedDeveloper(database.client, project, owner, {
            name: "Owned preview reader",
            role: "product-contributor",
          });
          const stranger = await seedUser(database.client, { name: "Owned preview reader" });

          if (state !== "unconfigured") {
            await seedSetupReadinessTask(
              database.client,
              project,
              owner,
              "configuration",
              state === "configuring" ? "pending" : "ready",
            );
          }
          const hasAttempt = !["unconfigured", "configuring", "first-open", "not-started"].includes(
            state,
          );
          if (state !== "first-open")
            await database.client`UPDATE kabiro.project
              SET staging_preview=${JSON.stringify({ state: "pending", revision, runtimeAttemptId: null })}::text::jsonb WHERE id=${project}`;
          if (hasAttempt) {
            native = await nativeJobsFixture(database, project, contract);
            attempt = await native.startStaging(owner);
            await database.client`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${attempt}`;
          }

          const nativeCalls = native?.calls.length ?? 0;
          const previews = createProjectAppPreviews(database, () => {
            throw new Error("Declared Apps must not require live Connector channels");
          });
          await expect(previews(project, stranger)).rejects.toThrow("Project not found");
          expect(calls).toEqual([]);
          const first = await previews(project, contributor);
          if (state === "unconfigured" || state === "configuring") {
            expect(first).toEqual([]);
            expect(calls).toEqual([]);
            expect(
              await database.client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`,
            ).toHaveLength(0);
            return;
          }
          expect(first.map((app) => [app.channel, app.label])).toEqual([
            ["app", "Staging · Website"],
            ["app-forms-web", "Staging · Forms editor"],
            ["app-forms-api", "Staging · Forms API"],
            ["app-forms-admin", "Staging · Forms administration"],
          ]);
          for (const app of first) {
            expect(app.projectID).toBe(project);
            if (["starting", "ready", "paused"].includes(state)) {
              if (!attempt)
                throw Error("The controlled native Staging owner did not bind its Attempt");
              expect(app.attemptID).toBe(attempt);
            } else expect(app.attemptID).toBeUndefined();
          }
          expect(await previews(project, contributor)).toEqual(first);
          expect(calls.filter((path) => path.includes("/contents/"))).toHaveLength(1);
          expect(
            await database.client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`,
          ).toHaveLength(hasAttempt ? 1 : 0);
          expect(
            await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${project}`,
          ).toHaveLength(0);
          expect(
            await database.client`SELECT id FROM kabiro.project WHERE id=${project} AND staging_preview IS NOT NULL`,
          ).toHaveLength(state === "first-open" ? 0 : 1);
          if (hasAttempt) {
            const [retained] = await database.client<{ state: string }[]>`
              SELECT state FROM kabiro.runtime_attempt WHERE id=${attempt}`;
            expect(retained?.state).toBe(state);
          }
          expect(native?.calls.length ?? 0).toBe(nativeCalls);
        } finally {
          await native?.close();
        }
      },
    );
  },
  60_000,
);
