import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { SystemContract } from "#domain/system-contract/system-contract";
import { createProjectAppPreviews } from "../../apps/kabiro/src/access/previews";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/uncreated-workspace-attempt";

test.each(["ready", "paused", "unavailable"] as const)(
  "Development App names come from their admitted revision without compute: %s",
  async (state) => {
    const kabiro = await kabiroProcess();
    const database = kabiro.connect();
    const owner = crypto.randomUUID();
    const stranger = crypto.randomUUID();
    const project = crypto.randomUUID();
    const workspace = crypto.randomUUID();
    const revision = "a".repeat(40);
    const calls: string[] = [];
    let sourceUnavailable = state === "unavailable";
    const forge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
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
    });
    const previous = {
      KABIRO_FORGEJO_API_URL: process.env["KABIRO_FORGEJO_API_URL"],
      KABIRO_FORGEJO_PUBLIC_URL: process.env["KABIRO_FORGEJO_PUBLIC_URL"],
      KABIRO_FORGEJO_TOKEN: process.env["KABIRO_FORGEJO_TOKEN"],
      KABIRO_FORGEJO_OWNER: process.env["KABIRO_FORGEJO_OWNER"],
    };
    try {
      process.env["KABIRO_FORGEJO_API_URL"] = `${forge.url}api/v1/`;
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://owned-app-preview.invalid";
      process.env["KABIRO_FORGEJO_TOKEN"] = "owned-preview-label-fixture";
      process.env["KABIRO_FORGEJO_OWNER"] = "owned";
      for (const id of [owner, stranger])
        await database.client`INSERT INTO auth."user"(id,name,email)
          VALUES(${id},'Mara',${`${id}@kabiro.local`})`;
      await database.client`INSERT INTO kabiro.project(
        id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${project},${`labels-${project}`},'Owned App labels',${`${forge.url}owned/app.git`},
          'main','.kabiro/actor-template.json',${owner})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${project},${owner},'developer',${owner})`;
      await database.client`INSERT INTO kabiro.development_workspace(
        id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
        VALUES(${workspace},${project},'personal',${owner},'main',${revision},${owner})`;
      async function declaredAttempt(
        workspaceID: string,
        createdBy: string,
        paused = false,
        generation = 1,
      ) {
        const id = await recordUncreatedWorkspaceAttempt(database, {
          workspaceID,
          createdBy,
          generation,
          parentHash: "c".repeat(64),
          childHash: "d".repeat(64),
          connectorURL: "wss://owned-app-preview.invalid/internal/runtime-connect",
        });
        await database.client`UPDATE kabiro.runtime_attempt
          SET state=${paused ? "paused" : "ready"},declared_apps='["app","app-editor"]'::jsonb
          WHERE id=${id}`;
        return id;
      }
      const attempt = await declaredAttempt(workspace, owner, state === "paused");
      const attempts: string[] = [attempt];
      if (state === "unavailable") {
        // More than one read batch must still share the same failed lookup.
        const canonical = JSON.stringify({
          summary: "Batch preview",
          acceptanceCriteria: ["ok"],
          nonGoals: [],
        });
        const digest = createHash("sha256").update(canonical).digest("hex");
        for (let index = 0; index < 5; index++) {
          const ticketID = crypto.randomUUID();
          const revID = crypto.randomUUID();
          const approvalID = crypto.randomUUID();
          const changeID = crypto.randomUUID();
          const otherWorkspace = crypto.randomUUID();
          const branch = `kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`;
          await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by)
            VALUES(${ticketID},${project},'Mara',${owner})`;
          await database.client`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by)
            VALUES(${revID},${ticketID},1,${canonical},${digest},${owner})`;
          await database.client`INSERT INTO kabiro.requirement_approval(id,ticket_id,requirement_revision_id,approved_by)
            VALUES(${approvalID},${ticketID},${revID},${owner})`;
          await database.client`INSERT INTO kabiro.change(id,project_id,ticket_id,requirement_approval_id,branch_name,base_sha,state,created_by)
            VALUES(${changeID},${project},${ticketID},${approvalID},${branch},${revision},'active',${owner})`;
          await database.client`INSERT INTO kabiro.development_workspace(
            id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by)
            VALUES(${otherWorkspace},${project},'ticket',${ticketID},${changeID},${branch},${revision},${owner})`;
          const otherAttempt = await declaredAttempt(otherWorkspace, owner);
          await database.client`UPDATE kabiro.change SET runtime_attempt_id=${otherAttempt} WHERE id=${changeID}`;
          attempts.push(otherAttempt);
        }
      }
      const previews = createProjectAppPreviews(database, () => {
        throw new Error("Declared App names must not start or require a Connector");
      });
      await expect(previews(project, stranger)).rejects.toThrow("Project not found");
      expect(calls).toEqual([]);
      if (state !== "unavailable") {
        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
          VALUES(${project},${stranger},'developer',${owner})`;
        await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${stranger}`;
        expect(await previews(project, stranger)).toEqual([]);
        expect(calls).toEqual([]);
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
      if (state !== "unavailable") {
        await database.client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${stranger}`;
        await database.client`UPDATE kabiro.project_membership SET role='product-contributor'
          WHERE project_id=${project} AND user_id=${stranger}`;
        expect(await previews(project, stranger)).toEqual([]);
        expect(calls).toHaveLength(1);
      }
      expect(
        await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${project}`,
      ).toHaveLength(0);
      const [retained] = await database.client<{ state: string; revision: string }[]>`
        SELECT state,revision FROM kabiro.runtime_attempt WHERE id=${attempt}`;
      expect(retained).toEqual({ state: state === "paused" ? "paused" : "ready", revision });
    } finally {
      for (const [name, value] of Object.entries(previous))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      forge.stop(true);
      await database.client.end({ timeout: 2 });
      await kabiro.dispose();
    }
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
    const kabiro = await kabiroProcess();
    const database = kabiro.connect();
    const owner = crypto.randomUUID();
    const contributor = crypto.randomUUID();
    const stranger = crypto.randomUUID();
    const project = crypto.randomUUID();
    let attempt: string | null = null;
    let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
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
    const forge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        expect(request.method).toBe("GET");
        expect(request.headers.get("authorization")).toBe("Bearer owned-preview-fixture");
        const url = new URL(request.url);
        calls.push(url.pathname + url.search);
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
    });
    const previous = {
      KABIRO_FORGEJO_API_URL: process.env["KABIRO_FORGEJO_API_URL"],
      KABIRO_FORGEJO_PUBLIC_URL: process.env["KABIRO_FORGEJO_PUBLIC_URL"],
      KABIRO_FORGEJO_TOKEN: process.env["KABIRO_FORGEJO_TOKEN"],
      KABIRO_FORGEJO_OWNER: process.env["KABIRO_FORGEJO_OWNER"],
    };
    try {
      process.env["KABIRO_FORGEJO_API_URL"] = `${forge.url}api/v1/`;
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://owned-app-preview.invalid";
      process.env["KABIRO_FORGEJO_TOKEN"] = "owned-preview-fixture";
      process.env["KABIRO_FORGEJO_OWNER"] = "owned";
      for (const id of [owner, contributor, stranger])
        await database.client`INSERT INTO auth."user"(id,name,email)
          VALUES(${id},'Owned preview reader',${`${id}@kabiro.local`})`;
      await database.client`INSERT INTO kabiro.project(
        id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${project},${`apps-${project}`},'Owned ACME Preview',
          'https://owned-app-preview.invalid/owned/acme.git','main','.kabiro/actor-template.json',${owner})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${project},${owner},'developer',${owner}),
          (${project},${contributor},'product-contributor',${owner})`;
      if (state !== "unconfigured") {
        const now = new Date().toISOString();
        await database.client`UPDATE kabiro.project
          SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
            id: crypto.randomUUID(),
            state: state === "configuring" ? "pending" : "ready",
            payload: { task: "configuration", commandId: crypto.randomUUID() },
            result: null,
            error: null,
            createdBy: owner,
            createdAt: now,
            updatedAt: now,
            completedAt: state === "configuring" ? null : now,
          })}::jsonb)
          WHERE id=${project}`;
      }
      const hasAttempt = !["unconfigured", "configuring", "first-open", "not-started"].includes(
        state,
      );
      if (state !== "first-open")
        await database.client`UPDATE kabiro.project
          SET staging_preview=${JSON.stringify({ state: "pending", revision, runtimeAttemptId: null })}::jsonb
          WHERE id=${project}`;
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
          if (!attempt) throw Error("The controlled native Staging owner did not bind its Attempt");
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
      for (const [name, value] of Object.entries(previous))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      forge.stop(true);
      await database.client.end({ timeout: 2 });
      await kabiro.dispose();
    }
  },
  60_000,
);
