import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { hashPassword } from "better-auth/crypto";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import { hashConnectorToken } from "#domain/runtime";
import { workspaceSSHUsername } from "#domain/workspace";
import {
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { removeRuntimeRepository } from "../../apps/kabiro/src/coding/runtime/git-http";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../apps/kabiro/src/coding/workspace/ssh-gateway";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/integrations/mcp/external";
import { createUserSSHKeys } from "../../apps/kabiro/src/platform/access/ssh-keys";
import {
  scanRepositoryAdoption,
  validateAdoptionFiles,
} from "../../apps/kabiro/src/platform/setup/configuration";
import { ownedMCPAuthorization } from "../fixtures/auth-providers";
import { envForgejoClient } from "../fixtures/forge";
import {
  type SqlExecutor,
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { substrateFixture } from "../fixtures/substrate";

type McpFixture = Awaited<ReturnType<typeof mcpFirstStartFixture>>;
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

const uid = () => crypto.randomUUID();
const sha = (ch: string) => ch.repeat(40);
const fail = (label: string) => async () => {
  throw new Error(`Unexpected ${label}`);
};
const unexpectedRuntimeController = {
  start: fail("start"),
  startPersisted: fail("startPersisted"),
  resumeForSource: fail("resumeForSource"),
  get: async () => null,
};

function mcpValue(result: ToolResult) {
  if (!("content" in result)) throw new Error("Missing MCP content");
  const text = result.content.find((part) => part.type === "text");
  if (text?.type !== "text") throw new Error("Missing MCP text");
  return JSON.parse(text.text);
}

const callTool = (client: Client, name: string, args: Record<string, unknown> = {}) =>
  client.callTool({ name, arguments: args });

async function callOk(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await callTool(client, name, args);
  expect(res.isError, JSON.stringify(res)).not.toBe(true);
  return mcpValue(res);
}

async function callErr(client: Client, name: string, args: Record<string, unknown>, code?: string) {
  const res = await callTool(client, name, args);
  expect(res.isError, JSON.stringify(res)).toBe(true);
  const val = mcpValue(res);
  if (code) expect(val.error.code).toBe(code);
  return val;
}

const ws = (client: Client, action: string, args: Record<string, unknown> = {}) =>
  callOk(client, "workspace", { action, ...args });
const wsErr = (client: Client, action: string, args: Record<string, unknown>, code?: string) =>
  callErr(client, "workspace", { action, ...args }, code);

async function connectMcpClient(
  origin: string,
  headers: Record<string, string>,
  clients: Client[],
  name = "owned-mcp-first-start",
) {
  const client = new Client({ name, version: "1.0.0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`), { requestInit: { headers } }),
  );
  return client;
}

async function seedPersonalWorkspace(sql: SqlExecutor, projectID: string, ownerID: string) {
  const workspaceID = personalWorkspaceIdentity(projectID, ownerID).workspaceID;
  await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
    VALUES(${workspaceID},${projectID},'personal',${ownerID},'main',${sha("a")},${ownerID})`;
  return workspaceID;
}

async function seedRuntimeAttempt(
  sql: SqlExecutor,
  f: {
    attemptID: string;
    projectID: string;
    changeID: string;
    workspaceID: string;
    userID: string;
  },
  state: "ready" | "stopped",
) {
  await sql`INSERT INTO kabiro.runtime_attempt(
    id, project_id, change_id, workspace_id, generation, revision, state, created_by, meta
  ) VALUES (
    ${f.attemptID}, ${f.projectID}, ${f.changeID}, ${f.workspaceID}, 1, ${sha("a")}, ${state}, ${f.userID},
    jsonb_build_object('parentConnectorTokenHash', ${"c".repeat(64)}::text, 'createIntendedAt', now()::text)
  ) ON CONFLICT (id) DO UPDATE SET state=${state}, workspace_id=${f.workspaceID}`;
}

async function mcpFirstStartFixture(
  kind: "personal" | "ticket" = "personal",
  templateContent = nativeProjectTemplate.content,
) {
  const f = await substrateFixture(sha("a"), kind);
  const sql = f.database.client;
  const directory = await mkdtemp(join(tmpdir(), "kabiro-mcp-first-start-"));
  const clients: Client[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  const workspaceSources = createWorkspaceSourceController(f.database, f.hub);
  async function dispose() {
    for (const client of clients) await client.close();
    await server?.stop(true);
    await workspaceSources.close();
    await removeRuntimeRepository(f.attemptID);
    await f.dispose();
    await rm(directory, { recursive: true, force: true });
  }
  try {
    await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
    const repository = join(directory, "repository");
    const ca = join(directory, "ca.pem");
    await writeFile(ca, "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n");
    await Bun.$`git init -b main ${repository}`.quiet();
    await Bun.$`mkdir -p ${join(repository, ".kabiro")}`.quiet();
    await writeFile(
      join(repository, ".kabiro/system.json"),
      JSON.stringify({
        version: 1,
        primaryApp: "web",
        apps: [
          {
            id: "web",
            label: "Owned",
            command: ["node", "server.mjs"],
            port: 4300,
            healthPath: "/",
          },
        ],
      }),
    );
    await writeFile(join(repository, nativeProjectTemplate.path), templateContent);
    await Bun.$`git -C ${repository} add .`.quiet();
    await Bun.$`git -C ${repository} -c user.name=Owned -c user.email=owned@example.invalid commit -m initial`.quiet();
    await sql`UPDATE kabiro.project SET repository_url=${`file://${repository}`} WHERE id=${f.projectID}`;
    const configuration: SubstrateInstallationConfiguration = {
      deployment: "fresh-workspaces",
      database: f.config.database,
      connection: f.config.connection,
      provisioner: { ...f.config.connection, tokenFile: "/unused/owner-token" },
      editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
      connectorURL: f.config.connectorURL,
      kabiroCAFile: ca,
      workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
      profile: f.config.profile,
      runtime: f.config.runtime,
      workerSelector: {
        "kabiro.runtime/profile": f.config.profile,
        "kabiro.dev/deployment": "owned",
      },
      egressHosts: [],
    };
    const objects = new Map<string, Record<string, unknown>>();
    const probe = {
      calls: [] as string[],
      creates: new Map<string, number>(),
      lose: "",
      afterStart: undefined as (() => Promise<void>) | undefined,
      previewGrants: [] as Array<{ attemptID: string; appChannel: string }>,
    };
    const call: SubstrateCall = async (method, input) => {
      probe.calls.push(method);
      expect(
        await sql`SELECT workspace_id FROM kabiro.runtime_attempt WHERE workspace_id=${f.workspaceID} AND provision_intent IS NOT NULL`,
      ).toHaveLength(1);
      const request = input as Record<string, Record<string, unknown>>;
      const resourceKind = method.replace(/^(Get|Create)/, "");
      if (method.startsWith("Get")) {
        const object = objects.get(resourceKind);
        if (!object) throw new SubstrateRPCError("NotFound", "absent");
        return structuredClone(object);
      }
      if (method.startsWith("Create")) {
        probe.creates.set(resourceKind, (probe.creates.get(resourceKind) ?? 0) + 1);
        const key =
          resourceKind === "AtespaceAccessPolicy"
            ? "accessPolicy"
            : resourceKind === "ActorEgressPolicy"
              ? "egressPolicy"
              : `${resourceKind[0]?.toLowerCase()}${resourceKind.slice(1)}`;
        const spec = request[key];
        if (!spec) throw new Error(`Missing owned ${resourceKind}`);
        const object = {
          ...spec,
          metadata: {
            ...(spec["metadata"] as object),
            uid: uid(),
            version: "1",
            createTime: new Date().toISOString(),
          },
          ...(resourceKind === "Actor" ? { status: { state: "ACTOR_STATE_SUSPENDED" } } : {}),
        };
        objects.set(resourceKind, object);
        if (probe.lose === method) {
          probe.lose = "";
          throw new SubstrateRPCError("Unavailable", "owned lost native reply");
        }
        return structuredClone(object);
      }
      if (method === "ResumeActor") {
        const actor = nativeActor.parse(objects.get("Actor"));
        actor.metadata.version = "2";
        actor.status = {
          state: "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        objects.set("Actor", actor);
        return { actor };
      }
      throw new Error(`Unexpected owned native operation ${method}`);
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
        async mcpSession(request: Request) {
          const principal = principals.get(request.headers.get("x-owned-test-principal") ?? "");
          if (!principal) throw new Error("Unknown owned test principal");
          return principal;
        },
      },
      setup: {
        readiness: async () => ({ ready: true }),
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
      },
      workspaceSources,
      runtimeAccess: {
        async issue(input: { attemptID: string; appChannel: string }) {
          probe.previewGrants.push(input);
          return "owned-preview-grant";
        },
      },
      runtimeController: {
        ...runtimeController,
        async start(...args: Parameters<typeof runtimeController.start>) {
          const result = await runtimeController.start(...args);
          await probe.afterStart?.();
          return result;
        },
      },
      runtimeHub: f.hub,
    } as unknown as Parameters<typeof createExternalKabiroMCP>[0]);
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => handler(req) });
    const origin = `http://127.0.0.1:${server.port}`;
    async function connect(userID = f.userID, work = true) {
      const principal = uid();
      principals.set(principal, {
        userID,
        scopes: work ? ["kabiro:read", "kabiro:work"] : ["kabiro:read"],
      });
      return connectMcpClient(origin, { "x-owned-test-principal": principal }, clients);
    }
    return { ...f, sql, repository, probe, connect, client: await connect(), dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

const withMcp = <T>(
  fn: (f: McpFixture) => Promise<T>,
  kind: "personal" | "ticket" = "personal",
  templateContent?: string,
) => withOwnedResource(() => mcpFirstStartFixture(kind, templateContent), fn);

async function seedUser(
  sql: SqlExecutor,
  name: string,
  membership?: { projectID: string; role: "developer" | "product-contributor"; updatedBy: string },
) {
  const id = uid();
  await sql`INSERT INTO auth."user"(id, name, email) VALUES(${id}, ${name}, ${`${id}@kabiro.invalid`})`;
  if (membership)
    await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, updated_by)
      VALUES(${membership.projectID}, ${id}, ${membership.role}, ${membership.updatedBy})`;
  return id;
}

const seedMember = (
  f: McpFixture,
  name: string,
  role?: "developer" | "product-contributor",
  projectID = f.projectID,
) => seedUser(f.sql, name, role ? { projectID, role, updatedBy: f.userID } : undefined);

async function cloneProject(f: McpFixture) {
  const id = uid();
  await f.sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    SELECT ${id},${`other-mcp-${id}`},'Other MCP Project',repository_url,default_branch,actor_template_path,created_by
    FROM kabiro.project WHERE id=${f.projectID}`;
  return id;
}

const seedTicketWorkspace = (f: McpFixture) =>
  f.sql`INSERT INTO kabiro.development_workspace(
    id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
  ) SELECT ${f.workspaceID}, project_id, 'ticket', ticket_id, id, branch_name, base_sha, created_by
    FROM kabiro.change WHERE id=${f.changeID}`;

async function seedWikiPage(f: McpFixture, slug: string, title: string, body: string) {
  const pageID = uid();
  await f.sql`INSERT INTO kabiro.knowledge_page(
    id, project_id, slug, title, state, version, current_body, generated_body, source_commit_sha, citations, created_by
  ) VALUES (${pageID}, ${f.projectID}, ${slug}, ${title}, 'active', 1, ${body}, ${body}, ${sha("a")}, '[]'::jsonb, ${f.userID})`;
  return pageID;
}

test.each(["project", "workspace", "unopened project"])(
  "MCP %s Start rejects an invalid native-template without dispatching Substrate resources",
  (selector) => {
    const invalid = JSON.parse(nativeProjectTemplate.content);
    invalid.containers.find((c: { name: string }) => c.name === "work").image = "node:24";
    return withMcp(
      async (f) => {
        const requestID = uid();
        if (selector !== "unopened project") await ws(f.client, "open", { projectID: f.projectID });
        const target =
          selector === "workspace" ? { workspaceID: f.workspaceID } : { projectID: f.projectID };
        const result = await wsErr(f.client, "start", { ...target, requestID });
        expect(result.error).toEqual({
          code: "invalid",
          message: expect.stringContaining("immutable OCI image digest"),
        });
        expect(f.probe.calls).toEqual([]);
        expect(await f.sql`SELECT * FROM kabiro.runtime_attempt`).toHaveLength(0);
      },
      "personal",
      JSON.stringify(invalid),
    );
  },
  60_000,
);

test(
  "MCP explicit Project Start initializes a fresh personal native Workspace idempotently",
  () =>
    withMcp(async (f) => {
      const { client, probe, sql } = f;
      const requestID = uid();
      expect(await ws(client, "list", { projectID: f.projectID })).toEqual({ workspaces: [] });
      expect(await ws(client, "open", { projectID: f.projectID })).toMatchObject({
        workspaceID: f.workspaceID,
        state: "paused",
        failure: null,
      });
      expect(await sql`SELECT id FROM kabiro.development_workspace`).toHaveLength(1);
      expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      expect(probe.calls).toHaveLength(0);
      const started = await ws(client, "start", { projectID: f.projectID, requestID });
      expect(started).toMatchObject({
        id: f.attemptID,
        workspaceId: f.workspaceID,
        ownerUserId: f.userID,
        native: { state: "ACTOR_STATE_RUNNING" },
      });
      expect(probe.creates.get("Actor")).toBe(1);
      const openedAfterStart = await ws(client, "open", { workspaceID: f.workspaceID });
      expect(openedAfterStart.workspaceID).toBe(f.workspaceID);
      expect(Array.isArray(openedAfterStart.previews)).toBe(true);
      for (const target of [{ projectID: f.projectID }, { workspaceID: f.workspaceID }])
        expect(await ws(client, "start", { ...target, requestID })).toEqual(started);
      expect(probe.creates.get("Actor")).toBe(1);
      expect([...(await sql`SELECT id FROM kabiro.development_workspace`)]).toEqual([
        { id: f.workspaceID },
      ]);
      expect((await ws(client, "start", { workspaceID: f.workspaceID, requestID: uid() })).id).toBe(
        f.attemptID,
      );
      expect(probe.creates.get("Actor")).toBe(1);
      const now = new Date().toISOString();
      await sql`UPDATE kabiro.project
        SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
          id: uid(),
          state: "pending",
          payload: { task: "configuration", commandId: uid() },
          result: null,
          error: null,
          createdBy: f.userID,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        })}::jsonb) WHERE id=${f.projectID}`;
      const beforeBlocked = probe.calls.length;
      expect((await ws(client, "start", { projectID: f.projectID, requestID: uid() })).id).toBe(
        f.attemptID,
      );
      expect(probe.creates.get("Actor")).toBe(1);
      expect(probe.calls.slice(beforeBlocked)).not.toContain("ResumeActor");
    }),
  60_000,
);

test(
  "MCP explicit Project Start requires exactly one target and current Developer and work authority",
  () =>
    withMcp(async (f) => {
      const contributor = await seedMember(f, "Owned MCP user", "product-contributor");
      const stranger = await seedMember(f, "Owned MCP user", "developer", await cloneProject(f));
      for (const args of [
        { action: "start", requestID: uid() },
        { action: "start", projectID: f.projectID, workspaceID: f.workspaceID, requestID: uid() },
        { action: "start", projectID: f.projectID, requestID: "not-a-request-id" },
        { action: "pause", projectID: f.projectID, requestID: uid() },
      ])
        expect((await callTool(f.client, "workspace", args)).isError).toBe(true);
      expect((await f.client.listTools()).tools.map((t) => t.name)).not.toContain("stopWorkspace");
      for (const [userID, work, code] of [
        [contributor, true, "forbidden"],
        [stranger, true, "not-found"],
        [f.userID, false, "forbidden"],
      ] as const)
        await wsErr(
          await f.connect(userID, work),
          "start",
          { projectID: f.projectID, requestID: uid() },
          code,
        );
      expect(f.probe.calls).toHaveLength(0);
      for (const table of ["development_workspace", "runtime_attempt"])
        expect(await f.sql.unsafe(`SELECT * FROM kabiro.${table}`)).toHaveLength(0);
    }),
  60_000,
);

test(
  "MCP explicit Project Start enforces personal Workspace ownership and current role revocation",
  () =>
    withMcp(async (f) => {
      const requestID = uid();
      await ws(f.client, "start", { projectID: f.projectID, requestID });
      const other = await f.connect(await seedMember(f, "Other MCP Developer", "developer"));
      const before = f.probe.calls.length;
      for (const action of ["start", "pause"] as const)
        await wsErr(other, action, { workspaceID: f.workspaceID, requestID: uid() }, "not-found");
      expect(f.probe.calls).toHaveLength(before);
      expect([...(await f.sql`SELECT id FROM kabiro.development_workspace`)]).toEqual([
        { id: f.workspaceID },
      ]);
      expect([
        ...(await f.sql`SELECT workspace_id FROM kabiro.runtime_attempt WHERE workspace_id IS NOT NULL AND provision_intent IS NOT NULL`),
      ]).toEqual([{ workspace_id: f.workspaceID }]);
      await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      await wsErr(f.client, "start", { projectID: f.projectID, requestID }, "forbidden");
      expect(f.probe.calls).toHaveLength(before);
    }),
  60_000,
);

test(
  "MCP explicit Project Start recovers cleanly after a lost native reply without duplicating Substrate resources",
  () =>
    withMcp(async (f) => {
      f.probe.lose = "CreateAtespace";
      await wsErr(f.client, "start", { projectID: f.projectID, requestID: uid() }, "unavailable");
      const before = f.probe.calls.length;
      await ws(f.client, "open", { projectID: f.projectID });
      expect(f.probe.calls).toHaveLength(before);
      expect(
        await f.sql`SELECT id FROM kabiro.runtime_attempt WHERE state <> 'provisioning'`,
      ).toHaveLength(0);
      expect((await ws(f.client, "start", { projectID: f.projectID, requestID: uid() })).id).toBe(
        f.attemptID,
      );
      expect(f.probe.creates.get("Atespace")).toBe(1);
      expect(f.probe.creates.get("Actor")).toBe(1);
    }),
  60_000,
);

test(
  "MCP explicit Project Start converges concurrent duplicates onto a single Workspace and Actor",
  () =>
    withMcp(async (f) => {
      const requestID = uid();
      const [started, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let first: Promise<ToolResult> | undefined;
      try {
        const secondClient = await f.connect();
        let held = false;
        f.probe.afterStart = async () => {
          if (held) return;
          held = true;
          started.resolve();
          await release.promise;
        };
        first = callTool(f.client, "workspace", {
          action: "start",
          projectID: f.projectID,
          requestID,
        });
        await Promise.race([
          started.promise,
          first.then((result) => {
            throw new Error(
              `Start ended before the retained-result gate: ${JSON.stringify(result)}`,
            );
          }),
        ]);
        expect((await ws(secondClient, "start", { projectID: f.projectID, requestID })).id).toBe(
          f.attemptID,
        );
        release.resolve();
        const result = await first;
        expect(result.isError).not.toBe(true);
        expect(mcpValue(result).id).toBe(f.attemptID);
        expect(f.probe.creates.get("Actor")).toBe(1);
      } finally {
        release.resolve();
        await first?.catch(() => undefined);
      }
    }),
  60_000,
);

test(
  "MCP retained lists keep personal privacy and current Project grants separate from Ticket selection",
  () =>
    withMcp(async (f) => {
      const guest = await seedMember(f, "Owned list guest");
      await f.sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${guest}`;
      await seedPersonalWorkspace(f.sql, f.projectID, f.userID);
      const client = await f.connect(guest);
      const listArgs = { projectID: f.projectID, limit: 1 };
      const expected = {
        changeID: f.changeID,
        ticketID: f.ticketID,
        title: "Owned native Ticket fence",
        state: "active",
      };
      expect(await ws(client, "list", listArgs)).toEqual({
        workspaces: [{ ...expected, workspaceID: null, prepared: false }],
      });
      await seedTicketWorkspace(f);
      expect(await ws(client, "list", listArgs)).toEqual({
        workspaces: [{ ...expected, workspaceID: f.workspaceID, prepared: true }],
      });
      await f.sql`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${guest}`;
      await f.sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${f.projectID},${guest},'product-contributor',${f.userID})`;
      await wsErr(client, "list", listArgs, "forbidden");
      await f.sql`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${f.projectID} AND user_id=${guest}`;
      await f.sql`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
      expect(await ws(client, "list", listArgs)).toEqual({ workspaces: [] });
      await f.sql`UPDATE kabiro.change SET cancel_requested_at=NULL WHERE id=${f.changeID}`;
      await f.sql`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${f.ticketID}`;
      expect(await ws(client, "list", listArgs)).toEqual({ workspaces: [] });
      expect(f.probe.calls).toHaveLength(0);
    }, "ticket"),
  60_000,
);

test(
  "public Kabiro MCP uses explicit OAuth and current Workspace grants through the real SDK",
  () =>
    withOwnedResource(kabiroProcess, async (fixture) => {
      const database = fixture.connect();
      const sql = database.client;
      const clients: Client[] = [];
      const connect = (accessToken: string) =>
        connectMcpClient(
          fixture.base,
          { authorization: `Bearer ${accessToken}` },
          clients,
          "owned-external-mcp",
        );
      try {
        await fixture.start();
        const cookie = await fixture.signIn();
        const owner = emergencyAdministratorID;
        const { projectId: project } = await seedProjectGraph(sql, {
          existingUserId: owner,
          projectName: "Owned external MCP",
          repositoryUrl: "https://github.com/example/project",
          membership: false,
        });
        const guest = await seedUser(sql, "MCP collaborator", {
          projectID: project,
          role: "developer",
          updatedBy: owner,
        });
        const password = "owned-mcp-guest-password";
        await sql`INSERT INTO auth.account(id,user_id,account_id,provider_id,password)
          VALUES(${uid()},${guest},${guest},'credential',${await hashPassword(password)})`;
        const workspaceID = await seedPersonalWorkspace(sql, project, owner);
        const login = await fetch(`${fixture.base}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { origin: fixture.base, "content-type": "application/json" },
          body: JSON.stringify({ email: `${guest}@kabiro.invalid`, password }),
        });
        expect(login.status).toBe(200);
        const guestCookie = login.headers
          .getSetCookie()
          .map((item) => item.split(";")[0])
          .join("; ");
        const [ownerGrant, guestGrant, readGrant] = await Promise.all([
          ownedMCPAuthorization(fixture.base, cookie),
          ownedMCPAuthorization(fixture.base, guestCookie),
          ownedMCPAuthorization(fixture.base, guestCookie, false),
        ]);
        const [ownerClient, guestClient, readClient] = await Promise.all([
          connect(ownerGrant.accessToken),
          connect(guestGrant.accessToken),
          connect(readGrant.accessToken),
        ]);
        expect((await ownerClient.listTools()).tools.map((t) => t.name).sort()).toEqual([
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
        expect(ownerClient.getInstructions()).toContain(
          "projects({ action: 'overview', projectID })",
        );
        const overview = await callOk(ownerClient, "projects", {
          action: "overview",
          projectID: project,
        });
        expect(overview.project.id).toBe(project);
        expect(overview.role.developer).toBe(true);
        expect(
          (await callOk(readClient, "projects", { action: "overview", projectID: project })).project
            .id,
        ).toBe(project);
        for (const [client, tool, args, code] of [
          [
            readClient,
            "workspace",
            { action: "exec", workspaceID, command: "echo nope" },
            "forbidden",
          ],
          [
            readClient,
            "ticket",
            { action: "create", projectID: project, title: "Must be blocked" },
            "forbidden",
          ],
          [guestClient, "workspace", { action: "ssh", workspaceID }, "not-found"],
          [
            guestClient,
            "workspace",
            { action: "exec", workspaceID, command: "must-not-run" },
            "not-found",
          ],
        ] as const)
          await callErr(client, tool, args, code);
        expect(
          (
            await callOk(ownerClient, "ticket", {
              action: "create",
              projectID: project,
              title: "Created over consolidated MCP",
              description: "Greenfield Factory MCP ticket creation",
            })
          ).ticket.title,
        ).toBe("Created over consolidated MCP");

        const anonymous = await fetch(`${fixture.base}/api/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
        expect(anonymous.status).toBe(401);
        expect(anonymous.headers.get("www-authenticate")).toContain("oauth-protected-resource");
        const metadata = await fetch(
          `${fixture.base}/.well-known/oauth-protected-resource/api/mcp`,
        );
        expect(metadata.ok).toBe(true);
        expect((await metadata.json()).resource).toBe(`${fixture.base}/api/mcp`);
        for (const discoveryPath of [
          "/.well-known/oauth-authorization-server",
          "/.well-known/oauth-authorization-server/api/auth",
          "/api/auth/.well-known/oauth-authorization-server",
        ]) {
          const discovery = await fetch(`${fixture.base}${discoveryPath}`);
          expect(discovery.ok).toBe(true);
          expect((await discovery.json()).registration_endpoint).toBe(
            `${fixture.base}/api/auth/mcp/register`,
          );
        }
        expect(
          await sql`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`,
        ).toHaveLength(0);
      } finally {
        for (const client of clients) await client.close();
        await sql.end({ timeout: 2 });
      }
    }),
  60_000,
);

test(
  "Factory MCP tools expose Tickets, Wiki, Delivery, and SSH metadata under strict authority",
  () =>
    withMcp(async (f) => {
      const { sql } = f;
      const commitSHA = sha("b");
      const designContent = "# Architecture\nUse pure Go SSH inside runtime-connector.";
      const [reqRow] = await sql<{ id: string }[]>`
        SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${f.ticketID} AND kind='requirement' ORDER BY ordinal DESC LIMIT 1`;
      if (!reqRow) throw new Error("Missing seeded requirement revision");
      await sql`INSERT INTO kabiro.ticket_revision(
        id, ticket_id, kind, requirement_revision_id, ordinal, canonical_content, content_digest, meta, created_by, author_kind
      ) VALUES (
        ${uid()}, ${f.ticketID}, 'technical_design', ${reqRow.id}, 1, ${designContent},
        ${createHash("sha256").update(designContent).digest("hex")},
        ${JSON.stringify({ sourceCommit: sha("a"), citations: [], diagramRenders: [], rendererVersion: "v1" })}::jsonb,
        ${f.userID}, 'human'
      )`;
      const wikiBody = "Kabiro uses native Substrate Actors and exact-commit verification.";
      const pageID = await seedWikiPage(
        f,
        "architecture-overview",
        "Architecture Overview",
        wikiBody,
      );
      await seedTicketWorkspace(f);
      await seedRuntimeAttempt(sql, f, "stopped");
      const [verificationID, reviewID, feedbackID] = [uid(), uid(), uid()];
      await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID}, head_sha=${commitSHA},
        meta=meta || jsonb_build_object(
          'committedAt', now()::text, 'commitSource', 'workspace',
          'pullRequest', ${JSON.stringify({ id: uid(), state: "succeeded", number: 17, url: "https://forge.test/org/repo/pulls/17" })}::jsonb
        ) WHERE id=${f.changeID}`;
      await sql`INSERT INTO kabiro.verification(
        id, change_id, commit_sha, pull_request_number, action_run_id, action_run_url, state, summary, created_by, completed_at
      ) VALUES (
        ${verificationID}, ${f.changeID}, ${commitSHA}, 17, 101,
        'https://forge.test/org/repo/actions/runs/101', 'succeeded', 'All 14 checks passed', ${f.userID}, now()
      )`;
      await sql`INSERT INTO kabiro.candidate_review(
        id, verification_id, ordinal, change_id, commit_sha, base_sha, created_by, state, result, evidence, completed_at
      ) VALUES (
        ${reviewID}, ${verificationID}, 1, ${f.changeID}, ${commitSHA}, ${sha("a")}, ${f.userID}, 'passed',
        ${JSON.stringify({ summary: "Verified cleanly", ui: "not-applicable", criteria: [], findings: [] })}::jsonb, '[]'::jsonb, now()
      )`;
      await sql`INSERT INTO kabiro.review_feedback(id, change_id, author_id, kind, state, commit_sha, annotation)
        VALUES (${feedbackID}, ${f.changeID}, ${f.userID}, 'thread', 'open', ${commitSHA},
          ${JSON.stringify({ text: "Verify loopback restriction" })}::jsonb)`;

      const contributorClient = await f.connect(
        await seedMember(f, "Contributor", "product-contributor"),
        false,
      );
      const outsiderClient = await f.connect(await seedMember(f, "Outsider"), true);

      const overview = await callOk(contributorClient, "projects", {
        action: "overview",
        projectID: f.projectID,
      });
      expect(overview.tickets).toHaveLength(1);
      expect(overview.wikiPages).toHaveLength(1);
      const listedTickets = await callOk(contributorClient, "ticket", {
        action: "list",
        projectID: f.projectID,
      });
      expect(listedTickets.tickets).toHaveLength(1);
      expect(listedTickets.tickets[0]).toMatchObject({ ticketID: f.ticketID });

      const ticketDetail = await callOk(contributorClient, "ticket", {
        action: "get",
        ticketID: f.ticketID,
      });
      expect(ticketDetail.ticket.ticketID).toBe(f.ticketID);
      expect(ticketDetail.requirements[0]?.id).toBe(reqRow.id);
      // Contributors must never see Developer-only technicalDesign; Developers do.
      expect(ticketDetail.technicalDesign).toBeNull();
      expect(
        (await callOk(f.client, "ticket", { action: "get", ticketID: f.ticketID })).technicalDesign
          ?.canonicalContent,
      ).toBe(designContent);

      // Private non-ticket Orchestrator conversations belong only to their creator.
      const privateConvID = uid();
      await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, space, mode, created_by)
        VALUES(${privateConvID}, ${f.projectID}, 'project', 'plan', ${f.userID})`;
      const convIds = async (c: Client) =>
        (
          await callOk(c, "conversations", { action: "list", projectID: f.projectID })
        ).conversations.map((item: { conversationID: string }) => item.conversationID);
      expect(await convIds(contributorClient)).not.toContain(privateConvID);
      await callErr(
        contributorClient,
        "conversations",
        { action: "read", projectID: f.projectID, conversationID: privateConvID },
        "not-found",
      );
      expect(await convIds(f.client)).toContain(privateConvID);

      const wikiList = await callOk(contributorClient, "wiki", {
        action: "list",
        projectID: f.projectID,
      });
      expect(wikiList.pages).toHaveLength(1);
      expect(wikiList.pages[0].pageID).toBe(pageID);
      expect(
        (
          await callOk(contributorClient, "wiki", {
            action: "read",
            projectID: f.projectID,
            pageID,
          })
        ).page.body,
      ).toBe(wikiBody);
      const wikiSearch = await callOk(contributorClient, "wiki", {
        action: "search",
        projectID: f.projectID,
        query: "Substrate",
      });
      expect(wikiSearch.results).toHaveLength(1);
      expect(wikiSearch.results[0]).toMatchObject({ pageID });
      expect(wikiSearch.results[0].snippet).toContain("Substrate");

      const delivery = await callOk(contributorClient, "delivery", {
        action: "status",
        changeID: f.changeID,
      });
      expect(delivery).toMatchObject({
        latestCommit: { commitSha: commitSHA, state: "succeeded" },
        pullRequest: { number: 17, url: "https://forge.test/org/repo/pulls/17" },
        verification: { verificationID, state: "succeeded", summary: "All 14 checks passed" },
        review: { reviewID, state: "passed" },
      });
      expect(delivery.openReviewThreads).toHaveLength(1);
      expect(delivery.openReviewThreads[0].id).toBe(feedbackID);

      const scan = await callOk(f.client, "setup", {
        action: "scan",
        projectID: f.projectID,
        paths: [
          "package.json",
          "terraform/main.tf",
          "src/mastra/agents/support.ts",
          ".env.example",
        ],
      });
      expect(scan.adoption.ready).toBe(false);
      expect(scan.adoption.iac.terraform).toEqual(["terraform/main.tf"]);
      expect(scan.adoption.agents.frameworks).toEqual(["mastra"]);
      await callErr(
        outsiderClient,
        "ticket",
        { action: "list", projectID: f.projectID },
        "not-found",
      );

      const sshInfo = await ws(f.client, "ssh", { workspaceID: f.workspaceID });
      expect(sshInfo).toMatchObject({
        workspaceID: f.workspaceID,
        kind: "ticket",
        canConnect: true,
        sshUser: workspaceSSHUsername(f.workspaceID),
        workspaceFolder: "/var/lib/kabiro/source/project",
      });
      expect(sshInfo.sshCommand).toContain(`ws-${f.workspaceID}@`);
      expect(sshInfo.sshConfigSnippet).not.toContain("ProxyCommand");
      expect(sshInfo.ideUrls.cursor).toContain(`ws-${f.workspaceID}@`);

      const keyDir = await mkdtemp(join(tmpdir(), "kabiro-ssh-key-auth-"));
      try {
        const keyFile = join(keyDir, "id_ed25519");
        await Bun.$`ssh-keygen -q -t ed25519 -N "" -C "dev@kabiro.test" -f ${keyFile}`.quiet();
        const pubKey = await readFile(`${keyFile}.pub`, "utf8");
        const sshKeys = createUserSSHKeys(f.database);
        const savedKey = await sshKeys.add(f.userID, { title: "Work Laptop", publicKey: pubKey });
        expect(savedKey.title).toBe("Work Laptop");
        expect(savedKey.fingerprint).toMatch(/^SHA256:/);
        expect(await sshKeys.list(f.userID)).toHaveLength(1);
        await expect(sshKeys.add(f.userID, { publicKey: pubKey })).rejects.toThrow(
          /already added/i,
        );

        const issuedTokens: string[] = [];
        const sshGateway = createWorkspaceSSHGateway({
          database: f.database,
          sshKeys,
          runtimeHub: { ready: () => true, sourceConnected: () => true },
          runtimeController: unexpectedRuntimeController,
          runtimeAccess: {
            async issue() {
              const token = uid();
              issuedTokens.push(token);
              return token;
            },
            revoke() {},
          },
          kabiroOrigin: "https://kabiro.test",
        });
        const authReq = (fingerprint: string, secret?: string) =>
          sshGateway.authorize(
            new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
              method: "POST",
              ...(secret ? { headers: { "x-kabiro-ssh-gateway-secret": secret } } : {}),
              body: JSON.stringify({ username: workspaceSSHUsername(f.workspaceID), fingerprint }),
            }),
          );
        const streamReq = (streamToken: string) =>
          sshGateway.authorizeStream(
            new Request("http://127.0.0.1/internal/ssh-gateway/stream", {
              headers: {
                "x-kabiro-ssh-gateway-secret": sshGateway.secret,
                "x-kabiro-ssh-stream-token": streamToken,
              },
            }),
          );
        for (const [fp, secret, status] of [
          [savedKey.fingerprint, undefined, 403],
          ["SHA256:unknownfingerprint", sshGateway.secret, 401],
          [savedKey.fingerprint, sshGateway.secret, 409],
        ] as const)
          expect((await authReq(fp, secret)).status).toBe(status);
        await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
        const okAuth = await authReq(savedKey.fingerprint, sshGateway.secret);
        expect(okAuth.status).toBe(200);
        const { streamToken } = (await okAuth.json()) as { streamToken: string };
        expect(streamToken.length).toBeGreaterThan(20);
        const upgraded = streamReq(streamToken);
        expect(upgraded instanceof Response).toBe(false);
        expect(upgraded).toMatchObject({
          kind: "browser",
          attemptID: f.attemptID,
          channel: "ssh",
          path: "/ssh",
          accessToken: issuedTokens[0],
        });
        const replay = streamReq(streamToken);
        expect(replay instanceof Response && replay.status).toBe(401);
        await sshKeys.remove(f.userID, savedKey.id);
        expect(await sshKeys.list(f.userID)).toHaveLength(0);
      } finally {
        await rm(keyDir, { recursive: true, force: true });
      }
    }, "ticket"),
  60_000,
);

function freeTCPPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

test("Vanilla OpenSSH (zero CLI, SSH keys) reflects live file edits, loopback app forwarding, and instant revocation", async () => {
  const f = await substrateFixture(sha("a"), "ticket");
  const sql = f.database.client;
  const dir = await mkdtemp(join(tmpdir(), "kabiro-ssh-live-e2e-"));
  const [workspaceDir, binPath, childBinPath, childMainPath, overlayPath, assignPath] = [
    "workspace",
    "kabiro-runtime-connector",
    "kabiro-runtime-child",
    "child_main.go",
    "overlay.json",
    "assignment.json",
  ].map((p) => join(dir, p)) as [string, string, string, string, string, string];
  const [devKeyPath, rogueKeyPath] = [join(dir, "dev_ed25519"), join(dir, "rogue_ed25519")];
  const childToken = "e2e-live-child-token";
  let connector: ReturnType<typeof Bun.spawn> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let gatewayProc:
    | { listenAddr: string; hostKeyFingerprint: string; stop: () => Promise<void> }
    | undefined;
  try {
    await Bun.$`mkdir -p ${workspaceDir}`.quiet();
    await writeFile(join(workspaceDir, "app.ts"), "export const version = 1;\n");
    await writeFile(join(workspaceDir, "notes.md"), "initial note\n");
    await writeFile(
      childMainPath,
      `package main
import (
\t"context"
\t"encoding/json"
\t"fmt"
\t"os"
\t"os/signal"
\t"syscall"
\t"kabiro.dev/services/runtime-connector/connector"
\t"kabiro.dev/services/runtime-connector/internal/protocol"
)
func main() {
\tif len(os.Args) != 2 { fmt.Fprintln(os.Stderr, "usage: kabiro-runtime-child <assignment.json>"); os.Exit(1) }
\ttoken := os.Getenv("KABIRO_CONNECTOR_TOKEN"); _ = os.Unsetenv("KABIRO_CONNECTOR_TOKEN")
\traw, err := os.ReadFile(os.Args[1]); if err != nil { fmt.Fprintln(os.Stderr, err); os.Exit(1) }
\tvar assignment protocol.Assignment
\tif err := json.Unmarshal(raw, &assignment); err != nil { fmt.Fprintln(os.Stderr, err); os.Exit(1) }
\tctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM); defer cancel()
\tif err := connector.RunChild(ctx, assignment, token); err != nil { fmt.Fprintln(os.Stderr, err); os.Exit(1) }
}\n`,
    );
    await writeFile(
      overlayPath,
      JSON.stringify({
        Replace: {
          [resolve("services/runtime-connector/cmd/kabiro-runtime-connector/main.go")]:
            childMainPath,
        },
      }),
    );
    await Promise.all([
      Bun.$`go build -o ${binPath} ./cmd/kabiro-runtime-connector`
        .cwd("services/runtime-connector")
        .quiet(),
      Bun.$`go build -overlay ${overlayPath} -o ${childBinPath} ./cmd/kabiro-runtime-connector`
        .cwd("services/runtime-connector")
        .quiet(),
      Bun.$`ssh-keygen -q -t ed25519 -N "" -C "dev@kabiro.test" -f ${devKeyPath}`.quiet(),
      Bun.$`ssh-keygen -q -t ed25519 -N "" -C "rogue@kabiro.test" -f ${rogueKeyPath}`.quiet(),
    ]);
    const sshKeys = createUserSSHKeys(f.database);
    const savedKey = await sshKeys.add(f.userID, {
      title: "Developer Laptop",
      publicKey: await readFile(`${devKeyPath}.pub`, "utf8"),
    });
    await seedRuntimeAttempt(sql, f, "ready");
    await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
    const hub = new RuntimeHub(async () => {});
    hub.allow(f.attemptID, 1, hashConnectorToken("unused-parent"), hashConnectorToken(childToken));
    const activeGrants = new Map<string, string>();
    const runtimeAccess = {
      async issue(grant: { userID: string }) {
        const token = uid();
        activeGrants.set(token, grant.userID);
        return token;
      },
      revoke(token: string) {
        activeGrants.delete(token);
        hub.revokeAccess(token);
      },
      has: (token: string) => activeGrants.has(token),
    };
    const isRevoked = (socket: { data: RuntimeSocketData }) =>
      socket.data.kind === "browser" &&
      (!socket.data.accessToken || !runtimeAccess.has(socket.data.accessToken));
    let childConnected = false;
    let sshGateway!: ReturnType<typeof createWorkspaceSSHGateway>;
    server = Bun.serve<RuntimeSocketData>({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, srv) {
        const { pathname } = new URL(request.url);
        if (pathname === "/internal/runtime-connect") {
          const data = hub.authorize(request, hashConnectorToken);
          if (!data) return new Response("Unauthorized", { status: 401 });
          srv.upgrade(request, {
            data,
            headers: { "sec-websocket-protocol": RuntimeHub.protocol() },
          });
          return undefined;
        }
        if (pathname === "/internal/ssh-gateway/authorize" && request.method === "POST")
          return sshGateway.authorize(request);
        if (pathname === "/internal/ssh-gateway/stream") {
          const authorized = sshGateway.authorizeStream(request);
          if (authorized instanceof Response) return authorized;
          srv.upgrade(request, { data: authorized });
          return undefined;
        }
        return new Response("Not found", { status: 404 });
      },
      websocket: {
        open(socket) {
          if (isRevoked(socket)) return socket.close(1008, "SSH grant revoked");
          hub.open(socket);
        },
        message(socket, msg) {
          if (isRevoked(socket)) {
            socket.close(1008, "SSH grant revoked");
            hub.close(socket);
            return;
          }
          if (typeof msg === "string" && msg.includes('"hello"')) childConnected = true;
          hub.message(socket, msg);
        },
        close(socket) {
          hub.close(socket);
          if (
            socket.data.kind === "browser" &&
            socket.data.channel === "ssh" &&
            socket.data.accessToken
          )
            runtimeAccess.revoke(socket.data.accessToken);
        },
      },
    });
    sshGateway = createWorkspaceSSHGateway({
      database: f.database,
      sshKeys,
      runtimeHub: { ready: () => childConnected, sourceConnected: () => childConnected },
      runtimeController: unexpectedRuntimeController,
      runtimeAccess,
      kabiroOrigin: `http://127.0.0.1:${server.port}`,
      hostKeySecret: "test-stable-host-key-secret",
    });
    await writeFile(
      assignPath,
      JSON.stringify({
        version: 1,
        runtimeAttemptId: f.attemptID,
        generation: 1,
        workspaceFolder: workspaceDir,
        remoteWorkspaceFolder: workspaceDir,
        repositoryUrl: "https://forge.test/org/repo.git",
        repositoryIdentity: "org-repo",
        revision: sha("a"),
        actorTemplatePath: ".kabiro/actor-template.json",
        controlUrl: `ws://127.0.0.1:${server.port}/internal/runtime-connect`,
        channels: [{ name: "ide", kind: "ide" }],
        processes: [],
      }),
    );
    connector = Bun.spawn([childBinPath, assignPath], {
      env: { ...process.env, KABIRO_CONNECTOR_TOKEN: childToken },
      stdout: "pipe",
      stderr: "pipe",
    });
    const serverPort = server.port;
    if (!serverPort) throw new Error("Server port missing");
    gatewayProc = await sshGateway.startProcess({
      httpPort: serverPort,
      listenHost: "127.0.0.1",
      listenPort: 0,
      binaryPath: binPath,
    });
    const sshPort = Number(gatewayProc.listenAddr.split(":").pop());
    const sshUser = workspaceSSHUsername(f.workspaceID);
    const deadline = Date.now() + 10_000;
    while (!childConnected && Date.now() < deadline) await Bun.sleep(40);
    expect(childConnected).toBe(true);
    const sshOpts = [
      "IdentitiesOnly=yes",
      "BatchMode=yes",
      "StrictHostKeyChecking=no",
      "UserKnownHostsFile=/dev/null",
      "LogLevel=ERROR",
    ].flatMap((o) => ["-o", o]);
    const baseSSHArgs = (keyPath: string) => [
      "-i",
      keyPath,
      "-p",
      String(sshPort),
      ...sshOpts,
      `${sshUser}@127.0.0.1`,
    ];
    expect((await Bun.$`ssh ${baseSSHArgs(rogueKeyPath)} "echo nope"`.nothrow()).exitCode).not.toBe(
      0,
    );
    expect(
      (
        await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "printf 'export const version = 2;\n' > app.ts && printf 'clean ssh update\n' > notes.md"`.nothrow()
      ).exitCode,
    ).toBe(0);
    const localForwardPort = await freeTCPPort();
    await withMockHttpServer(
      async () => new Response(await readFile(join(workspaceDir, "app.ts"), "utf8")),
      async ({ server: previewApp }) => {
        const tunnelProc = Bun.spawn(
          [
            "ssh",
            "-N",
            "-L",
            `127.0.0.1:${localForwardPort}:127.0.0.1:${previewApp.port}`,
            ...baseSSHArgs(devKeyPath),
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        try {
          let forwardedBody = "";
          const forwardDeadline = Date.now() + 8_000;
          while (Date.now() < forwardDeadline) {
            try {
              const res = await fetch(`http://127.0.0.1:${localForwardPort}/`);
              if (res.ok) {
                forwardedBody = await res.text();
                break;
              }
            } catch {
              await Bun.sleep(50);
            }
          }
          expect(forwardedBody).toBe("export const version = 2;\n");
          expect(activeGrants.size).toBeGreaterThan(0);
          for (const token of [...activeGrants.keys()]) runtimeAccess.revoke(token);
          const exitCode = await Promise.race([
            tunnelProc.exited,
            Bun.sleep(5_000).then(() => "timeout" as const),
          ]);
          expect(exitCode).not.toBe("timeout");
          expect(exitCode).not.toBe(0);
        } finally {
          tunnelProc.kill();
          await tunnelProc.exited.catch(() => {});
        }
      },
    );
    await sshKeys.remove(f.userID, savedKey.id);
    expect(
      (await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "echo blocked"`.nothrow()).exitCode,
    ).not.toBe(0);
  } finally {
    await gatewayProc?.stop();
    connector?.kill();
    await connector?.exited.catch(() => {});
    await server?.stop(true);
    await f.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);

function syntheticOpenSSHKey(
  outerType: string,
  innerType = outerType,
  comment = "dev@kabiro.test",
) {
  const typeBytes = new TextEncoder().encode(innerType);
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const wire = new Uint8Array(4 + typeBytes.length + 4 + keyBytes.length);
  const view = new DataView(wire.buffer);
  view.setUint32(0, typeBytes.length, false);
  wire.set(typeBytes, 4);
  view.setUint32(4 + typeBytes.length, keyBytes.length, false);
  wire.set(keyBytes, 8 + typeBytes.length);
  return `${outerType} ${Buffer.from(wire).toString("base64")} ${comment}`;
}

test.each([
  [
    "multiline key input",
    `${syntheticOpenSSHKey("ssh-ed25519")}\n${syntheticOpenSSHKey("ssh-ed25519")}`,
    /single-line OpenSSH public key/i,
  ],
  ["missing base64 payload", "ssh-ed25519", /key type and base64 key payload/i],
  ["unsupported ssh-dss key type", syntheticOpenSSHKey("ssh-dss"), /Unsupported SSH key type/i],
  [
    "invalid base64 characters",
    "ssh-ed25519 not!valid@base64== dev@kabiro.test",
    /invalid base64/i,
  ],
  ["truncated wire payload", "ssh-ed25519 AAAA dev@kabiro.test", /truncated/i],
  [
    "wire payload type mismatch",
    syntheticOpenSSHKey("ssh-ed25519", "ssh-rsa"),
    /does not match its wire payload/i,
  ],
] as const)(
  "SSH key store rejects malformed OpenSSH public key (%s)",
  (_label, publicKey, expectedError) =>
    withOwnedResource(
      () => substrateFixture(sha("a"), "personal"),
      async (f) => {
        const sshKeys = createUserSSHKeys(f.database);
        await expect(sshKeys.add(f.userID, { title: "Invalid", publicKey })).rejects.toThrow(
          expectedError,
        );
        expect(await sshKeys.list(f.userID)).toHaveLength(0);
      },
    ),
  30_000,
);

test(
  "SSH key store enforces cross-account fingerprint deduplication and owner-scoped removal",
  () =>
    withOwnedResource(
      () => substrateFixture(sha("a"), "personal"),
      async (f) => {
        const otherUser = await seedUser(f.database.client, "Second Developer");
        const sshKeys = createUserSSHKeys(f.database);
        const keyLine = syntheticOpenSSHKey("ssh-ed25519", "ssh-ed25519", "laptop@kabiro.test");
        const saved = await sshKeys.add(f.userID, { title: "Primary Laptop", publicKey: keyLine });
        const reCommented = `${keyLine.split(" ").slice(0, 2).join(" ")} alias@other.test`;
        await expect(
          sshKeys.add(otherUser, { title: "Hijack attempt", publicKey: reCommented }),
        ).rejects.toThrow(/already registered on another account/i);
        await expect(sshKeys.remove(otherUser, saved.id)).rejects.toThrow(/not found/i);
        expect(await sshKeys.resolveUserByFingerprint(saved.fingerprint)).toEqual({
          userID: f.userID,
          keyID: saved.id,
        });
        await sshKeys.remove(f.userID, saved.id);
        expect(await sshKeys.resolveUserByFingerprint(saved.fingerprint)).toBeNull();
        const reAdded = await sshKeys.add(otherUser, {
          title: "Transferred Laptop",
          publicKey: reCommented,
        });
        expect(reAdded.fingerprint).toBe(saved.fingerprint);
        expect(await sshKeys.resolveUserByFingerprint(saved.fingerprint)).toEqual({
          userID: otherUser,
          keyID: reAdded.id,
        });
      },
    ),
  30_000,
);

test.each([
  ["projects", "overview", true, "project"],
  ["ticket", "list", true, "project"],
  ["ticket", "get", true, "ticket"],
  ["wiki", "list", true, "project"],
  ["wiki", "read", true, "page"],
  ["wiki", "search", true, "search"],
  ["delivery", "status", true, "change"],
  ["conversations", "list", true, "project"],
  ["setup", "scan", false, "scan"],
  ["workspace", "ssh", false, "workspace"],
] as const)(
  "Read-only Factory MCP %s:%s enforces outsider and contributor authority without waking compute",
  (tool, action, contributorAllowed, argKind) =>
    withMcp(async (f) => {
      const pageID = await seedWikiPage(
        f,
        "authority-doc",
        "Authority Doc",
        "Substrate actor isolation guarantees.",
      );
      await seedTicketWorkspace(f);
      const contributor = await seedMember(f, "Authority Contributor", "product-contributor");
      const outsider = await seedMember(f, "Authority Outsider");
      const argsByKind = {
        project: { projectID: f.projectID },
        ticket: { ticketID: f.ticketID },
        page: { projectID: f.projectID, pageID },
        search: { projectID: f.projectID, query: "Substrate" },
        change: { changeID: f.changeID },
        scan: { projectID: f.projectID, paths: ["package.json"] },
        workspace: { workspaceID: f.workspaceID },
      };
      const args = { action, ...argsByKind[argKind] };
      await callErr(await f.connect(outsider, true), tool, args, "not-found");
      const contributorClient = await f.connect(contributor, false);
      if (contributorAllowed) await callOk(contributorClient, tool, args);
      else await callErr(contributorClient, tool, args, "forbidden");
      expect(f.probe.calls).toHaveLength(0);
    }, "ticket"),
  60_000,
);
