import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { hashPassword } from "better-auth/crypto";
import { emergencyAdministratorID } from "#auth/policy";
import { hashConnectorToken } from "#domain/runtime/identity";
import { workspaceSSHUsername } from "#domain/workspace/ssh";
import { personalWorkspaceIdentity } from "#domain/workspace/workspace";
import {
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createUserSSHKeys } from "../../apps/kabiro/src/access/ssh-keys";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/mcp/external";
import { createRuntimeWriterBoundary } from "../../apps/kabiro/src/runtime/browser-writer";
import { createRuntimeController } from "../../apps/kabiro/src/runtime/controller";
import { removeRuntimeRepository } from "../../apps/kabiro/src/runtime/git-http";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/runtime/hub";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/runtime/substrate-workspaces";
import { createWorkspaceCollaboration } from "../../apps/kabiro/src/workspace/collaboration";
import { createWorkspaceSharing } from "../../apps/kabiro/src/workspace/sharing";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../apps/kabiro/src/workspace/ssh-gateway";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { envForgejoClient } from "../fixtures/env-forge-client";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { ownedMCPAuthorization } from "../fixtures/mcp-authorization";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { substrateFixture } from "../fixtures/substrate";

function mcpValue(result: Awaited<ReturnType<Client["callTool"]>>) {
  if (!("content" in result)) throw new Error("Missing MCP content");
  const text = result.content.find((part) => part.type === "text");
  if (text?.type !== "text") throw new Error("Missing MCP text");
  return JSON.parse(text.text);
}

async function mcpFirstStartFixture(
  kind: "personal" | "ticket" = "personal",
  templateContent = nativeProjectTemplate.content,
) {
  const f = await substrateFixture("a".repeat(40), kind);
  const directory = await mkdtemp(join(tmpdir(), "kabiro-mcp-first-start-"));
  const clients: Client[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  const sources = createSubstrateSources(f.database, f.hub);
  const workspaceSources = createWorkspaceSourceController(f.database, f.hub, {
    ...sources,
    // This fixture owns lifecycle intent, not Source process/native acceptance.
    // Source-only admission is real SQL; materialization stays unconfirmed.
    available: async () => false,
  });
  async function dispose() {
    for (const client of clients) await client.close();
    await server?.stop(true);
    await workspaceSources.close();
    await removeRuntimeRepository(f.attemptID);
    await f.dispose();
    await rm(directory, { recursive: true, force: true });
  }
  try {
    await f.database.client`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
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
    await f.database
      .client`UPDATE kabiro.project SET repository_url=${`file://${repository}`} WHERE id=${f.projectID}`;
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
    async function retainedIntent(requireNativeIntent = true) {
      const commands = await f.database
        .client`SELECT scope_id AS workspace_id,created_by AS actor_id,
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
      if (requireNativeIntent)
        expect(
          await f.database
            .client`SELECT owner_id FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`,
        ).toHaveLength(1);
    }
    const call: SubstrateCall = async (method, input) => {
      // Check from another connection before *every* native dispatch, including reads.
      probe.calls.push(method);
      await retainedIntent();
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
            uid: crypto.randomUUID(),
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
      capacity: {
        async ensure() {
          throw new Error("Unexpected background capacity admission");
        },
        async requireReady() {
          probe.calls.push("requireReady");
          // Existing Workspace capacity preflight can precede native intent.
          // Every actual native RPC above still requires both persisted intents.
          await retainedIntent(false);
        },
      },
    });
    const principals = new Map<string, { userID: string; scopes: string[] }>();
    // Controlled authenticated principal only. SQL Project/Workspace authority, the MCP
    // transport, lifecycle request retention and normal runtime Start are real.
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
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => handler(request),
    });
    const origin = `http://127.0.0.1:${server.port}`;
    async function connect(userID = f.userID, work = true) {
      const principal = crypto.randomUUID();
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

test.each(["project", "workspace", "unopened project"])(
  "MCP %s Start retains an actionable native-template rejection without dispatch or replay",
  async (selector) => {
    const invalid = JSON.parse(nativeProjectTemplate.content);
    invalid.containers.find((container: { name: string }) => container.name === "work").image =
      "node:24";
    const f = await mcpFirstStartFixture("personal", JSON.stringify(invalid));
    const requestID = crypto.randomUUID();
    try {
      if (selector !== "unopened project") {
        const opened = await f.client.callTool({
          name: "openWorkspace",
          arguments: { projectID: f.projectID },
        });
        expect(opened.isError).not.toBe(true);
      }
      const arguments_ =
        selector === "workspace"
          ? { workspaceID: f.workspaceID, requestID }
          : { projectID: f.projectID, requestID };
      const rejected = await f.client.callTool({ name: "startWorkspace", arguments: arguments_ });
      expect(rejected.isError).toBe(true);
      const result = mcpValue(rejected);
      expect(result.error).toEqual({
        code: "invalid",
        message: expect.stringContaining("immutable OCI image digest"),
      });
      expect(f.probe.calls.filter((method) => method !== "requireReady")).toEqual([]);
      for (const table of ["runtime_attempt", "substrate_provision"])
        expect(await f.database.client.unsafe(`SELECT * FROM kabiro.${table}`)).toHaveLength(0);
      const [command] = await f.database.client`
        SELECT completed_at,result FROM kabiro.operation WHERE id=${requestID} AND kind='workspace.lifecycle'`;
      expect(command).toBeDefined();
      expect(command?.["completed_at"]).not.toBeNull();
      expect(command?.["result"]).toEqual(result);
      // Observation must return the retained rejection, not re-read now-unavailable
      // configuration or try a different native operation under the same request.
      await rm(f.repository, { recursive: true, force: true });
      f.recreateHandler();
      const beforeReplay = [...f.probe.calls];
      const replay = await f.client.callTool({ name: "startWorkspace", arguments: arguments_ });
      expect(replay.isError).toBe(true);
      expect(mcpValue(replay)).toEqual(result);
      expect(f.probe.calls).toEqual(beforeReplay);
    } finally {
      await f.dispose();
    }
  },
  60_000,
);

test("MCP explicit Project Start initializes a fresh personal native Workspace with retained request intent", async () => {
  const f = await mcpFirstStartFixture();
  const { client, probe } = f;
  const requestID = crypto.randomUUID();
  try {
    expect(
      mcpValue(
        await client.callTool({ name: "listWorkspaces", arguments: { projectID: f.projectID } }),
      ),
    ).toEqual({ workspaces: [] });
    const unopened = await client.callTool({
      name: "openWorkspace",
      arguments: { projectID: f.projectID },
    });
    expect(unopened.isError, JSON.stringify(unopened)).not.toBe(true);
    expect(mcpValue(unopened)).toMatchObject({
      workspaceID: f.workspaceID,
      state: "preparing",
      failure: null,
    });
    expect(await f.database.client`SELECT id FROM kabiro.development_workspace`).toHaveLength(1);
    expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
    expect(
      await f.database.client`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`,
    ).toHaveLength(0);
    expect(probe.calls).toHaveLength(0);
    const started = await client.callTool({
      name: "startWorkspace",
      arguments: { projectID: f.projectID, requestID },
    });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    expect(mcpValue(started)).toMatchObject({
      id: f.attemptID,
      workspaceId: f.workspaceID,
      ownerUserId: f.userID,
      native: { state: "ACTOR_STATE_RUNNING" },
    });
    expect(probe.creates.get("Actor")).toBe(1);
    const beforePreview = probe.calls.length;
    const missingApp = await client.callTool({
      name: "getPreview",
      arguments: { workspaceID: f.workspaceID, app: "app-undeclared" },
    });
    expect(missingApp.isError).toBe(true);
    expect(mcpValue(missingApp).error.code).toBe("not-found");
    expect(probe.previewGrants).toHaveLength(0);
    const preview = await client.callTool({
      name: "getPreview",
      arguments: { workspaceID: f.workspaceID, app: "app" },
    });
    expect(preview.isError).not.toBe(true);
    expect(mcpValue(preview)).toMatchObject({ attemptID: f.attemptID, app: "app" });
    expect(probe.previewGrants).toEqual([
      expect.objectContaining({ attemptID: f.attemptID, appChannel: "app" }),
    ]);
    expect(probe.calls).toHaveLength(beforePreview);
    const beforeReplay = probe.calls.length;
    f.recreateHandler();
    for (const target of [{ projectID: f.projectID }, { workspaceID: f.workspaceID }])
      expect(
        mcpValue(
          await client.callTool({ name: "startWorkspace", arguments: { ...target, requestID } }),
        ),
      ).toEqual(mcpValue(started));
    expect(probe.calls).toHaveLength(beforeReplay);
    expect([...(await f.database.client`SELECT id FROM kabiro.development_workspace`)]).toEqual([
      { id: f.workspaceID },
    ]);
    expect([
      ...(await f.database
        .client`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle' AND completed_at IS NOT NULL`),
    ]).toEqual([{ id: requestID }]);
    // The existing Workspace selector still admits a distinct, deliberate Start.
    const existing = await client.callTool({
      name: "startWorkspace",
      arguments: { workspaceID: f.workspaceID, requestID: crypto.randomUUID() },
    });
    expect(existing.isError, JSON.stringify(existing)).not.toBe(true);
    expect(mcpValue(existing).id).toBe(f.attemptID);
    expect(probe.creates.get("Actor")).toBe(1);
    // Observing a dispatched request is not a new Start and needs no fresh setup.
    await f.database.client`UPDATE kabiro.project
      SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
        id: crypto.randomUUID(),
        state: "pending",
        payload: { task: "configuration", commandId: crypto.randomUUID() },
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
      mcpValue(
        await client.callTool({
          name: "startWorkspace",
          arguments: { projectID: f.projectID, requestID },
        }),
      ),
    ).toEqual(mcpValue(started));
    expect(probe.calls).toHaveLength(beforeBlockedReplay);
    // Pending Project setup does not block ordinary development compute.
    // A distinct explicit Start observes the same running native Actor.
    const continued = await client.callTool({
      name: "startWorkspace",
      arguments: { projectID: f.projectID, requestID: crypto.randomUUID() },
    });
    expect(continued.isError, JSON.stringify(continued)).not.toBe(true);
    expect(mcpValue(continued).id).toBe(f.attemptID);
    expect(probe.creates.get("Actor")).toBe(1);
    expect(probe.calls.slice(beforeBlockedReplay)).not.toContain("ResumeActor");
  } finally {
    await f.dispose();
  }
}, 60_000);

test("MCP explicit Project Start requires exactly one target and current Developer and work authority", async () => {
  const f = await mcpFirstStartFixture();
  try {
    const contributor = crypto.randomUUID(),
      stranger = crypto.randomUUID();
    for (const userID of [contributor, stranger])
      await f.database.client`INSERT INTO auth."user"(id,name,email)
        VALUES(${userID},'Owned MCP user',${`${userID}@kabiro.invalid`})`;
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${f.projectID},${contributor},'product-contributor',${f.userID})`;
    const otherProject = crypto.randomUUID();
    await f.database
      .client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      SELECT ${otherProject},${`other-mcp-${otherProject}`},'Other MCP Project',repository_url,default_branch,actor_template_path,created_by
      FROM kabiro.project WHERE id=${f.projectID}`;
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${otherProject},${stranger},'developer',${f.userID})`;
    for (const arguments_ of [
      { requestID: crypto.randomUUID() },
      { projectID: f.projectID, workspaceID: f.workspaceID, requestID: crypto.randomUUID() },
      { projectID: f.projectID, requestID: "not-a-request-id" },
    ])
      expect(
        (await f.client.callTool({ name: "startWorkspace", arguments: arguments_ })).isError,
      ).toBe(true);
    expect((await f.client.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "stopWorkspace",
    );
    expect(
      (
        await f.client.callTool({
          name: "pauseWorkspace",
          arguments: { projectID: f.projectID, requestID: crypto.randomUUID() },
        })
      ).isError,
    ).toBe(true);
    for (const [userID, code] of [
      [contributor, "forbidden"],
      [stranger, "not-found"],
    ] as const) {
      const denied = await (await f.connect(userID)).callTool({
        name: "startWorkspace",
        arguments: { projectID: f.projectID, requestID: crypto.randomUUID() },
      });
      expect(denied.isError).toBe(true);
      expect(mcpValue(denied).error.code).toBe(code);
    }
    const reader = await f.connect(f.userID, false);
    expect((await reader.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "startWorkspace",
    );
    await expect(
      reader.callTool({
        name: "startWorkspace",
        arguments: { projectID: f.projectID, requestID: crypto.randomUUID() },
      }),
    ).rejects.toThrow("Tool startWorkspace not found");
    expect(f.probe.calls).toHaveLength(0);
    for (const table of ["development_workspace", "substrate_provision"])
      expect(await f.database.client.unsafe(`SELECT * FROM kabiro.${table}`)).toHaveLength(0);
    expect(
      await f.database.client`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`,
    ).toHaveLength(0);
  } finally {
    await f.dispose();
  }
}, 60_000);

test("MCP explicit Project Start rejects request reuse across Projects, actors and actions without initializing another Workspace", async () => {
  const f = await mcpFirstStartFixture();
  const requestID = crypto.randomUUID();
  try {
    const started = await f.client.callTool({
      name: "startWorkspace",
      arguments: { projectID: f.projectID, requestID },
    });
    expect(started.isError).not.toBe(true);
    const otherProject = crypto.randomUUID(),
      developer = crypto.randomUUID();
    await f.database
      .client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      SELECT ${otherProject},${`other-mcp-${otherProject}`},'Other MCP Project',repository_url,default_branch,actor_template_path,created_by
      FROM kabiro.project WHERE id=${f.projectID}`;
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${otherProject},${f.userID},'developer',${f.userID})`;
    await f.database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${developer},'Other MCP Developer',${`${developer}@kabiro.invalid`})`;
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${f.projectID},${developer},'developer',${f.userID})`;
    const before = f.probe.calls.length;
    const retained = [
      ...(await f.database.client`SELECT * FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
    ];
    const other = await f.connect(developer);
    for (const [client, name, target] of [
      [f.client, "startWorkspace", { projectID: otherProject }],
      [other, "startWorkspace", { projectID: f.projectID }],
      [f.client, "pauseWorkspace", { workspaceID: f.workspaceID }],
    ] as const) {
      const denied = await client.callTool({ name, arguments: { ...target, requestID } });
      expect(denied.isError, JSON.stringify(denied)).toBe(true);
      expect(mcpValue(denied).error.code).toBe("conflict");
    }
    expect(f.probe.calls).toHaveLength(before);
    expect([...(await f.database.client`SELECT id FROM kabiro.development_workspace`)]).toEqual([
      { id: f.workspaceID },
    ]);
    expect([
      ...(await f.database
        .client`SELECT owner_id AS workspace_id FROM kabiro.substrate_provision WHERE kind='workspace'`),
    ]).toEqual([{ workspace_id: f.workspaceID }]);
    expect([
      ...(await f.database
        .client`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
    ]).toEqual([{ id: requestID }]);
    expect([
      ...(await f.database.client`SELECT * FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
    ]).toEqual(retained);
    await f.database.client`UPDATE kabiro.project_membership SET role='product-contributor'
      WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    const revoked = await f.client.callTool({
      name: "startWorkspace",
      arguments: { projectID: f.projectID, requestID },
    });
    expect(revoked.isError).toBe(true);
    expect(mcpValue(revoked).error.code).toBe("forbidden");
    expect(f.probe.calls).toHaveLength(before);
  } finally {
    await f.dispose();
  }
}, 60_000);

test("MCP explicit Project Start retains a lost native reply and never redispatches that request", async () => {
  const f = await mcpFirstStartFixture();
  const requestID = crypto.randomUUID();
  try {
    f.probe.lose = "CreateAtespace";
    const lost = await f.client.callTool({
      name: "startWorkspace",
      arguments: { projectID: f.projectID, requestID },
    });
    expect(lost.isError).toBe(true);
    expect(mcpValue(lost).error.code).toBe("unavailable");
    const before = f.probe.calls.length;
    f.recreateHandler();
    expect(
      mcpValue(
        await f.client.callTool({
          name: "startWorkspace",
          arguments: { projectID: f.projectID, requestID },
        }),
      ),
    ).toEqual({ requestID, state: "uncertain" });
    expect(
      mcpValue(
        await f.client.callTool({
          name: "getWorkspace",
          arguments: { workspaceID: f.workspaceID },
        }),
      ).runtime,
    ).toBeNull();
    expect(
      (
        await f.client.callTool({
          name: "openWorkspace",
          arguments: { projectID: f.projectID },
        })
      ).isError,
    ).not.toBe(true);
    expect(f.probe.calls).toHaveLength(before);
    expect(await f.database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
    const [intent] = await f.database
      .client`SELECT completed_at,result FROM kabiro.operation WHERE id=${requestID} AND kind='workspace.lifecycle'`;
    expect(intent).toEqual({ completed_at: null, result: null });
    // A distinct explicit Start can reconcile the same normal native intent.
    const recovered = await f.client.callTool({
      name: "startWorkspace",
      arguments: { projectID: f.projectID, requestID: crypto.randomUUID() },
    });
    expect(recovered.isError, JSON.stringify(recovered)).not.toBe(true);
    expect(mcpValue(recovered).id).toBe(f.attemptID);
    expect(f.probe.creates.get("Atespace")).toBe(1);
    expect(f.probe.creates.get("Actor")).toBe(1);
  } finally {
    await f.dispose();
  }
}, 60_000);

test("MCP explicit Project Start observes a concurrent duplicate while the first result is unconfirmed", async () => {
  const f = await mcpFirstStartFixture();
  const requestID = crypto.randomUUID();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first: Promise<Awaited<ReturnType<Client["callTool"]>>> | undefined;
  try {
    const secondClient = await f.connect();
    f.probe.afterStart = async () => {
      started.resolve();
      await release.promise;
    };
    first = f.client.callTool({
      name: "startWorkspace",
      arguments: { projectID: f.projectID, requestID },
    });
    await Promise.race([
      started.promise,
      first.then((result) => {
        throw new Error(`Start ended before the retained-result gate: ${JSON.stringify(result)}`);
      }),
    ]);
    const before = f.probe.calls.length;
    expect(
      mcpValue(
        await secondClient.callTool({
          name: "startWorkspace",
          arguments: { projectID: f.projectID, requestID },
        }),
      ),
    ).toEqual({ requestID, state: "uncertain" });
    expect(f.probe.calls).toHaveLength(before);
    release.resolve();
    const result = await first;
    expect(result.isError).not.toBe(true);
    expect(
      mcpValue(
        await secondClient.callTool({
          name: "startWorkspace",
          arguments: { projectID: f.projectID, requestID },
        }),
      ),
    ).toEqual(mcpValue(result));
    expect(f.probe.calls).toHaveLength(before);
    expect(f.probe.creates.get("Actor")).toBe(1);
    expect([
      ...(await f.database
        .client`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
    ]).toEqual([{ id: requestID }]);
  } finally {
    release.resolve();
    await first?.catch(() => undefined);
    await f.dispose();
  }
}, 60_000);

test("MCP retained lists keep personal privacy and current Project grants separate from Ticket selection", async () => {
  const f = await mcpFirstStartFixture("ticket");
  try {
    const guest = crypto.randomUUID();
    const personalID = personalWorkspaceIdentity(f.projectID, f.userID).workspaceID;
    await f.database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${guest},'Owned list guest',${`${guest}@kabiro.invalid`})`;
    await f.database
      .client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${guest}`;
    await f.database
      .client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${personalID},${f.projectID},'personal',${f.userID},'main',${"a".repeat(40)},${f.userID})`;
    const client = await f.connect(guest);
    const list = async () =>
      mcpValue(await client.callTool({ name: "listWorkspaces", arguments: {} })).workspaces;
    expect(await list()).toEqual([]);
    const ticketArguments = { projectID: f.projectID, limit: 1 };
    const ticketRow = {
      changeID: f.changeID,
      ticketID: f.ticketID,
      title: "Owned native Ticket fence",
      state: "active",
      workspaceID: null,
    };
    expect(
      mcpValue(await client.callTool({ name: "listTicketWorkspaces", arguments: ticketArguments })),
    ).toEqual({ workspaces: [ticketRow], nextOffset: null });
    expect(
      mcpValue(
        await client.callTool({
          name: "listTicketWorkspaces",
          arguments: { ...ticketArguments, offset: 1 },
        }),
      ),
    ).toEqual({ workspaces: [], nextOffset: null });
    await f.database
      .client`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by)
      SELECT ${f.workspaceID},project_id,'ticket',ticket_id,id,branch_name,base_sha,created_by
      FROM kabiro.change WHERE id=${f.changeID}`;
    expect(await list()).toEqual([
      {
        workspaceID: f.workspaceID,
        projectID: f.projectID,
        kind: "ticket",
        ownerID: null,
        changeID: f.changeID,
        collaborative: false,
      },
    ]);
    const share = async (permission: "observe" | null, expectedVersion: number) =>
      f.client.callTool({
        name: "shareWorkspace",
        arguments: {
          commandID: crypto.randomUUID(),
          workspaceID: personalID,
          userID: guest,
          permission,
          expectedVersion,
        },
      });
    expect((await share("observe", 0)).isError).not.toBe(true);
    expect((await list()).map((row: { workspaceID: string }) => row.workspaceID).sort()).toEqual(
      [personalID, f.workspaceID].sort(),
    );
    await f.database
      .client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${guest}`;
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${f.projectID},${guest},'product-contributor',${f.userID})`;
    expect(await list()).toEqual([]);
    const denied = await client.callTool({
      name: "listWorkspaces",
      arguments: { projectID: f.projectID },
    });
    expect(mcpValue(denied).error.code).toBe("forbidden");
    await f.database.client`UPDATE kabiro.project_membership SET role='developer'
      WHERE project_id=${f.projectID} AND user_id=${guest}`;
    expect((await list()).length).toBe(2);
    expect((await share(null, 1)).isError).not.toBe(true);
    expect((await list()).map((row: { workspaceID: string }) => row.workspaceID)).toEqual([
      f.workspaceID,
    ]);
    for (const unavailable of ["cancelled", "trashed"]) {
      if (unavailable === "cancelled")
        await f.database
          .client`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
      else {
        await f.database
          .client`UPDATE kabiro.change SET cancel_requested_at=NULL WHERE id=${f.changeID}`;
        await f.database.client`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${f.ticketID}`;
      }
      expect(
        mcpValue(
          await client.callTool({ name: "listTicketWorkspaces", arguments: ticketArguments }),
        ),
      ).toEqual({ workspaces: [], nextOffset: null });
    }
    expect(f.probe.calls).toHaveLength(0);
    expect([
      ...(await f.database
        .client`SELECT id FROM kabiro.operation WHERE kind='workspace.lifecycle'`),
    ]).toEqual([]);
  } finally {
    await f.dispose();
  }
}, 60_000);

test("public Kabiro MCP uses explicit OAuth and current Workspace grants through the real SDK", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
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
  const value = (result: Awaited<ReturnType<Client["callTool"]>>) => {
    if (!("content" in result)) throw new Error("MCP proof received no tool content");
    const text = result.content.find((part) => part.type === "text");
    if (text?.type !== "text") throw new Error("MCP proof received no text");
    return JSON.parse(text.text);
  };
  try {
    await fixture.start();
    const cookie = await fixture.signIn();
    const owner = emergencyAdministratorID;
    const guest = crypto.randomUUID(),
      project = crypto.randomUUID();
    const password = "owned-mcp-guest-password";
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${guest},'MCP collaborator',${`${guest}@kabiro.invalid`})`;
    await database.client`INSERT INTO auth.account(id,user_id,account_id,provider_id,password)
      VALUES(${crypto.randomUUID()},${guest},${guest},'credential',${await hashPassword(password)})`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${project},${`external-mcp-${project}`},'Owned external MCP','https://github.com/example/project','main','.kabiro/actor-template.json',${owner})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${project},${guest},'developer',${owner})`;
    const workspaceID = personalWorkspaceIdentity(project, owner).workspaceID;
    await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspaceID},${project},'personal',${owner},'main',${"a".repeat(40)},${owner})`;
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
    const ownerGrant = await ownedMCPAuthorization(fixture.base, cookie);
    const guestGrant = await ownedMCPAuthorization(fixture.base, guestCookie);
    const readGrant = await ownedMCPAuthorization(fixture.base, guestCookie, false);
    const ownerClient = await connect(ownerGrant.accessToken);
    const guestClient = await connect(guestGrant.accessToken);
    const readClient = await connect(readGrant.accessToken);
    const tools = await ownerClient.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("runCommand");
    expect(tools.tools.map((tool) => tool.name)).toContain("shareWorkspace");
    expect(tools.tools.map((tool) => tool.name)).toContain("beginFileTransfer");
    expect(tools.tools.map((tool) => tool.name)).toContain("downloadFileChunk");
    expect(tools.tools.map((tool) => tool.name)).toContain("listTicketWorkspaces");
    expect(tools.tools.map((tool) => tool.name)).toContain("takeOverTicketEditing");
    expect(tools.tools.map((tool) => tool.name)).toContain("releaseTicketEditing");
    expect(tools.tools.map((tool) => tool.name)).toContain("listTickets");
    expect(tools.tools.map((tool) => tool.name)).toContain("getTicket");
    expect(tools.tools.map((tool) => tool.name)).toContain("listWikiPages");
    expect(tools.tools.map((tool) => tool.name)).toContain("readWikiPage");
    expect(tools.tools.map((tool) => tool.name)).toContain("searchWiki");
    expect(tools.tools.map((tool) => tool.name)).toContain("getChangeDelivery");
    expect(tools.tools.map((tool) => tool.name)).toContain("getWorkspaceSsh");
    expect(
      value(
        await ownerClient.callTool({ name: "getWorkspaceEditing", arguments: { workspaceID } }),
      ),
    ).toMatchObject({ kind: "personal", canWrite: true });
    const readToolNames = (await readClient.listTools()).tools.map((tool) => tool.name);
    expect(readToolNames).toContain("listTickets");
    expect(readToolNames).toContain("searchWiki");
    expect(readToolNames).toContain("getChangeDelivery");
    expect(readToolNames).not.toContain("runCommand");
    expect(readToolNames).not.toContain("beginFileTransfer");
    expect(readToolNames).not.toContain("releaseTicketEditing");
    const containerDenied = await readClient.callTool({
      name: "readFile",
      arguments: { workspaceID, location: "container", path: "/etc/hostname" },
    });
    expect(containerDenied.isError).toBe(true);
    expect(value(containerDenied).error.code).toBe("forbidden");
    const transferURL = `${fixture.base}/api/workspace-transfers/${crypto.randomUUID()}`;
    expect((await fetch(transferURL)).status).toBe(401);
    expect(
      (await fetch(transferURL, { headers: { authorization: `Bearer ${readGrant.accessToken}` } }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(transferURL, { headers: { authorization: `Bearer ${ownerGrant.accessToken}` } }))
        .status,
    ).toBe(404);
    expect(
      value(
        await guestClient.callTool({ name: "listWorkspaces", arguments: { projectID: project } }),
      ).workspaces,
    ).toHaveLength(0);
    const commandID = crypto.randomUUID();
    const shared = await ownerClient.callTool({
      name: "shareWorkspace",
      arguments: {
        commandID,
        workspaceID,
        userID: guest,
        permission: "observe",
        expectedVersion: 0,
      },
    });
    expect(shared.isError).not.toBe(true);
    expect(
      value(
        await guestClient.callTool({ name: "listWorkspaces", arguments: { projectID: project } }),
      ).workspaces,
    ).toHaveLength(1);
    const denied = await guestClient.callTool({
      name: "runCommand",
      arguments: { requestID: crypto.randomUUID(), workspaceID, command: "must-not-run" },
    });
    expect(denied.isError).toBe(true);
    expect(value(denied).error.code).toBe("forbidden");
    expect(
      value(
        await guestClient.callTool({ name: "getWorkspaceEditing", arguments: { workspaceID } }),
      ),
    ).toMatchObject({ kind: "personal", canWrite: false });
    await ownerClient.callTool({
      name: "shareWorkspace",
      arguments: {
        commandID: crypto.randomUUID(),
        workspaceID,
        userID: guest,
        permission: null,
        expectedVersion: 1,
      },
    });
    const kicked = await guestClient.callTool({ name: "getWorkspace", arguments: { workspaceID } });
    expect(kicked.isError).toBe(true);
    expect(value(kicked).error.code).toBe("not-found");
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
    expect(
      await database.client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`,
    ).toHaveLength(0);
  } finally {
    for (const client of clients) await client.close();
    await database.client.end({ timeout: 2 });
    await fixture.dispose();
  }
}, 60000);

test("Factory MCP tools expose Tickets, Wiki, Delivery, SSH metadata, and writer release under strict authority", async () => {
  const f = await mcpFirstStartFixture("ticket");
  try {
    const commitSHA = "b".repeat(40);
    const designContent = "# Architecture\nUse pure Go SSH inside runtime-connector.";
    const designDigest = createHash("sha256").update(designContent).digest("hex");
    const [reqRow] = await f.database.client<{ id: string }[]>`
      SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${f.ticketID} ORDER BY ordinal DESC LIMIT 1`;
    if (!reqRow) throw new Error("Missing seeded requirement revision");
    const designID = crypto.randomUUID();
    await f.database.client`
      INSERT INTO kabiro.technical_design_revision(
        id, ticket_id, requirement_revision_id, ordinal, source_commit,
        canonical_content, content_digest, citations, diagram_renders,
        renderer_version, created_by, author_kind
      ) VALUES (
        ${designID}, ${f.ticketID}, ${reqRow.id}, 1, ${"a".repeat(40)},
        ${designContent}, ${designDigest}, '[]'::jsonb, '[]'::jsonb,
        'v1', ${f.userID}, 'human'
      )`;

    const pageID = crypto.randomUUID();
    const wikiBody = "Kabiro uses native Substrate Actors and exact-commit verification.";
    await f.database.client`
      INSERT INTO kabiro.knowledge_page(
        id, project_id, slug, title, state, version, current_body, generated_body,
        source_commit_sha, citations, created_by
      ) VALUES (
        ${pageID}, ${f.projectID}, 'architecture-overview', 'Architecture Overview', 'active', 1,
        ${wikiBody}, ${wikiBody}, ${"a".repeat(40)}, '[]'::jsonb, ${f.userID}
      )`;

    await f.database.client`
      INSERT INTO kabiro.development_workspace(
        id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
      )
      SELECT ${f.workspaceID}, project_id, 'ticket', ticket_id, id, branch_name, base_sha, created_by
      FROM kabiro.change WHERE id=${f.changeID}`;

    await f.database.client`
      INSERT INTO kabiro.runtime_attempt(
        id, project_id, change_id, workspace_id, generation, revision, state,
        parent_connector_token_hash, create_intended_at, created_by
      ) VALUES (
        ${f.attemptID}, ${f.projectID}, ${f.changeID}, ${f.workspaceID}, 1, ${"a".repeat(40)},
        'stopped', ${"c".repeat(64)}, now(), ${f.userID}
      )`;
    await f.database.client`
      UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;

    const commitOpID = crypto.randomUUID();
    await f.database.client`
      INSERT INTO kabiro.change_commit_operation(
        id, change_id, runtime_attempt_id, sequence, branch_name, expected_parent_sha,
        commit_sha, observed_remote_sha, commit_message, idempotency_key, state, created_by, completed_at, source
      ) VALUES (
        ${commitOpID}, ${f.changeID}, ${f.attemptID}, 1,
        (SELECT branch_name FROM kabiro.change WHERE id=${f.changeID}),
        ${"a".repeat(40)}, ${commitSHA}, ${commitSHA}, 'Implement native SSH tunnel',
        ${`commit:${commitOpID}`}, 'succeeded', ${f.userID}, now(), 'workspace'
      )`;

    const verificationID = crypto.randomUUID();
    await f.database.client`
      INSERT INTO kabiro.verification(
        id, change_id, commit_sha, pull_request_number, action_run_id, action_run_url,
        state, summary, created_by, completed_at
      ) VALUES (
        ${verificationID}, ${f.changeID}, ${commitSHA}, 17, 101,
        'https://forge.test/org/repo/actions/runs/101', 'succeeded',
        'All 14 checks passed', ${f.userID}, now()
      )`;

    const reviewID = crypto.randomUUID();
    await f.database.client`
      INSERT INTO kabiro.candidate_review(
        id, verification_id, ordinal, change_id, commit_sha, base_sha, created_by,
        state, ui_required, result, evidence, completed_at
      ) VALUES (
        ${reviewID}, ${verificationID}, 1, ${f.changeID}, ${commitSHA}, ${"a".repeat(40)}, ${f.userID},
        'passed', false,
        ${JSON.stringify({ summary: "Verified cleanly", ui: "not-applicable", criteria: [], findings: [] })}::jsonb,
        '[]'::jsonb, now()
      )`;

    await f.database.client`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, state, payload, result, created_by
      ) VALUES (
        ${crypto.randomUUID()}, 'delivery.pull_request', 'change', ${f.changeID},
        ${`pr:${f.changeID}`}, 'committed', '{}'::jsonb,
        ${JSON.stringify({ number: 17, url: "https://forge.test/org/repo/pulls/17" })}::jsonb,
        ${f.userID}
      )`;

    const feedbackID = crypto.randomUUID();
    await f.database.client`
      INSERT INTO kabiro.review_feedback(
        id, change_id, author_id, kind, state, commit_sha, annotation
      ) VALUES (
        ${feedbackID}, ${f.changeID}, ${f.userID}, 'thread', 'open', ${commitSHA},
        ${JSON.stringify({ text: "Verify loopback restriction" })}::jsonb
      )`;

    // 1. Contributor with read-only OAuth scope can read Tickets, Wiki, and Delivery without waking compute.
    const contributor = crypto.randomUUID();
    const outsider = crypto.randomUUID();
    for (const [id, name] of [
      [contributor, "Contributor"],
      [outsider, "Outsider"],
    ] as const) {
      await f.database.client`INSERT INTO auth."user"(id, name, email)
        VALUES(${id}, ${name}, ${`${id}@kabiro.invalid`})`;
    }
    await f.database
      .client`INSERT INTO kabiro.project_membership(project_id, user_id, role, updated_by)
      VALUES(${f.projectID}, ${contributor}, 'product-contributor', ${f.userID})`;

    const contributorClient = await f.connect(contributor, false);
    const outsiderClient = await f.connect(outsider, true);

    const listedTickets = mcpValue(
      await contributorClient.callTool({
        name: "listTickets",
        arguments: { projectID: f.projectID },
      }),
    );
    expect(listedTickets.tickets).toHaveLength(1);
    expect(listedTickets.tickets[0]).toMatchObject({
      ticketID: f.ticketID,
      activeChangeID: f.changeID,
      workspaceID: f.workspaceID,
    });

    const ticketDetail = mcpValue(
      await contributorClient.callTool({ name: "getTicket", arguments: { ticketID: f.ticketID } }),
    );
    expect(ticketDetail.ticket.ticketID).toBe(f.ticketID);
    expect(ticketDetail.approvedRequirement?.revisionID).toBe(reqRow.id);
    expect(ticketDetail.latestTechnicalDesign?.canonicalContent).toBe(designContent);
    expect(ticketDetail.activeChange).toMatchObject({
      changeID: f.changeID,
      workspaceID: f.workspaceID,
    });

    const wikiList = mcpValue(
      await contributorClient.callTool({
        name: "listWikiPages",
        arguments: { projectID: f.projectID },
      }),
    );
    expect(wikiList.pages).toHaveLength(1);
    expect(wikiList.pages[0].pageID).toBe(pageID);

    const wikiPage = mcpValue(
      await contributorClient.callTool({
        name: "readWikiPage",
        arguments: { pageID, offset: 0, limit: 20 },
      }),
    );
    expect(wikiPage.content).toBe(wikiBody.slice(0, 20));
    expect(wikiPage.nextOffset).toBe(20);

    const wikiSearch = mcpValue(
      await contributorClient.callTool({
        name: "searchWiki",
        arguments: { projectID: f.projectID, query: "Substrate" },
      }),
    );
    expect(wikiSearch.results).toHaveLength(1);
    expect(wikiSearch.results[0].pageID).toBe(pageID);
    expect(wikiSearch.results[0].snippet).toContain("Substrate");

    const delivery = mcpValue(
      await contributorClient.callTool({
        name: "getChangeDelivery",
        arguments: { changeID: f.changeID },
      }),
    );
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

    // 2. Outsider cannot read project Tickets or Wiki.
    const outsiderDenied = await outsiderClient.callTool({
      name: "listTickets",
      arguments: { projectID: f.projectID },
    });
    expect(outsiderDenied.isError).toBe(true);
    expect(mcpValue(outsiderDenied).error.code).toBe("not-found");

    // 3. Developer gets native zero-CLI SSH metadata and can explicitly release Ticket editing epoch.
    const sshInfo = mcpValue(
      await f.client.callTool({
        name: "getWorkspaceSsh",
        arguments: { workspaceID: f.workspaceID },
      }),
    );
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

    const releaseID = crypto.randomUUID();
    const released = mcpValue(
      await f.client.callTool({
        name: "releaseTicketEditing",
        arguments: { workspaceID: f.workspaceID, requestID: releaseID, epoch: 3 },
      }),
    );
    expect(released).toMatchObject({ state: "agent", epoch: 4 });
    expect(f.probe.released).toEqual([
      { changeID: f.changeID, userID: f.userID, requestID: releaseID, epoch: 3 },
    ]);

    // None of the read or metadata operations woke compute.
    expect(f.probe.calls).toHaveLength(0);

    // 4. Native SSH key management & SSH gateway authorization enforce gateway secret, key ownership, and Workspace compute state.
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
      await expect(sshKeys.add(f.userID, { publicKey: pubKey })).rejects.toThrow(/already added/i);

      const issuedTokens: string[] = [];
      const sshGateway = createWorkspaceSSHGateway({
        database: f.database,
        sshKeys,
        runtimeHub: {
          ready: () => true,
          sourceConnected: () => true,
        },
        runtimeController: {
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
        },
        runtimeAccess: {
          async issue() {
            const token = crypto.randomUUID();
            issuedTokens.push(token);
            return token;
          },
          revoke() {},
        },
        kabiroOrigin: "https://kabiro.test",
      });

      const badSecret = await sshGateway.authorize(
        new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
          method: "POST",
          body: JSON.stringify({
            username: workspaceSSHUsername(f.workspaceID),
            fingerprint: savedKey.fingerprint,
          }),
        }),
      );
      expect(badSecret.status).toBe(403);

      const unknownKey = await sshGateway.authorize(
        new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
          method: "POST",
          headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
          body: JSON.stringify({
            username: workspaceSSHUsername(f.workspaceID),
            fingerprint: "SHA256:unknownfingerprint",
          }),
        }),
      );
      expect(unknownKey.status).toBe(401);

      // Stopped runtime requires explicit Start (409) and never auto-starts from SSH.
      await f.database.client`
        INSERT INTO kabiro.change_writer(change_id, state, user_id, epoch, updated_at)
        VALUES(${f.changeID}, 'human', ${f.userID}, 1, now())
        ON CONFLICT (change_id) DO UPDATE SET state='human', user_id=${f.userID}`;
      const stopped = await sshGateway.authorize(
        new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
          method: "POST",
          headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
          body: JSON.stringify({
            username: workspaceSSHUsername(f.workspaceID),
            fingerprint: savedKey.fingerprint,
          }),
        }),
      );
      expect(stopped.status).toBe(409);

      // Ready runtime succeeds and issues a single-use stream token.
      await f.database
        .client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
      const okAuth = await sshGateway.authorize(
        new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
          method: "POST",
          headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
          body: JSON.stringify({
            username: workspaceSSHUsername(f.workspaceID),
            fingerprint: savedKey.fingerprint,
          }),
        }),
      );
      expect(okAuth.status).toBe(200);
      const { streamToken } = (await okAuth.json()) as { streamToken: string };
      expect(streamToken.length).toBeGreaterThan(20);

      const upgraded = sshGateway.authorizeStream(
        new Request("http://127.0.0.1/internal/ssh-gateway/stream", {
          headers: {
            "x-kabiro-ssh-gateway-secret": sshGateway.secret,
            "x-kabiro-ssh-stream-token": streamToken,
          },
        }),
      );
      expect(upgraded instanceof Response).toBe(false);
      expect(upgraded).toMatchObject({
        kind: "browser",
        attemptID: f.attemptID,
        channel: "ssh",
        path: "/ssh",
        accessToken: issuedTokens[0],
      });

      // Stream token is single-use.
      const replay = sshGateway.authorizeStream(
        new Request("http://127.0.0.1/internal/ssh-gateway/stream", {
          headers: {
            "x-kabiro-ssh-gateway-secret": sshGateway.secret,
            "x-kabiro-ssh-stream-token": streamToken,
          },
        }),
      );
      expect(replay instanceof Response && replay.status).toBe(401);

      await sshKeys.remove(f.userID, savedKey.id);
      expect(await sshKeys.list(f.userID)).toHaveLength(0);
    } finally {
      await rm(keyDir, { recursive: true, force: true });
    }
  } finally {
    await f.dispose();
  }
}, 60_000);

async function freeTCPPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate free port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

test("Vanilla OpenSSH (zero CLI, SSH keys) reflects live file edits, loopback app forwarding, Yjs conflict safety, and instant revocation", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const dir = await mkdtemp(join(tmpdir(), "kabiro-ssh-live-e2e-"));
  const workspaceDir = join(dir, "workspace");
  const binPath = join(dir, "kabiro-runtime-connector");
  const assignPath = join(dir, "assignment.json");
  const devKeyPath = join(dir, "dev_ed25519");
  const rogueKeyPath = join(dir, "rogue_ed25519");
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

    // 1. Build the real Go runtime-connector binary & generate real OpenSSH keypairs.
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

    // 2. Prepare ready runtime attempt & human writer authority in Postgres.
    await f.database.client`
      INSERT INTO kabiro.runtime_attempt(
        id, project_id, change_id, workspace_id, generation, revision, state,
        parent_connector_token_hash, create_intended_at, created_by
      ) VALUES (
        ${f.attemptID}, ${f.projectID}, ${f.changeID}, ${f.workspaceID}, 1, ${"a".repeat(40)},
        'ready', ${"c".repeat(64)}, now(), ${f.userID}
      )
      ON CONFLICT (id) DO UPDATE SET state='ready', workspace_id=${f.workspaceID}`;
    await f.database
      .client`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
    await f.database.client`
      INSERT INTO kabiro.change_writer(change_id, state, user_id, epoch, updated_at)
      VALUES(${f.changeID}, 'human', ${f.userID}, 1, now())
      ON CONFLICT (change_id) DO UPDATE SET state='human', user_id=${f.userID}`;

    // 3. Start a real loopback HTTP dev server simulating Live Preview reading from workspaceDir.
    previewApp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        return new Response(await readFile(join(workspaceDir, "app.ts"), "utf8"));
      },
    });

    // 4. Wire real RuntimeHub + createWorkspaceSSHGateway + createRuntimeWriterBoundary.
    const hub = new RuntimeHub(async () => {});
    hub.allow(f.attemptID, 1, hashConnectorToken("unused-parent"), hashConnectorToken(childToken));
    const activeGrants = new Map<string, string>();
    const runtimeAccess = {
      async issue(grant: { userID: string }) {
        const token = crypto.randomUUID();
        activeGrants.set(token, grant.userID);
        return token;
      },
      revoke(token: string) {
        activeGrants.delete(token);
        hub.revokeAccess(token);
      },
      has(token: string) {
        return activeGrants.has(token);
      },
    };
    const writerBoundary = createRuntimeWriterBoundary(hub, async (data, send) => {
      if (data.kind !== "browser" || !data.accessToken || !runtimeAccess.has(data.accessToken)) {
        throw new Error("SSH grant revoked");
      }
      send();
    });

    let childConnected = false;
    let sshGateway!: ReturnType<typeof createWorkspaceSSHGateway>;
    server = Bun.serve<RuntimeSocketData>({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === "/internal/runtime-connect") {
          const data = hub.authorize(request, hashConnectorToken);
          if (!data) return new Response("Unauthorized", { status: 401 });
          srv.upgrade(request, {
            data,
            headers: { "sec-websocket-protocol": RuntimeHub.protocol() },
          });
          return undefined;
        }
        if (url.pathname === "/internal/ssh-gateway/authorize" && request.method === "POST") {
          return sshGateway.authorize(request);
        }
        if (url.pathname === "/internal/ssh-gateway/stream") {
          const authorized = sshGateway.authorizeStream(request);
          if (authorized instanceof Response) return authorized;
          srv.upgrade(request, { data: authorized });
          return undefined;
        }
        return new Response("Not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          writerBoundary.open(ws);
        },
        message(ws, msg) {
          if (typeof msg === "string" && msg.includes('"hello"')) childConnected = true;
          writerBoundary.message(ws, msg);
        },
        close(ws) {
          writerBoundary.close(ws);
          if (ws.data.kind === "browser" && ws.data.channel === "ssh" && ws.data.accessToken) {
            runtimeAccess.revoke(ws.data.accessToken);
          }
        },
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    sshGateway = createWorkspaceSSHGateway({
      database: f.database,
      sshKeys,
      runtimeHub: {
        ready: () => childConnected,
        sourceConnected: () => childConnected,
      },
      runtimeController: {
        start: async () => {
          throw new Error("Unexpected start");
        },
        startPersisted: async () => {
          throw new Error("Unexpected startPersisted");
        },
        resumeForSource: async () => {
          throw new Error("Unexpected resume");
        },
        get: async () => null,
      },
      runtimeAccess,
      kabiroOrigin: origin,
      hostKeySecret: "test-stable-host-key-secret",
    });

    // 5. Launch real Go runtime-connector child AND real Go ssh-gateway!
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
        revision: "a".repeat(40),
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

    // Unregistered key is rejected cleanly by the native SSH gateway.
    const rejected = await Bun.$`ssh ${baseSSHArgs(rogueKeyPath)} "echo nope"`.nothrow();
    expect(rejected.exitCode).not.toBe(0);

    // 6. Wire real WorkspaceCollaboration directly over workspaceDir (canonical Actor filesystem).
    const collaboration = createWorkspaceCollaboration(f.database, {
      async forward(_workspaceID, _userID, operation, request) {
        const body = (await request.json()) as {
          path: string;
          content?: string;
          expectedVersion?: string;
        };
        const filePath = join(workspaceDir, body.path);
        if (operation === "read") {
          try {
            const [bytes, info] = await Promise.all([readFile(filePath), stat(filePath)]);
            const version = createHash("sha256").update(bytes).digest("hex");
            return new Response(
              JSON.stringify({
                kind: "file",
                size: bytes.length,
                mtime: Math.trunc(info.mtimeMs),
                ctime: Math.trunc(info.ctimeMs),
                content: bytes.toString("base64"),
                version,
              }),
              { headers: { "content-type": "application/json" } },
            );
          } catch {
            return new Response(null, { status: 404 });
          }
        }
        if (operation === "write") {
          const bytes = Buffer.from(body.content ?? "", "base64");
          await writeFile(filePath, bytes);
          const info = await stat(filePath);
          const version = createHash("sha256").update(bytes).digest("hex");
          return new Response(
            JSON.stringify({
              kind: "file",
              size: bytes.length,
              mtime: Math.trunc(info.mtimeMs),
              ctime: Math.trunc(info.ctimeMs),
              version,
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 400 });
      },
    });

    await collaboration.enable(f.userID, f.workspaceID, crypto.randomUUID());
    const cleanBefore = await collaboration.read(f.userID, f.workspaceID, "notes.md");
    expect(cleanBefore.content).toBe("initial note\n");
    expect(cleanBefore.conflict).toBe(false);

    // 7. Edit files over 100% VANILLA OpenSSH (ZERO CLI, ZERO ProxyCommand)!
    const editRes =
      await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "printf 'export const version = 2;\n' > app.ts && printf 'clean ssh update\n' > notes.md"`.nothrow();
    expect(editRes.exitCode).toBe(0);

    // 8. Clean Yjs buffer sees the SSH disk edit live immediately with no conflict!
    const afterCleanEdit = await collaboration.read(f.userID, f.workspaceID, "notes.md");
    expect(afterCleanEdit.content).toBe("clean ssh update\n");
    expect(afterCleanEdit.conflict).toBe(false);

    // 9. Unsaved browser/Yjs edit + concurrent vanilla SSH edit -> conflict detected & browser draft preserved!
    await collaboration.edit(
      { userID: f.userID, sessionID: crypto.randomUUID(), kind: "person" },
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
    const sshOverwrite =
      await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "printf 'ssh concurrent edit\n' > notes.md"`.nothrow();
    expect(sshOverwrite.exitCode).toBe(0);

    const conflicted = await collaboration.read(f.userID, f.workspaceID, "notes.md");
    expect(conflicted.conflict).toBe(true);
    expect(conflicted.content).toBe("unsaved browser draft\n");
    expect(conflicted.savedContent).toBe("ssh concurrent edit\n");
    await expect(
      collaboration.save(f.userID, f.workspaceID, {
        path: "notes.md",
        revision: conflicted.revision,
      }),
    ).rejects.toThrow(/conflict|outside shared editing/i);

    await collaboration.resolve(f.userID, f.workspaceID, {
      requestID: crypto.randomUUID(),
      path: "notes.md",
      revision: conflicted.revision,
      diskVersion: conflicted.diskVersion,
      choice: "use-saved",
    });
    const afterResolve = await collaboration.read(f.userID, f.workspaceID, "notes.md");
    expect(afterResolve.conflict).toBe(false);
    expect(afterResolve.content).toBe("ssh concurrent edit\n");

    // 10. Vanilla OpenSSH loopback port forwarding (-L) reaches the Workspace's live dev server!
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

      // 11. Revoking the runtimeAccess grant immediately terminates the active vanilla SSH tunnel!
      expect(activeGrants.size).toBeGreaterThan(0);
      for (const token of [...activeGrants.keys()]) {
        runtimeAccess.revoke(token);
      }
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

    // 12. Removing the user's SSH key immediately blocks subsequent SSH logins!
    await sshKeys.remove(f.userID, savedKey.id);
    const afterKeyRemoved = await Bun.$`ssh ${baseSSHArgs(devKeyPath)} "echo blocked"`.nothrow();
    expect(afterKeyRemoved.exitCode).not.toBe(0);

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
): string {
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
  {
    label: "multiline key input",
    publicKey: `${syntheticOpenSSHKey("ssh-ed25519")}\n${syntheticOpenSSHKey("ssh-ed25519")}`,
    expectedError: /single-line OpenSSH public key/i,
  },
  {
    label: "missing base64 payload",
    publicKey: "ssh-ed25519",
    expectedError: /key type and base64 key payload/i,
  },
  {
    label: "unsupported ssh-dss key type",
    publicKey: syntheticOpenSSHKey("ssh-dss"),
    expectedError: /Unsupported SSH key type/i,
  },
  {
    label: "invalid base64 characters",
    publicKey: "ssh-ed25519 not!valid@base64== dev@kabiro.test",
    expectedError: /invalid base64/i,
  },
  {
    label: "truncated wire payload",
    publicKey: "ssh-ed25519 AAAA dev@kabiro.test",
    expectedError: /truncated/i,
  },
  {
    label: "wire payload type mismatch",
    publicKey: syntheticOpenSSHKey("ssh-ed25519", "ssh-rsa"),
    expectedError: /does not match its wire payload/i,
  },
])(
  "SSH key store rejects malformed OpenSSH public key ($label)",
  async ({ publicKey, expectedError }) => {
    const f = await substrateFixture("a".repeat(40), "personal");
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
  const f = await substrateFixture("a".repeat(40), "personal");
  try {
    const otherUser = crypto.randomUUID();
    await f.database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${otherUser},'Second Developer',${`${otherUser}@kabiro.invalid`})`;
    const sshKeys = createUserSSHKeys(f.database);
    const keyLine = syntheticOpenSSHKey("ssh-ed25519", "ssh-ed25519", "laptop@kabiro.test");
    const saved = await sshKeys.add(f.userID, { title: "Primary Laptop", publicKey: keyLine });

    // Re-adding the same key under another account (even with a different comment/title) is rejected.
    const reCommented = `${keyLine.split(" ").slice(0, 2).join(" ")} alias@other.test`;
    await expect(
      sshKeys.add(otherUser, { title: "Hijack attempt", publicKey: reCommented }),
    ).rejects.toThrow(/already registered on another account/i);

    // Another account cannot remove the owner's key, and fingerprint resolution stays bound to the owner.
    await expect(sshKeys.remove(otherUser, saved.id)).rejects.toThrow(/not found/i);
    expect(await sshKeys.resolveUserByFingerprint(saved.fingerprint)).toEqual({
      userID: f.userID,
      keyID: saved.id,
    });

    // Once the owner removes the key, another account may legitimately register it.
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

test.each([
  {
    tool: "listTickets",
    contributorAllowed: true,
    buildArgs: (ctx: { projectID: string }) => ({ projectID: ctx.projectID }),
  },
  {
    tool: "getTicket",
    contributorAllowed: true,
    buildArgs: (ctx: { ticketID: string }) => ({ ticketID: ctx.ticketID }),
  },
  {
    tool: "listWikiPages",
    contributorAllowed: true,
    buildArgs: (ctx: { projectID: string }) => ({ projectID: ctx.projectID }),
  },
  {
    tool: "readWikiPage",
    contributorAllowed: true,
    buildArgs: (ctx: { pageID: string }) => ({ pageID: ctx.pageID }),
  },
  {
    tool: "searchWiki",
    contributorAllowed: true,
    buildArgs: (ctx: { projectID: string }) => ({ projectID: ctx.projectID, query: "Substrate" }),
  },
  {
    tool: "getChangeDelivery",
    contributorAllowed: true,
    buildArgs: (ctx: { changeID: string }) => ({ changeID: ctx.changeID }),
  },
  {
    tool: "getWorkspaceSsh",
    contributorAllowed: false,
    buildArgs: (ctx: { workspaceID: string }) => ({ workspaceID: ctx.workspaceID }),
  },
])(
  "Read-only Factory MCP tool $tool enforces outsider and contributor authority without waking compute",
  async ({ tool, contributorAllowed, buildArgs }) => {
    const f = await mcpFirstStartFixture("ticket");
    try {
      const pageID = crypto.randomUUID();
      await f.database.client`
        INSERT INTO kabiro.knowledge_page(
          id, project_id, slug, title, state, version, current_body, generated_body,
          source_commit_sha, citations, created_by
        ) VALUES (
          ${pageID}, ${f.projectID}, 'authority-doc', 'Authority Doc', 'active', 1,
          'Substrate actor isolation guarantees.', 'Substrate actor isolation guarantees.',
          ${"a".repeat(40)}, '[]'::jsonb, ${f.userID}
        )`;
      await f.database.client`
        INSERT INTO kabiro.development_workspace(
          id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
        )
        SELECT ${f.workspaceID}, project_id, 'ticket', ticket_id, id, branch_name, base_sha, created_by
        FROM kabiro.change WHERE id=${f.changeID}`;

      const contributor = crypto.randomUUID();
      const outsider = crypto.randomUUID();
      for (const [id, name] of [
        [contributor, "Authority Contributor"],
        [outsider, "Authority Outsider"],
      ] as const) {
        await f.database.client`INSERT INTO auth."user"(id,name,email)
          VALUES(${id}, ${name}, ${`${id}@kabiro.invalid`})`;
      }
      await f.database
        .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${f.projectID}, ${contributor}, 'product-contributor', ${f.userID})`;

      const args = buildArgs({
        projectID: f.projectID,
        ticketID: f.ticketID,
        pageID,
        changeID: f.changeID,
        workspaceID: f.workspaceID,
      });

      const outsiderClient = await f.connect(outsider, true);
      const outsiderRes = await outsiderClient.callTool({ name: tool, arguments: args });
      expect(outsiderRes.isError).toBe(true);
      expect(mcpValue(outsiderRes).error.code).toBe("not-found");

      const contributorClient = await f.connect(contributor, false);
      const contributorRes = await contributorClient.callTool({ name: tool, arguments: args });
      if (contributorAllowed) {
        expect(contributorRes.isError).not.toBe(true);
      } else {
        expect(contributorRes.isError).toBe(true);
        expect(mcpValue(contributorRes).error.code).toBe("forbidden");
      }

      expect(f.probe.calls).toHaveLength(0);
    } finally {
      await f.dispose();
    }
  },
  60_000,
);
