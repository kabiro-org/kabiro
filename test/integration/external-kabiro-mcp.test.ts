import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import { workspaceSSHUsername } from "#domain/workspace";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import {
  removeRuntimeRepository,
  runtimeSourcePath,
} from "../../apps/kabiro/src/coding/runtime/git-http";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/integrations/mcp/external";
import {
  scanRepositoryAdoption,
  validateAdoptionFiles,
} from "../../apps/kabiro/src/platform/setup/configuration";
import { ownedMCPAuthorization } from "../fixtures/auth-providers";
import { envForgejoClient } from "../fixtures/forge";
import {
  initGitRepo,
  type SqlExecutor,
  seedUser as seedBaseUser,
  seedKnowledgePage,
  seedProjectGraph,
  seedMember as seedProjectMember,
  seedSetupReadinessTask,
  sha,
  uid,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { nativeProjectTemplate } from "../fixtures/native-project";
import {
  createMockSubstrateStore,
  substrateFixture,
  substrateInstallConfig,
} from "../fixtures/substrate";

type McpFixture = Awaited<ReturnType<typeof mcpFixture>>;

const mcpVal = (res: Awaited<ReturnType<Client["callTool"]>>) => {
  const part = "content" in res ? res.content.find((p) => p.type === "text") : undefined;
  if (part?.type !== "text") throw new Error("Missing MCP text");
  return JSON.parse(part.text);
};
const callOk = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const res = await c.callTool({ name, arguments: args });
  expect(res.isError, JSON.stringify(res)).not.toBe(true);
  return mcpVal(res);
};
const callErr = async (c: Client, name: string, args: Record<string, unknown>, code?: string) => {
  const res = await c.callTool({ name, arguments: args });
  expect(res.isError, JSON.stringify(res)).toBe(true);
  const val = mcpVal(res);
  if (code) expect(val.error.code).toBe(code);
  return val;
};
const ws = (c: Client, action: string, args: Record<string, unknown> = {}) =>
  callOk(c, "workspace", { action, ...args });
const wsErr = (c: Client, action: string, args: Record<string, unknown>, code?: string) =>
  callErr(c, "workspace", { action, ...args }, code);

async function connectMcp(origin: string, headers: Record<string, string>, clients: Client[]) {
  const client = new Client({ name: "owned-mcp", version: "1.0.0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`), { requestInit: { headers } }),
  );
  return client;
}

async function seedUser(
  sql: SqlExecutor,
  name: string,
  projectID?: string,
  role?: "developer" | "product-contributor",
  updatedBy?: string,
) {
  const id = uid();
  await seedBaseUser(sql, { id, name, email: `${id}@kabiro.invalid` });
  if (projectID && role && updatedBy)
    await seedProjectMember(sql, projectID, id, { role, updatedBy });
  return id;
}

async function mcpFixture(kind: "personal" | "ticket" = "personal") {
  const f = await substrateFixture(sha("a"), kind);
  const [sql, dir, clients] = [
    f.database.client,
    await mkdtemp(join(tmpdir(), "kabiro-mcp-")),
    [] as Client[],
  ];
  let server: ReturnType<typeof Bun.serve> | undefined;
  const workspaceSources = createWorkspaceSourceController(f.database, f.hub);
  const dispose = async () => {
    for (const c of clients) await c.close();
    await server?.stop(true);
    await workspaceSources.close();
    await removeRuntimeRepository(f.attemptID);
    await f.dispose();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
    const [repo, ca] = [join(dir, "repo"), join(dir, "ca.pem")];
    await writeFile(ca, "-----BEGIN CERTIFICATE-----\nowned\n-----END CERTIFICATE-----\n");
    await initGitRepo(repo, {
      ".kabiro/system.json":
        '{"version":1,"primaryApp":"web","apps":[{"id":"web","label":"Owned","command":["node","s.mjs"],"port":4300,"healthPath":"/"}]}',
      [nativeProjectTemplate.path]: nativeProjectTemplate.content,
    });
    await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
    const configuration: SubstrateInstallationConfiguration = {
      ...substrateInstallConfig(f, ca, "fresh-workspaces"),
      provisioner: { ...f.config.connection, tokenFile: "/unused/owner-token" },
    };
    const probe = { calls: [] as string[], creates: new Map<string, number>(), lose: "" };
    const store = createMockSubstrateStore(f.config.runtime, {
      shouldLose: (m) => {
        if (probe.lose !== m) return undefined;
        probe.lose = "";
        return "lost reply";
      },
    });
    probe.creates = store.creates;
    const call: SubstrateCall = async (m, input) => {
      probe.calls.push(m);
      return store.call(m, input);
    };
    const runtimeController = createRuntimeController(f.database, f.hub, "owned-native-secret", {
      configuration,
      call,
      provisionerCall: call,
      forge: envForgejoClient(),
    });
    const principals = new Map<string, { userID: string; scopes: string[] }>();
    const handler = createExternalKabiroMCP({
      database: f.database,
      kabiroOrigin: "http://127.0.0.1",
      kabiroAuth: {
        async mcpSession(req: Request) {
          const p = principals.get(req.headers.get("x-p") ?? "");
          if (!p) throw new Error("Unknown");
          return p;
        },
      },
      setup: {
        readiness: async () => ({ ready: true }),
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
      },
      workspaceSources,
      runtimeAccess: {
        async issue() {
          return "grant";
        },
      },
      runtimeController,
      runtimeHub: f.hub,
    } as unknown as Parameters<typeof createExternalKabiroMCP>[0]);
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => handler(req) });
    const origin = `http://127.0.0.1:${server.port}`;
    const connect = (userID = f.userID, work = true) => {
      const p = uid();
      principals.set(p, {
        userID,
        scopes: work ? ["kabiro:read", "kabiro:work"] : ["kabiro:read"],
      });
      return connectMcp(origin, { "x-p": p }, clients);
    };
    return { ...f, sql, probe, connect, client: await connect(), dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

const withMcp = <T>(fn: (f: McpFixture) => Promise<T>, kind: "personal" | "ticket" = "personal") =>
  withOwnedResource(() => mcpFixture(kind), fn);

test(
  "MCP workspace start enforces authority, recovery, idempotency, and ownership",
  () =>
    withMcp(async (f) => {
      const contrib = await seedUser(
        f.sql,
        "Contrib",
        f.projectID,
        "product-contributor",
        f.userID,
      );
      const otherDev = await seedUser(f.sql, "OtherDev", f.projectID, "developer", f.userID);
      for (const [u, work, code] of [
        [contrib, true, "forbidden"],
        [await seedUser(f.sql, "Stranger"), true, "not-found"],
        [f.userID, false, "forbidden"],
      ] as const)
        await wsErr(
          await f.connect(u, work),
          "start",
          { projectID: f.projectID, requestID: uid() },
          code,
        );

      f.probe.lose = "CreateAtespace";
      await wsErr(f.client, "start", { projectID: f.projectID, requestID: uid() }, "unavailable");
      // Wait for the failed attempt's parallel file:// checkout to finish before retrying.
      await eventually(
        () => readFile(join(runtimeSourcePath(f.attemptID), ".git/HEAD"), "utf8").catch(() => ""),
        (head) => /^[0-9a-f]{40}\s*$/.test(head),
        "Failed attempt file:// checkout did not settle",
        5_000,
      );
      await ws(f.client, "open", { projectID: f.projectID });
      const reqID = uid();
      const started = await ws(f.client, "start", { projectID: f.projectID, requestID: reqID });
      expect(started).toMatchObject({
        id: f.attemptID,
        workspaceId: f.workspaceID,
        native: { state: "ACTOR_STATE_RUNNING" },
      });
      expect(await ws(f.client, "start", { workspaceID: f.workspaceID, requestID: reqID })).toEqual(
        started,
      );
      expect([f.probe.creates.get("Atespace"), f.probe.creates.get("Actor")]).toEqual([1, 1]);
      await seedSetupReadinessTask(f.sql, f.projectID, f.userID, "configuration", "pending");
      expect((await ws(f.client, "start", { projectID: f.projectID, requestID: uid() })).id).toBe(
        f.attemptID,
      );
      await wsErr(
        await f.connect(otherDev),
        "pause",
        { workspaceID: f.workspaceID, requestID: uid() },
        "not-found",
      );
      await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      await wsErr(f.client, "start", { projectID: f.projectID, requestID: reqID }, "forbidden");
    }),
  60_000,
);

test(
  "public Kabiro MCP enforces OAuth discovery, tool catalogue, and read/work scopes",
  () =>
    withTestDb(
      async (database, fixture) => {
        const clients: Client[] = [];
        try {
          await fixture.start();
          const cookie = await fixture.signIn();
          const owner = emergencyAdministratorID;
          const { projectId: project } = await seedProjectGraph(database.client, {
            existingUserId: owner,
            projectName: "MCP",
            repositoryUrl: "https://github.com/example/project",
            membership: false,
          });
          const wsID = personalWorkspaceIdentity(project, owner).workspaceID;
          await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${wsID},${project},'personal',${owner},'main',${sha("a")},${owner})`;
          const [workG, readG] = await Promise.all([
            ownedMCPAuthorization(fixture.base, cookie),
            ownedMCPAuthorization(fixture.base, cookie, false),
          ]);
          const [workC, readC] = await Promise.all([
            connectMcp(fixture.base, { authorization: `Bearer ${workG.accessToken}` }, clients),
            connectMcp(fixture.base, { authorization: `Bearer ${readG.accessToken}` }, clients),
          ]);

          expect((await workC.listTools()).tools.map((t) => t.name).sort()).toEqual([
            "agents",
            "conversations",
            "delivery",
            "projects",
            "releases",
            "setup",
            "system",
            "ticket",
            "wiki",
            "workspace",
          ]);
          await callErr(
            readC,
            "workspace",
            { action: "exec", workspaceID: wsID, command: "echo nope" },
            "forbidden",
          );
          await callErr(
            readC,
            "ticket",
            { action: "create", projectID: project, title: "Blocked" },
            "forbidden",
          );
          expect(
            (
              await callOk(workC, "ticket", {
                action: "create",
                projectID: project,
                title: "Created",
              })
            ).ticket.title,
          ).toBe("Created");
          expect(
            (
              await fetch(`${fixture.base}/api/mcp`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
              })
            ).status,
          ).toBe(401);
          expect(
            (
              await (
                await fetch(`${fixture.base}/.well-known/oauth-protected-resource/api/mcp`)
              ).json()
            ).resource,
          ).toBe(`${fixture.base}/api/mcp`);
        } finally {
          for (const c of clients) await c.close();
        }
      },
      { endTimeout: 2 },
    ),
  60_000,
);

test(
  "Factory MCP tools enforce table-driven authority boundaries without waking compute",
  () =>
    withMcp(async (f) => {
      const { sql } = f;
      const [reqRow] = await sql<
        { id: string }[]
      >`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${f.ticketID} AND kind='requirement' ORDER BY ordinal DESC LIMIT 1`;
      if (!reqRow) throw new Error("Missing requirement");
      const design = "# Architecture";
      await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,requirement_revision_id,ordinal,canonical_content,content_digest,meta,created_by,author_kind) VALUES(${uid()},${f.ticketID},'technical_design',${reqRow.id},1,${design},${createHash("sha256").update(design).digest("hex")},'{"sourceCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","citations":[],"diagramRenders":[],"rendererVersion":"v1"}'::jsonb,${f.userID},'human')`;
      const pageID = await seedKnowledgePage(
        sql,
        f.projectID,
        f.userID,
        "arch",
        "Arch",
        "Substrate isolation.",
      );
      await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by) SELECT ${f.workspaceID},project_id,'ticket',ticket_id,id,branch_name,base_sha,created_by FROM kabiro.change WHERE id=${f.changeID}`;
      const privConv = uid();
      await sql`INSERT INTO kabiro.ticket_conversation(id,project_id,space,mode,created_by) VALUES(${privConv},${f.projectID},'project','plan',${f.userID})`;

      const contribC = await f.connect(
        await seedUser(sql, "Contrib", f.projectID, "product-contributor", f.userID),
        false,
      );
      const outsiderC = await f.connect(await seedUser(sql, "Outsider"), true);
      const matrix: Array<[string, Record<string, unknown>, boolean]> = [
        ["projects", { action: "overview", projectID: f.projectID }, true],
        ["ticket", { action: "get", ticketID: f.ticketID }, true],
        ["wiki", { action: "read", projectID: f.projectID, pageID }, true],
        ["wiki", { action: "search", projectID: f.projectID, query: "Substrate" }, true],
        ["delivery", { action: "status", changeID: f.changeID }, true],
        ["conversations", { action: "list", projectID: f.projectID }, true],
        [
          "setup",
          { action: "scan", projectID: f.projectID, paths: ["package.json", "terraform/main.tf"] },
          false,
        ],
        ["workspace", { action: "ssh", workspaceID: f.workspaceID }, false],
      ];
      for (const [tool, args, ok] of matrix) {
        await callErr(outsiderC, tool, args, "not-found");
        if (ok) await callOk(contribC, tool, args);
        else await callErr(contribC, tool, args, "forbidden");
      }
      expect(
        (await callOk(contribC, "ticket", { action: "get", ticketID: f.ticketID })).technicalDesign,
      ).toBeNull();
      expect(
        (await callOk(f.client, "ticket", { action: "get", ticketID: f.ticketID })).technicalDesign
          ?.canonicalContent,
      ).toBe(design);
      await callErr(
        contribC,
        "conversations",
        { action: "read", projectID: f.projectID, conversationID: privConv },
        "not-found",
      );
      expect(await ws(f.client, "ssh", { workspaceID: f.workspaceID })).toMatchObject({
        workspaceID: f.workspaceID,
        kind: "ticket",
        sshUser: workspaceSSHUsername(f.workspaceID),
      });
      expect(f.probe.calls).toHaveLength(0);
    }, "ticket"),
  60_000,
);
