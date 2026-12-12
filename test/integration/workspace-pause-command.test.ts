import { expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createDeveloperIDERuntime,
  type createWorkspaceLifecycle,
} from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/integrations/mcp/external";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { recordUncreatedWorkspaceAttempt, substrateFixture } from "../fixtures/substrate";

type Runtimes = Parameters<typeof createWorkspaceLifecycle>[1];
const uid = () => crypto.randomUUID();

async function pauseFixture(kind: "personal" | "ticket" = "personal") {
  const f = await substrateFixture("a".repeat(40), kind);
  const sql = f.database.client;
  const pauses: string[] = [];
  const clients: Client[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  const admission = {
    workspaceID: f.workspaceID,
    createdBy: f.userID,
    parentHash: "a".repeat(64),
    childHash: "b".repeat(64),
    connectorURL: "wss://owned.kabiro.invalid/internal/runtime-connect",
  };
  await recordUncreatedWorkspaceAttempt(f.database, { ...admission, generation: 1 });
  if (kind === "ticket")
    await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;

  const get: Runtimes["get"] = async (id) => {
    const [row] = await sql<
      { state: "ready" | "paused" }[]
    >`SELECT state FROM kabiro.runtime_attempt WHERE id=${id}`;
    return row
      ? {
          id,
          projectId: f.projectID,
          workspaceId: f.workspaceID,
          changeId: kind === "ticket" ? f.changeID : null,
          workspaceKind: kind,
          ownerUserId: kind === "personal" ? f.userID : null,
          runtimeKind: kind,
          currentStaging: false,
          generation: "1",
          revision: "a".repeat(40),
          state: row.state,
          failure: null,
          createdAt: "2026-11-24T00:00:00Z",
          updatedAt: "2026-11-24T00:00:00Z",
          readyAt: null,
          appReadyAt: {},
          native: {
            engine: "substrate",
            state: row.state === "paused" ? "ACTOR_STATE_SUSPENDED" : "ACTOR_STATE_RUNNING",
            coldRestart: true,
            portable: false,
          },
        }
      : null;
  };
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected call");
  };
  const runtimes: Runtimes = {
    get,
    start: unused,
    startPersisted: unused,
    async pause(id) {
      pauses.push(id);
      await sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${id}`;
      return get(id);
    },
  };
  const editor = createDeveloperIDERuntime(
    f.database,
    { ...runtimes, processOutput: unused, processAction: unused, closeTerminal: unused },
    f.hub,
    createRuntimeAccess(f.database, () => {}),
  );
  const callRoute = (path: string, method = "POST", body?: unknown, userID = f.userID) =>
    editor.route(
      path,
      new Request(`http://editor.invalid${path}`, {
        method,
        ...(body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      }),
      {
        token: "editor-tok",
        grant: { userID, sessionID: uid(), epoch: 1, expires: Date.now() + 60_000, embedded: true },
      },
    );

  return {
    ...f,
    sql,
    pauses,
    admission,
    callRoute,
    async mcp() {
      const handler = createExternalKabiroMCP({
        database: f.database,
        kabiroOrigin: "http://127.0.0.1",
        kabiroAuth: {
          mcpSession: async () => ({ userID: f.userID, scopes: ["kabiro:read", "kabiro:work"] }),
        },
        runtimeController: runtimes,
        runtimeHub: f.hub,
      } as unknown as Parameters<typeof createExternalKabiroMCP>[0]);
      server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
      const client = new Client({ name: "workspace-pause", version: "1.0.0" });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", server.url)));
      return client;
    },
    async dispose() {
      for (const client of clients) await client.close();
      await server?.stop(true);
      await f.dispose();
    },
  };
}

test("IDE route and MCP workspace tool pause personal workspace and enforce ownership", async () => {
  const f = await pauseFixture("personal");
  const pausePath = `/__kabiro/workspaces/${f.workspaceID}/runtime/pause`;
  try {
    expect((await f.callRoute(pausePath, "GET"))?.status).toBe(405);
    await expect(f.callRoute(pausePath, "POST", { requestID: "not-a-uuid" })).rejects.toThrow();

    const guest = uid();
    await f.sql`INSERT INTO auth."user"(id,name,email) VALUES(${guest},'Pause guest',${`${guest}@kabiro.invalid`})`;
    await f.sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${guest},'developer',${f.userID})`;
    await expect(f.callRoute(pausePath, "POST", { requestID: uid() }, guest)).rejects.toThrow(
      "Workspace not found",
    );

    const response = await f.callRoute(pausePath, "POST", { requestID: uid() });
    expect(response?.status).toBe(202);
    expect(await response?.json()).toMatchObject({ id: f.attemptID, state: "paused" });

    const client = await f.mcp();
    const mcpRes = await client.callTool({
      name: "workspace",
      arguments: { action: "pause", workspaceID: f.workspaceID, requestID: uid() },
    });
    expect(mcpRes.isError).not.toBe(true);
    expect(f.pauses).toEqual([f.attemptID, f.attemptID]);
  } finally {
    await f.dispose();
  }
}, 60_000);

test("ticket pause targets pinned Attempt, enforces role, and writer route reflects active build turn", async () => {
  const f = await pauseFixture("ticket");
  const pausePath = `/__kabiro/workspaces/${f.workspaceID}/runtime/pause`;
  const writerPath = `/__kabiro/workspaces/${f.workspaceID}/writer`;
  try {
    expect(await (await f.callRoute(writerPath, "GET"))?.json()).toEqual({
      state: "human",
      canWrite: true,
      yours: true,
    });
    expect((await f.callRoute(writerPath, "POST"))?.status).toBe(405);
    expect(await f.callRoute(`${writerPath}/activity`, "POST")).toBeUndefined();
    expect(await f.callRoute(`${writerPath}/release`, "POST")).toBeUndefined();
    expect(await f.callRoute(`${writerPath}/idle-takeover`, "POST")).toBeUndefined();
    const pendingTurnID = uid();
    await f.sql`
      INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state)
      VALUES(${pendingTurnID},${uid()},${f.projectID},(SELECT ticket_id FROM kabiro.change WHERE id=${f.changeID}),${f.changeID},${f.userID},'{"kind":"change-prompt"}'::jsonb,'{"mode":"build"}'::jsonb,'pending')`;
    expect(await (await f.callRoute(writerPath, "GET"))?.json()).toEqual({
      state: "agent",
      canWrite: false,
      yours: false,
    });
    await expect(f.callRoute(pausePath, "POST", { requestID: uid() })).rejects.toThrow(
      "Coding agent is working",
    );
    await f.sql`DELETE FROM kabiro.agent_turn WHERE id=${pendingTurnID}`;

    await f.sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
    await recordUncreatedWorkspaceAttempt(f.database, {
      ...f.admission,
      generation: 2,
      state: "stopped",
    });
    await f.sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
    await f.callRoute(pausePath, "POST");
    expect(f.pauses).toEqual([f.attemptID]);

    await f.sql`UPDATE kabiro.change SET state='cancelled',cancelled_at=now() WHERE id=${f.changeID}`;
    expect(await (await f.callRoute(writerPath, "GET"))?.json()).toEqual({
      state: "unavailable",
      canWrite: false,
      yours: false,
    });
    await f.sql`UPDATE kabiro.change SET state='active',cancelled_at=NULL WHERE id=${f.changeID}`;

    await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
    await expect(f.callRoute(pausePath, "POST", { requestID: uid() })).rejects.toThrow(
      "Developer access required",
    );
  } finally {
    await f.dispose();
  }
}, 60_000);
