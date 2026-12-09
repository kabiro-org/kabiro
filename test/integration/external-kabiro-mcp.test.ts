import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { createRuntimeWriterBoundary } from "../../apps/kabiro/src/coding/runtime/browser-writer";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { removeRuntimeRepository } from "../../apps/kabiro/src/coding/runtime/git-http";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createWorkspaceCollaboration } from "../../apps/kabiro/src/coding/workspace/collaboration";
import { createWorkspaceSharing } from "../../apps/kabiro/src/coding/workspace/sharing";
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
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { substrateFixture } from "../fixtures/substrate";

type McpFixture = Awaited<ReturnType<typeof mcpFirstStartFixture>>;
type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

const uid = () => crypto.randomUUID();
const sha = (ch: string) => ch.repeat(40);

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

const unexpectedRuntimeController = {
  start: async () => {
    throw new Error("Unexpected start");
  },
  startPersisted: async () => {
    throw new Error("Unexpected startPersisted");
  },
  resumeForSource: async () => {
    throw new Error("Unexpected resumeForSource");
  },
  get: async () => null,
};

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
      released: [] as Array<{ changeID: string; userID: string; requestID: string; epoch: number }>,
    };
    const call: SubstrateCall = async (method, input) => {
      probe.calls.push(method);
      const commands = await sql`
        SELECT scope_id AS workspace_id,created_by AS actor_id,
          payload->>'action' AS action,payload->>'dispatchAttemptedAt' AS dispatch_attempted_at
        FROM kabiro.operation
        WHERE kind='workspace.lifecycle' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
      expect(commands.length).toBeGreaterThan(0);
      for (const command of commands) {
        expect(command).toMatchObject({
          workspace_id: f.workspaceID,
          actor_id: f.userID,
          action: "start",
        });
        expect(command["dispatch_attempted_at"]).not.toBeNull();
      }
      expect(
        await sql`SELECT owner_id FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`,
      ).toHaveLength(1);
      const request = input as Record<string, Record<string, unknown>>;
      const kind = method.replace(/^(Get|Create)/, "");
      if (method.startsWith("Get")) {
        const object = objects.get(kind);
        if (!object) throw new SubstrateRPCError("NotFound", "absent");
        return structuredClone(object);
      }
      if (method.startsWith("Create")) {
        probe.creates.set(kind, (probe.creates.get(kind) ?? 0) + 1);
        const spec =
          request[
            kind === "AtespaceAccessPolicy"
              ? "accessPolicy"
              : kind === "ActorEgressPolicy"
                ? "egressPolicy"
                : `${kind[0]?.toLowerCase()}${kind.slice(1)}`
          ];
        if (!spec) throw new Error(`Missing owned ${kind}`);
        const object = {
          ...spec,
          metadata: {
            ...(spec["metadata"] as object),
            uid: uid(),
            version: "1",
            createTime: new Date().toISOString(),
          },
        };
        if (kind === "Actor") Object.assign(object, { status: { state: "ACTOR_STATE_SUSPENDED" } });
        objects.set(kind, object);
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
    const services = {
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
      workspaceSharing: createWorkspaceSharing(f.database, () => {}),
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
      writers: {
        async view() {
          return { state: "human", canWrite: true, yours: true, epoch: 3 };
        },
        async takeOver() {
          return { state: "human", canWrite: true, yours: true, epoch: 4 };
        },
        async release(changeID: string, userID: string, requestID: string, epoch: number) {
          probe.released.push({ changeID, userID, requestID, epoch });
          return { state: "agent", canWrite: false, yours: false, epoch: epoch + 1 };
        },
      },
    } as unknown as Parameters<typeof createExternalKabiroMCP>[0];
    let handler = createExternalKabiroMCP(services);
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => handler(req) });
    const origin = `http://127.0.0.1:${server.port}`;
    async function connect(userID = f.userID, work = true) {
      const principal = uid();
      principals.set(principal, {
        userID,
        scopes: work ? ["kabiro:read", "kabiro:work"] : ["kabiro:read"],
      });
      const client = new Client({ name: "owned-mcp-first-start", version: "1.0.0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`), {
          requestInit: { headers: { "x-owned-test-principal": principal } },
        }),
      );
      return client;
    }
    return {
      ...f,
      sql,
      repository,
      probe,
      connect,
      client: await connect(),
      recreateHandler() {
        handler = createExternalKabiroMCP(services);
      },
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

async function withMcp<T>(
  fn: (f: McpFixture) => Promise<T>,
  kind: "personal" | "ticket" = "personal",
  templateContent?: string,
) {
  const f = await mcpFirstStartFixture(kind, templateContent);
  try {
    return await fn(f);
  } finally {
    await f.dispose();
  }
}

async function seedUser(
  f: McpFixture,
  name: string,
  role?: "developer" | "product-contributor",
  projectID = f.projectID,
) {
  const id = uid();
  await f.sql`INSERT INTO auth."user"(id, name, email) VALUES(${id}, ${name}, ${`${id}@kabiro.invalid`})`;
  if (role) {
    await f.sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, updated_by)
      VALUES(${projectID}, ${id}, ${role}, ${f.userID})`;
  }
  return id;
}

async function cloneProject(f: McpFixture) {
  const id = uid();
  await f.sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    SELECT ${id},${`other-mcp-${id}`},'Other MCP Project',repository_url,default_branch,actor_template_path,created_by
    FROM kabiro.project WHERE id=${f.projectID}`;
  return id;
}

async function seedTicketWorkspace(f: McpFixture) {
  await f.sql`INSERT INTO kabiro.development_workspace(
    id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
  ) SELECT ${f.workspaceID}, project_id, 'ticket', ticket_id, id, branch_name, base_sha, created_by
    FROM kabiro.change WHERE id=${f.changeID}`;
}

async function seedWikiPage(f: McpFixture, slug: string, title: string, body: string) {
  const pageID = uid();
  await f.sql`INSERT INTO kabiro.knowledge_page(
    id, project_id, slug, title, state, version, current_body, generated_body,
    source_commit_sha, citations, created_by
  ) VALUES (
    ${pageID}, ${f.projectID}, ${slug}, ${title}, 'active', 1, ${body}, ${body},
    ${sha("a")}, '[]'::jsonb, ${f.userID}
  )`;
  return pageID;
}

test.each(["project", "workspace", "unopened project"])(
  "MCP %s Start retains an actionable native-template rejection without dispatch or replay",
  (selector) => {
    const invalid = JSON.parse(nativeProjectTemplate.content);
    invalid.containers.find((c: { name: string }) => c.name === "work").image = "node:24";
    return withMcp(
      async (f) => {
        const requestID = uid();
        if (selector !== "unopened project")
          await callOk(f.client, "workspace", { action: "open", projectID: f.projectID });
        const args =
          selector === "workspace"
            ? { action: "start", workspaceID: f.workspaceID, requestID }
            : { action: "start", projectID: f.projectID, requestID };
        const result = await callErr(f.client, "workspace", args);
        expect(result.error).toEqual({
          code: "invalid",
          message: expect.stringContaining("immutable OCI image digest"),
        });
        expect(f.probe.calls).toEqual([]);
        for (const table of ["runtime_attempt", "substrate_provision"])
          expect(await f.sql.unsafe(`SELECT * FROM kabiro.${table}`)).toHaveLength(0);
        const [command] = await f.sql`
          SELECT completed_at,result FROM kabiro.operation WHERE id=${requestID} AND kind='workspace.lifecycle'`;
        expect(command).toBeDefined();
        expect(command?.["completed_at"]).not.toBeNull();
        expect(command?.["result"]).toEqual(result);
        await rm(f.repository, { recursive: true, force: true });
        f.recreateHandler();
        const beforeReplay = [...f.probe.calls];
        expect(await callErr(f.client, "workspace", args)).toEqual(result);
        expect(f.probe.calls).toEqual(beforeReplay);
      },
      "personal",
      JSON.stringify(invalid),
    );
  },
  60_000,
);

test(
  "MCP explicit Project Start initializes a fresh personal native Workspace with retained request intent",
  () =>
    withMcp(async (f) => {
      const { client, probe, sql } = f;
      const requestID = uid();
      expect(await callOk(client, "workspace", { action: "list", projectID: f.projectID })).toEqual(
        {
          workspaces: [],
        },
      );
      expect(
        await callOk(client, "workspace", { action: "open", projectID: f.projectID }),
      ).toMatchObject({
        workspaceID: f.workspaceID,
        state: "paused",
        failure: null,
      });
      expect(await sql`SELECT id FROM kabiro.development_workspace`).toHaveLength(1);
      expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      expect(
        await sql`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`,
      ).toHaveLength(0);
      expect(probe.calls).toHaveLength(0);
      const started = await callOk(client, "workspace", {
        action: "start",
        projectID: f.projectID,
        requestID,
      });
      expect(started).toMatchObject({
        id: f.attemptID,
        workspaceId: f.workspaceID,
        ownerUserId: f.userID,
        native: { state: "ACTOR_STATE_RUNNING" },
      });
      expect(probe.creates.get("Actor")).toBe(1);
      const openedAfterStart = await callOk(client, "workspace", {
        action: "open",
        workspaceID: f.workspaceID,
      });
      expect(openedAfterStart.workspaceID).toBe(f.workspaceID);
      expect(Array.isArray(openedAfterStart.previews)).toBe(true);
      const beforeReplay = probe.calls.length;
      f.recreateHandler();
      for (const target of [{ projectID: f.projectID }, { workspaceID: f.workspaceID }]) {
        expect(
          await callOk(client, "workspace", { action: "start", ...target, requestID }),
        ).toEqual(started);
      }
      expect(probe.calls).toHaveLength(beforeReplay);
      expect([...(await sql`SELECT id FROM kabiro.development_workspace`)]).toEqual([
        { id: f.workspaceID },
      ]);
      expect([
        ...(await sql`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle' AND completed_at IS NOT NULL`),
      ]).toEqual([{ id: requestID }]);
      expect(
        (
          await callOk(client, "workspace", {
            action: "start",
            workspaceID: f.workspaceID,
            requestID: uid(),
          })
        ).id,
      ).toBe(f.attemptID);
      expect(probe.creates.get("Actor")).toBe(1);
      await sql`UPDATE kabiro.project
      SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
        id: uid(),
        state: "pending",
        payload: { task: "configuration", commandId: uid() },
        result: null,
        error: null,
        createdBy: f.userID,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedAt: null,
      })}::jsonb)
      WHERE id=${f.projectID}`;
      const beforeBlockedReplay = probe.calls.length;
      expect(
        await callOk(client, "workspace", { action: "start", projectID: f.projectID, requestID }),
      ).toEqual(started);
      expect(probe.calls).toHaveLength(beforeBlockedReplay);
      expect(
        (
          await callOk(client, "workspace", {
            action: "start",
            projectID: f.projectID,
            requestID: uid(),
          })
        ).id,
      ).toBe(f.attemptID);
      expect(probe.creates.get("Actor")).toBe(1);
      expect(probe.calls.slice(beforeBlockedReplay)).not.toContain("ResumeActor");
    }),
  60_000,
);

test(
  "MCP explicit Project Start requires exactly one target and current Developer and work authority",
  () =>
    withMcp(async (f) => {
      const contributor = await seedUser(f, "Owned MCP user", "product-contributor");
      const otherProject = await cloneProject(f);
      const stranger = await seedUser(f, "Owned MCP user", "developer", otherProject);
      for (const args of [
        { action: "start", requestID: uid() },
        { action: "start", projectID: f.projectID, workspaceID: f.workspaceID, requestID: uid() },
        { action: "start", projectID: f.projectID, requestID: "not-a-request-id" },
      ]) {
        expect((await callTool(f.client, "workspace", args)).isError).toBe(true);
      }
      expect((await f.client.listTools()).tools.map((t) => t.name)).not.toContain("stopWorkspace");
      expect(
        (
          await callTool(f.client, "workspace", {
            action: "pause",
            projectID: f.projectID,
            requestID: uid(),
          })
        ).isError,
      ).toBe(true);
      for (const [userID, code] of [
        [contributor, "forbidden"],
        [stranger, "not-found"],
      ] as const) {
        await callErr(
          await f.connect(userID),
          "workspace",
          { action: "start", projectID: f.projectID, requestID: uid() },
          code,
        );
      }
      const reader = await f.connect(f.userID, false);
      await callErr(
        reader,
        "workspace",
        { action: "start", projectID: f.projectID, requestID: uid() },
        "forbidden",
      );
      expect(f.probe.calls).toHaveLength(0);
      for (const table of ["development_workspace", "substrate_provision"])
        expect(await f.sql.unsafe(`SELECT * FROM kabiro.${table}`)).toHaveLength(0);
      expect(
        await f.sql`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`,
      ).toHaveLength(0);
    }),
  60_000,
);

test(
  "MCP explicit Project Start rejects request reuse across Projects, actors and actions without initializing another Workspace",
  () =>
    withMcp(async (f) => {
      const requestID = uid();
      await callOk(f.client, "workspace", { action: "start", projectID: f.projectID, requestID });
      const otherProject = await cloneProject(f);
      await f.sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${otherProject},${f.userID},'developer',${f.userID})`;
      const developer = await seedUser(f, "Other MCP Developer", "developer");
      const before = f.probe.calls.length;
      const retained = [
        ...(await f.sql`SELECT * FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
      ];
      const other = await f.connect(developer);
      for (const [client, args] of [
        [f.client, { action: "start", projectID: otherProject }],
        [other, { action: "start", projectID: f.projectID }],
        [f.client, { action: "pause", workspaceID: f.workspaceID }],
      ] as const) {
        await callErr(client, "workspace", { ...args, requestID }, "conflict");
      }
      expect(f.probe.calls).toHaveLength(before);
      expect([...(await f.sql`SELECT id FROM kabiro.development_workspace`)]).toEqual([
        { id: f.workspaceID },
      ]);
      expect([
        ...(await f.sql`SELECT owner_id AS workspace_id FROM kabiro.substrate_provision WHERE kind='workspace'`),
      ]).toEqual([{ workspace_id: f.workspaceID }]);
      expect([
        ...(await f.sql`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
      ]).toEqual([{ id: requestID }]);
      expect([
        ...(await f.sql`SELECT * FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
      ]).toEqual(retained);
      await f.sql`UPDATE kabiro.project_membership SET role='product-contributor'
      WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      await callErr(
        f.client,
        "workspace",
        { action: "start", projectID: f.projectID, requestID },
        "forbidden",
      );
      expect(f.probe.calls).toHaveLength(before);
    }),
  60_000,
);

test(
  "MCP explicit Project Start retains a lost native reply and never redispatches that request",
  () =>
    withMcp(async (f) => {
      const requestID = uid();
      f.probe.lose = "CreateAtespace";
      await callErr(
        f.client,
        "workspace",
        { action: "start", projectID: f.projectID, requestID },
        "unavailable",
      );
      const before = f.probe.calls.length;
      f.recreateHandler();
      expect(
        await callOk(f.client, "workspace", { action: "start", projectID: f.projectID, requestID }),
      ).toEqual({
        requestID,
        state: "uncertain",
      });
      await callOk(f.client, "workspace", { action: "open", projectID: f.projectID });
      expect(f.probe.calls).toHaveLength(before);
      expect(await f.sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      const [intent] = await f.sql`
      SELECT completed_at,result FROM kabiro.operation WHERE id=${requestID} AND kind='workspace.lifecycle'`;
      expect(intent).toEqual({ completed_at: null, result: null });
      expect(
        (
          await callOk(f.client, "workspace", {
            action: "start",
            projectID: f.projectID,
            requestID: uid(),
          })
        ).id,
      ).toBe(f.attemptID);
      expect(f.probe.creates.get("Atespace")).toBe(1);
      expect(f.probe.creates.get("Actor")).toBe(1);
    }),
  60_000,
);

test(
  "MCP explicit Project Start observes a concurrent duplicate while the first result is unconfirmed",
  () =>
    withMcp(async (f) => {
      const requestID = uid();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let first: Promise<ToolResult> | undefined;
      try {
        const secondClient = await f.connect();
        f.probe.afterStart = async () => {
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
        const before = f.probe.calls.length;
        expect(
          await callOk(secondClient, "workspace", {
            action: "start",
            projectID: f.projectID,
            requestID,
          }),
        ).toEqual({ requestID, state: "uncertain" });
        expect(f.probe.calls).toHaveLength(before);
        release.resolve();
        const result = await first;
        expect(result.isError).not.toBe(true);
        expect(
          await callOk(secondClient, "workspace", {
            action: "start",
            projectID: f.projectID,
            requestID,
          }),
        ).toEqual(mcpValue(result));
        expect(f.probe.calls).toHaveLength(before);
        expect(f.probe.creates.get("Actor")).toBe(1);
        expect([
          ...(await f.sql`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
        ]).toEqual([{ id: requestID }]);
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
      const guest = await seedUser(f, "Owned list guest");
      const personalID = personalWorkspaceIdentity(f.projectID, f.userID).workspaceID;
      await f.sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${guest}`;
      await f.sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${personalID},${f.projectID},'personal',${f.userID},'main',${sha("a")},${f.userID})`;
      const client = await f.connect(guest);
      const ticketArgs = { action: "list", projectID: f.projectID, limit: 1 };
      expect(await callOk(client, "workspace", ticketArgs)).toEqual({
        workspaces: [
          {
            changeID: f.changeID,
            ticketID: f.ticketID,
            title: "Owned native Ticket fence",
            state: "active",
            workspaceID: null,
            prepared: false,
          },
        ],
      });
      await seedTicketWorkspace(f);
      expect(await callOk(client, "workspace", ticketArgs)).toEqual({
        workspaces: [
          {
            changeID: f.changeID,
            ticketID: f.ticketID,
            title: "Owned native Ticket fence",
            state: "active",
            workspaceID: f.workspaceID,
            prepared: true,
          },
        ],
      });
      await f.sql`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${guest}`;
      await f.sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${f.projectID},${guest},'product-contributor',${f.userID})`;
      await callErr(client, "workspace", ticketArgs, "forbidden");
      await f.sql`UPDATE kabiro.project_membership SET role='developer'
      WHERE project_id=${f.projectID} AND user_id=${guest}`;
      await f.sql`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
      expect(await callOk(client, "workspace", ticketArgs)).toEqual({ workspaces: [] });
      await f.sql`UPDATE kabiro.change SET cancel_requested_at=NULL WHERE id=${f.changeID}`;
      await f.sql`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${f.ticketID}`;
      expect(await callOk(client, "workspace", ticketArgs)).toEqual({ workspaces: [] });
      expect(f.probe.calls).toHaveLength(0);
      expect([
        ...(await f.sql`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
      ]).toEqual([]);
    }, "ticket"),
  60_000,
);

test("public Kabiro MCP uses explicit OAuth and current Workspace grants through the real SDK", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const sql = database.client;
  const clients: Client[] = [];
  const connect = async (accessToken: string) => {
    const client = new Client({ name: "owned-external-mcp", version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${fixture.base}/api/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
      }),
    );
    return client;
  };
  try {
    await fixture.start();
    const cookie = await fixture.signIn();
    const owner = emergencyAdministratorID;
    const [guest, project] = [uid(), uid()];
    const password = "owned-mcp-guest-password";
    await sql`INSERT INTO auth."user"(id,name,email) VALUES(${guest},'MCP collaborator',${`${guest}@kabiro.invalid`})`;
    await sql`INSERT INTO auth.account(id,user_id,account_id,provider_id,password)
      VALUES(${uid()},${guest},${guest},'credential',${await hashPassword(password)})`;
    await sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${project},${`external-mcp-${project}`},'Owned external MCP','https://github.com/example/project','main','.kabiro/actor-template.json',${owner})`;
    await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${project},${guest},'developer',${owner})`;
    const workspaceID = personalWorkspaceIdentity(project, owner).workspaceID;
    await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspaceID},${project},'personal',${owner},'main',${sha("a")},${owner})`;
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
    const ownerToolNames = (await ownerClient.listTools()).tools.map((t) => t.name).sort();
    expect(ownerToolNames).toEqual([
      "agents",
      "conversations",
      "delivery",
      "deploy",
      "projects",
      "releases",
      "setup",
      "system",
      "ticket",
      "wiki",
      "workspace",
    ]);
    expect(ownerClient.getInstructions()).toContain("projects({ action: 'overview', projectID })");
    const overview = await callOk(ownerClient, "projects", {
      action: "overview",
      projectID: project,
    });
    expect(overview.project.id).toBe(project);
    expect(overview.role.developer).toBe(true);

    // Read-only OAuth scope allows reads/overview/setup-validate, blocks mutating actions.
    expect(
      (await callOk(readClient, "projects", { action: "overview", projectID: project })).project.id,
    ).toBe(project);
    await callErr(
      readClient,
      "workspace",
      { action: "exec", workspaceID, command: "echo nope" },
      "forbidden",
    );
    await callErr(
      readClient,
      "ticket",
      { action: "create", projectID: project, title: "Must be blocked" },
      "forbidden",
    );
    // Guest cannot access owner's private personal Workspace over SSH or exec.
    await callErr(guestClient, "workspace", { action: "ssh", workspaceID }, "not-found");
    await callErr(
      guestClient,
      "workspace",
      { action: "exec", workspaceID, command: "must-not-run" },
      "not-found",
    );
    // Developer with kabiro:work can create a Ticket cleanly via MCP.
    const createdTicket = await callOk(ownerClient, "ticket", {
      action: "create",
      projectID: project,
      title: "Created over consolidated MCP",
      description: "Greenfield Factory MCP ticket creation",
    });
    expect(createdTicket.ticket.title).toBe("Created over consolidated MCP");

    const anonymous = await fetch(`${fixture.base}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain("oauth-protected-resource");
    const metadata = await fetch(`${fixture.base}/.well-known/oauth-protected-resource/api/mcp`);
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
    await fixture.dispose();
  }
}, 60_000);

test(
  "Factory MCP tools expose Tickets, Wiki, Delivery, SSH metadata, and writer release under strict authority",
  () =>
    withMcp(async (f) => {
      const { sql } = f;
      const commitSHA = sha("b");
      const designContent = "# Architecture\nUse pure Go SSH inside runtime-connector.";
      const [reqRow] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${f.ticketID} ORDER BY ordinal DESC LIMIT 1`;
      if (!reqRow) throw new Error("Missing seeded requirement revision");
      await sql`INSERT INTO kabiro.ticket_revision(
      id, ticket_id, kind, requirement_revision_id, ordinal, canonical_content,
      content_digest, meta, created_by, author_kind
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
      await sql`INSERT INTO kabiro.runtime_attempt(
      id, project_id, change_id, workspace_id, generation, revision, state,
      created_by, meta
    ) VALUES (
      ${f.attemptID}, ${f.projectID}, ${f.changeID}, ${f.workspaceID}, 1, ${sha("a")},
      'stopped', ${f.userID},
      jsonb_build_object('parentConnectorTokenHash', ${"c".repeat(64)}::text, 'createIntendedAt', now()::text)
    )`;
      await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
      const [commitOpID, verificationID, reviewID, feedbackID] = [uid(), uid(), uid(), uid()];
      await sql`INSERT INTO kabiro.change_commit_operation(
      id, change_id, runtime_attempt_id, sequence, commit_sha, idempotency_key, state, created_by, completed_at, source, meta
    ) VALUES (
      ${commitOpID}, ${f.changeID}, ${f.attemptID}, 1,
      ${commitSHA}, ${`commit:${commitOpID}`}, 'succeeded', ${f.userID}, now(), 'workspace',
      jsonb_build_object(
        'branchName', (SELECT branch_name FROM kabiro.change WHERE id=${f.changeID}),
        'expectedParentSha', ${sha("a")}::text,
        'observedRemoteSha', ${commitSHA}::text,
        'commitMessage', 'Implement native SSH tunnel'
      )
    )`;
      await sql`INSERT INTO kabiro.verification(
      id, change_id, commit_sha, pull_request_number, action_run_id, action_run_url,
      state, summary, created_by, completed_at
    ) VALUES (
      ${verificationID}, ${f.changeID}, ${commitSHA}, 17, 101,
      'https://forge.test/org/repo/actions/runs/101', 'succeeded',
      'All 14 checks passed', ${f.userID}, now()
    )`;
      await sql`INSERT INTO kabiro.candidate_review(
      id, verification_id, ordinal, change_id, commit_sha, base_sha, created_by,
      state, ui_required, result, evidence, completed_at
    ) VALUES (
      ${reviewID}, ${verificationID}, 1, ${f.changeID}, ${commitSHA}, ${sha("a")}, ${f.userID},
      'passed', false,
      ${JSON.stringify({ summary: "Verified cleanly", ui: "not-applicable", criteria: [], findings: [] })}::jsonb,
      '[]'::jsonb, now()
    )`;
      await sql`INSERT INTO kabiro.operation(
      id, kind, scope_type, scope_id, idempotency_key, state, payload, result, created_by
    ) VALUES (
      ${uid()}, 'delivery.pull_request', 'change', ${f.changeID}, ${`pr:${f.changeID}`}, 'committed',
      '{}'::jsonb, ${JSON.stringify({ number: 17, url: "https://forge.test/org/repo/pulls/17" })}::jsonb, ${f.userID}
    )`;
      await sql`INSERT INTO kabiro.review_feedback(
      id, change_id, author_id, kind, state, commit_sha, annotation
    ) VALUES (
      ${feedbackID}, ${f.changeID}, ${f.userID}, 'thread', 'open', ${commitSHA},
      ${JSON.stringify({ text: "Verify loopback restriction" })}::jsonb
    )`;

      const contributor = await seedUser(f, "Contributor", "product-contributor");
      const outsider = await seedUser(f, "Outsider");
      const contributorClient = await f.connect(contributor, false);
      const outsiderClient = await f.connect(outsider, true);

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
      const devTicketDetail = await callOk(f.client, "ticket", {
        action: "get",
        ticketID: f.ticketID,
      });
      expect(devTicketDetail.technicalDesign?.canonicalContent).toBe(designContent);

      // Private non-ticket Orchestrator conversations belong only to their creator.
      const privateConvID = uid();
      await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, space, mode, created_by)
        VALUES(${privateConvID}, ${f.projectID}, 'project', 'plan', ${f.userID})`;
      const contribConvs = await callOk(contributorClient, "conversations", {
        action: "list",
        projectID: f.projectID,
      });
      expect(
        contribConvs.conversations.map((c: { conversationID: string }) => c.conversationID),
      ).not.toContain(privateConvID);
      await callErr(
        contributorClient,
        "conversations",
        { action: "read", projectID: f.projectID, conversationID: privateConvID },
        "not-found",
      );
      const ownerConvs = await callOk(f.client, "conversations", {
        action: "list",
        projectID: f.projectID,
      });
      expect(
        ownerConvs.conversations.map((c: { conversationID: string }) => c.conversationID),
      ).toContain(privateConvID);

      const wikiList = await callOk(contributorClient, "wiki", {
        action: "list",
        projectID: f.projectID,
      });
      expect(wikiList.pages).toHaveLength(1);
      expect(wikiList.pages[0].pageID).toBe(pageID);

      const wikiPage = await callOk(contributorClient, "wiki", {
        action: "read",
        projectID: f.projectID,
        pageID,
      });
      expect(wikiPage.page.body).toBe(wikiBody);

      const wikiSearch = await callOk(contributorClient, "wiki", {
        action: "search",
        projectID: f.projectID,
        query: "Substrate",
      });
      expect(wikiSearch.results).toHaveLength(1);
      expect(wikiSearch.results[0].pageID).toBe(pageID);
      expect(wikiSearch.results[0].snippet).toContain("Substrate");

      const delivery = await callOk(contributorClient, "delivery", {
        action: "status",
        changeID: f.changeID,
      });
      expect(delivery.latestCommit).toMatchObject({ commitSha: commitSHA, state: "succeeded" });
      expect(delivery.pullRequest).toMatchObject({
        number: 17,
        url: "https://forge.test/org/repo/pulls/17",
      });
      expect(delivery.verification).toMatchObject({
        verificationID,
        state: "succeeded",
        summary: "All 14 checks passed",
      });
      expect(delivery.review).toMatchObject({ reviewID, state: "passed" });
      expect(delivery.openReviewThreads).toHaveLength(1);
      expect(delivery.openReviewThreads[0].id).toBe(feedbackID);

      // Repo-to-Factory adoption scanner over MCP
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

      const sshInfo = await callOk(f.client, "workspace", {
        action: "ssh",
        workspaceID: f.workspaceID,
      });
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

      const releaseID = uid();
      expect(
        await callOk(f.client, "workspace", {
          action: "release",
          workspaceID: f.workspaceID,
          requestID: releaseID,
          epoch: 3,
        }),
      ).toMatchObject({ state: "agent", epoch: 4 });
      expect(f.probe.released).toEqual([
        { changeID: f.changeID, userID: f.userID, requestID: releaseID, epoch: 3 },
      ]);
      expect(f.probe.calls).toHaveLength(0);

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

        expect((await authReq(savedKey.fingerprint)).status).toBe(403);
        expect((await authReq("SHA256:unknownfingerprint", sshGateway.secret)).status).toBe(401);
        await sql`UPDATE kabiro.change SET writer_state='human', writer_user_id=${f.userID}, writer_requested_by=NULL, meta=meta || jsonb_build_object('writerTurnId', NULL::text, 'writerRequestId', NULL::text), writer_updated_at=now() WHERE id=${f.changeID}`;
        expect((await authReq(savedKey.fingerprint, sshGateway.secret)).status).toBe(409);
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
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

test("Vanilla OpenSSH (zero CLI, SSH keys) reflects live file edits, loopback app forwarding, Yjs conflict safety, and instant revocation", async () => {
  const f = await substrateFixture(sha("a"), "ticket");
  const sql = f.database.client;
  const dir = await mkdtemp(join(tmpdir(), "kabiro-ssh-live-e2e-"));
  const workspaceDir = join(dir, "workspace");
  const binPath = join(dir, "kabiro-runtime-connector");
  const assignPath = join(dir, "assignment.json");
  const [devKeyPath, rogueKeyPath] = [join(dir, "dev_ed25519"), join(dir, "rogue_ed25519")];
  const childToken = "e2e-live-child-token";
  let connector: ReturnType<typeof Bun.spawn> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let previewApp: ReturnType<typeof Bun.serve> | undefined;
  let gatewayProc:
    | { listenAddr: string; hostKeyFingerprint: string; stop: () => Promise<void> }
    | undefined;
  try {
    await Bun.$`mkdir -p ${workspaceDir}`.quiet();
    await writeFile(join(workspaceDir, "app.ts"), "export const version = 1;\n");
    await writeFile(join(workspaceDir, "notes.md"), "initial note\n");
    await Promise.all([
      Bun.$`go build -o ${binPath} ./cmd/kabiro-runtime-connector`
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
    await sql`INSERT INTO kabiro.runtime_attempt(
      id, project_id, change_id, workspace_id, generation, revision, state,
      created_by, meta
    ) VALUES (
      ${f.attemptID}, ${f.projectID}, ${f.changeID}, ${f.workspaceID}, 1, ${sha("a")},
      'ready', ${f.userID},
      jsonb_build_object('parentConnectorTokenHash', ${"c".repeat(64)}::text, 'createIntendedAt', now()::text)
    ) ON CONFLICT (id) DO UPDATE SET state='ready', workspace_id=${f.workspaceID}`;
    await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID}, writer_state='human', writer_user_id=${f.userID}, writer_requested_by=NULL, meta=meta || jsonb_build_object('writerTurnId', NULL::text, 'writerRequestId', NULL::text), writer_updated_at=now() WHERE id=${f.changeID}`;
    previewApp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => new Response(await readFile(join(workspaceDir, "app.ts"), "utf8")),
    });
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
    const writerBoundary = createRuntimeWriterBoundary(hub, async (data, send) => {
      if (data.kind !== "browser" || !data.accessToken || !runtimeAccess.has(data.accessToken))
        throw new Error("SSH grant revoked");
      send();
    });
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
        open: (ws) => writerBoundary.open(ws),
        message(ws, msg) {
          if (typeof msg === "string" && msg.includes('"hello"')) childConnected = true;
          writerBoundary.message(ws, msg);
        },
        close(ws) {
          writerBoundary.close(ws);
          if (ws.data.kind === "browser" && ws.data.channel === "ssh" && ws.data.accessToken)
            runtimeAccess.revoke(ws.data.accessToken);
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
    connector = Bun.spawn([binPath, "child", "--assignment", assignPath], {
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
    const baseSSHArgs = (keyPath: string) => [
      "-i",
      keyPath,
      "-p",
      String(sshPort),
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "LogLevel=ERROR",
      `${sshUser}@127.0.0.1`,
    ];
    expect((await Bun.$`ssh ${baseSSHArgs(rogueKeyPath)} "echo nope"`.nothrow()).exitCode).not.toBe(
      0,
    );
    const collaboration = createWorkspaceCollaboration(f.database, {
      async forward(_workspaceID, _userID, operation, request) {
        const body = (await request.json()) as { path: string; content?: string };
        const filePath = join(workspaceDir, body.path);
        if (operation === "read") {
          try {
            const [bytes, info] = await Promise.all([readFile(filePath), stat(filePath)]);
            return Response.json({
              kind: "file",
              size: bytes.length,
              mtime: Math.trunc(info.mtimeMs),
              ctime: Math.trunc(info.ctimeMs),
              content: bytes.toString("base64"),
              version: createHash("sha256").update(bytes).digest("hex"),
            });
          } catch {
            return new Response(null, { status: 404 });
          }
        }
        if (operation === "write") {
          const bytes = Buffer.from(body.content ?? "", "base64");
          await writeFile(filePath, bytes);
          const info = await stat(filePath);
          return Response.json({
            kind: "file",
            size: bytes.length,
            mtime: Math.trunc(info.mtimeMs),
            ctime: Math.trunc(info.ctimeMs),
            version: createHash("sha256").update(bytes).digest("hex"),
          });
        }
        return new Response(null, { status: 400 });
      },
    });
    await collaboration.enable(f.userID, f.workspaceID, uid());
    const cleanBefore = await collaboration.read(f.userID, f.workspaceID, "notes.md");
    expect(cleanBefore.content).toBe("initial note\n");
    expect(cleanBefore.conflict).toBe(false);
    expect(
      (
        await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "printf 'export const version = 2;\n' > app.ts && printf 'clean ssh update\n' > notes.md"`.nothrow()
      ).exitCode,
    ).toBe(0);
    const afterCleanEdit = await collaboration.read(f.userID, f.workspaceID, "notes.md");
    expect(afterCleanEdit.content).toBe("clean ssh update\n");
    expect(afterCleanEdit.conflict).toBe(false);
    await collaboration.edit(
      { userID: f.userID, sessionID: uid(), kind: "person" },
      f.workspaceID,
      {
        path: "notes.md",
        revision: afterCleanEdit.revision,
        edits: [
          {
            offset: 0,
            deleteCount: afterCleanEdit.content.length,
            text: "unsaved browser draft\n",
          },
        ],
      },
    );
    expect(
      (
        await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "printf 'ssh concurrent edit\n' > notes.md"`.nothrow()
      ).exitCode,
    ).toBe(0);
    const conflicted = await collaboration.read(f.userID, f.workspaceID, "notes.md");
    expect(conflicted).toMatchObject({
      conflict: true,
      content: "unsaved browser draft\n",
      savedContent: "ssh concurrent edit\n",
    });
    await expect(
      collaboration.save(f.userID, f.workspaceID, {
        path: "notes.md",
        revision: conflicted.revision,
      }),
    ).rejects.toThrow(/conflict|outside shared editing/i);
    await collaboration.resolve(f.userID, f.workspaceID, {
      requestID: uid(),
      path: "notes.md",
      revision: conflicted.revision,
      diskVersion: conflicted.diskVersion,
      choice: "use-saved",
    });
    expect(await collaboration.read(f.userID, f.workspaceID, "notes.md")).toMatchObject({
      conflict: false,
      content: "ssh concurrent edit\n",
    });
    const localForwardPort = await freeTCPPort();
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
    await sshKeys.remove(f.userID, savedKey.id);
    expect(
      (await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "echo blocked"`.nothrow()).exitCode,
    ).not.toBe(0);
    await collaboration.close();
  } finally {
    await gatewayProc?.stop();
    connector?.kill();
    await connector?.exited.catch(() => {});
    await previewApp?.stop(true);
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
  async (_label, publicKey, expectedError) => {
    const f = await substrateFixture(sha("a"), "personal");
    try {
      const sshKeys = createUserSSHKeys(f.database);
      await expect(sshKeys.add(f.userID, { title: "Invalid", publicKey })).rejects.toThrow(
        expectedError,
      );
      expect(await sshKeys.list(f.userID)).toHaveLength(0);
    } finally {
      await f.dispose();
    }
  },
  30_000,
);

test("SSH key store enforces cross-account fingerprint deduplication and owner-scoped removal", async () => {
  const f = await substrateFixture(sha("a"), "personal");
  try {
    const otherUser = uid();
    await f.database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${otherUser},'Second Developer',${`${otherUser}@kabiro.invalid`})`;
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
  } finally {
    await f.dispose();
  }
}, 30_000);

type AuthorityCtx = {
  projectID: string;
  ticketID: string;
  pageID: string;
  changeID: string;
  workspaceID: string;
};

test.each([
  [
    "projects:overview",
    "projects",
    true,
    (c: AuthorityCtx) => ({ action: "overview", projectID: c.projectID }),
  ],
  [
    "ticket:list",
    "ticket",
    true,
    (c: AuthorityCtx) => ({ action: "list", projectID: c.projectID }),
  ],
  ["ticket:get", "ticket", true, (c: AuthorityCtx) => ({ action: "get", ticketID: c.ticketID })],
  ["wiki:list", "wiki", true, (c: AuthorityCtx) => ({ action: "list", projectID: c.projectID })],
  [
    "wiki:read",
    "wiki",
    true,
    (c: AuthorityCtx) => ({ action: "read", projectID: c.projectID, pageID: c.pageID }),
  ],
  [
    "wiki:search",
    "wiki",
    true,
    (c: AuthorityCtx) => ({ action: "search", projectID: c.projectID, query: "Substrate" }),
  ],
  [
    "delivery:status",
    "delivery",
    true,
    (c: AuthorityCtx) => ({ action: "status", changeID: c.changeID }),
  ],
  [
    "conversations:list",
    "conversations",
    true,
    (c: AuthorityCtx) => ({ action: "list", projectID: c.projectID }),
  ],
  [
    "setup:scan",
    "setup",
    false,
    (c: AuthorityCtx) => ({ action: "scan", projectID: c.projectID, paths: ["package.json"] }),
  ],
  [
    "workspace:ssh",
    "workspace",
    false,
    (c: AuthorityCtx) => ({ action: "ssh", workspaceID: c.workspaceID }),
  ],
] as const)(
  "Read-only Factory MCP %s enforces outsider and contributor authority without waking compute",
  (_label, tool, contributorAllowed, buildArgs) =>
    withMcp(async (f) => {
      const pageID = await seedWikiPage(
        f,
        "authority-doc",
        "Authority Doc",
        "Substrate actor isolation guarantees.",
      );
      await seedTicketWorkspace(f);
      const contributor = await seedUser(f, "Authority Contributor", "product-contributor");
      const outsider = await seedUser(f, "Authority Outsider");
      const args = buildArgs({
        projectID: f.projectID,
        ticketID: f.ticketID,
        pageID,
        changeID: f.changeID,
        workspaceID: f.workspaceID,
      });
      await callErr(await f.connect(outsider, true), tool, args, "not-found");
      const contributorClient = await f.connect(contributor, false);
      if (contributorAllowed) await callOk(contributorClient, tool, args);
      else await callErr(contributorClient, tool, args, "forbidden");
      expect(f.probe.calls).toHaveLength(0);
    }, "ticket"),
  60_000,
);
