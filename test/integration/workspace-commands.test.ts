import { describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createWorkspaceCommands } from "../../apps/kabiro/src/coding/workspace/commands";
import {
  createDeveloperIDERuntime,
  type createWorkspaceLifecycle,
} from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/integrations/mcp/external";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { seedDeveloper, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import {
  makeRuntimeSocket,
  recordUncreatedWorkspaceAttempt,
  startSubstrateFixtureWorkspace,
  substrateFixture,
} from "../fixtures/substrate";

type Runtimes = Parameters<typeof createWorkspaceLifecycle>[1];

async function openConnectorWorkspace(
  guestName: string,
  handleAction: (action: string, input: Record<string, unknown>) => unknown,
) {
  const fixture = await substrateFixture();
  const { database, userID: owner, projectID, workspaceID, attemptID, hub } = fixture;
  const sql = database.client;
  const guest = await seedDeveloper(sql, projectID, owner, { name: guestName });
  const runtime = await startSubstrateFixtureWorkspace(fixture);

  const ws = (role: "parent" | "child", send: (v: string) => number) =>
    makeRuntimeSocket({ kind: "connector", role, attemptID, generation: 1 }, (v) =>
      send(String(v)),
    );
  const child = ws("child", (value) => {
    const req = JSON.parse(value) as { operationId: string; action: string; data: string };
    const result = handleAction(req.action, JSON.parse(req.data) as Record<string, unknown>);
    queueMicrotask(() =>
      hub.message(
        child,
        JSON.stringify({
          type: "operation-response",
          operationId: req.operationId,
          action: req.action,
          data: JSON.stringify(result),
        }),
      ),
    );
    return 1;
  });

  hub.open(ws("parent", () => 1));
  hub.open(child);
  hub.message(
    child,
    JSON.stringify({
      type: "hello",
      role: "child",
      channels: [],
      commandCount: 0,
      terminalCount: 0,
      terminalBusy: 0,
      terminalRevision: 1,
    }),
  );

  return {
    fixture,
    database,
    sql,
    owner,
    guest,
    workspaceID,
    attemptID,
    hub,
    runtime,
    child,
    async dispose() {
      hub.revoke(attemptID);
      await fixture.dispose();
    },
  };
}

async function setupCommands() {
  const native = new Map<string, Record<string, unknown>>();
  const actions: string[] = [];
  const base = await openConnectorWorkspace("Command guest", (action, input) => {
    actions.push(action);
    const id = String(input["id"]);
    if (action === "command-start" || action === "pty-open")
      native.set(id, {
        id,
        digest: input["digest"] ?? "0".repeat(64),
        state: "running",
        pid: 123,
        startedAt: new Date().toISOString(),
        stdoutFrom: 0,
        stderrFrom: 0,
        stdoutNext: 0,
        stderrNext: 0,
        outputLost: false,
      });
    const result = native.get(id);
    if (!result) throw new Error("unknown command");
    if (action === "command-cancel" || action === "pty-close") result["state"] = "cancelled";
    return result;
  });
  const commands = createWorkspaceCommands(base.database, base.hub, base.runtime);
  return {
    ...base,
    commands,
    native,
    actions,
    startCmd: (
      actor: string,
      command: string,
      opts: { requestID?: string; env?: Record<string, string>; kind?: "shell" | "terminal" } = {},
    ) =>
      commands.start(
        actor,
        {
          requestID: opts.requestID ?? uid(),
          workspaceID: base.workspaceID,
          command,
          env: opts.env ?? {},
        },
        opts.kind,
      ),
    async dispose() {
      await commands.close();
      await base.dispose();
    },
  };
}

async function setupPause(kind: "personal" | "ticket" = "personal") {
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
        grant: { userID, sessionID: uid(), expires: Date.now() + 60_000, embedded: true },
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

describe("Workspace commands & terminals", () => {
  test(
    "shell commands start, observe live state/output, list safely, and cancel",
    () =>
      withOwnedResource(setupCommands, async (f) => {
        const id = uid();
        expect(
          await f.startCmd(f.owner, "printf hello", { requestID: id, env: { SECRET: "hidden" } }),
        ).toMatchObject({ commandID: id, state: "running", kind: "shell", pid: 123 });
        const listed = JSON.stringify(await f.commands.list(f.owner, f.workspaceID));
        expect(listed).toContain(id);
        expect(listed).not.toContain("hidden");
        expect(listed).not.toContain("printf hello");

        const snap = Object.assign(f.native.get(id) ?? {}, {
          state: "exited",
          exitCode: 0,
          stdout: Buffer.from("hello world").toString("base64"),
          stdoutNext: 11,
        });
        f.hub.message(
          f.child,
          JSON.stringify({ type: "command-state", commandCount: 0, data: JSON.stringify(snap) }),
        );
        await eventually(
          () => f.commands.status(f.owner, id),
          (res) => res.state === "exited",
          "Completion event was not observed",
        );
        expect(
          await f.commands.read(f.owner, { commandID: id, stdout: 0, stderr: 0 }),
        ).toMatchObject({
          state: "exited",
          exitCode: 0,
          stdout: "hello world",
          outputAvailable: true,
        });
      }),
    30_000,
  );

  test(
    "terminal PTY open, input, resize, read, and close proxy cleanly",
    () =>
      withOwnedResource(setupCommands, async (f) => {
        const id = uid();
        await f.startCmd(f.owner, "bash", { requestID: id, kind: "terminal" });
        await f.commands.terminalOperation(f.owner, {
          requestID: uid(),
          terminalID: id,
          action: "input",
          input: "ls\n",
        });
        await f.commands.terminalOperation(f.owner, {
          requestID: uid(),
          terminalID: id,
          action: "resize",
          columns: 120,
          rows: 40,
        });
        expect(f.actions).toEqual(["pty-open", "pty-input", "pty-resize"]);
        expect((await f.commands.cancel(f.owner, id, "terminal")).state).toBe("cancelled");
      }),
    30_000,
  );

  test(
    "personal workspace refuses non-owner commands and stopped compute",
    () =>
      withOwnedResource(setupCommands, async (f) => {
        const id = uid();
        await expect(f.startCmd(f.guest, "whoami")).rejects.toThrow("Workspace not found");
        await f.startCmd(f.owner, "sleep 5", { requestID: id });
        await expect(f.commands.status(f.guest, id)).rejects.toThrow("Workspace not found");
        await f.sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
        await expect(f.startCmd(f.owner, "echo hi")).rejects.toThrow(
          "Start this Workspace explicitly",
        );
      }),
    30_000,
  );
});

describe("Workspace pause command", () => {
  test(
    "IDE route and MCP workspace tool pause personal workspace and enforce ownership",
    () =>
      withOwnedResource(
        () => setupPause("personal"),
        async (f) => {
          const pausePath = `/__kabiro/workspaces/${f.workspaceID}/runtime/pause`;
          expect((await f.callRoute(pausePath, "GET"))?.status).toBe(405);
          await expect(
            f.callRoute(pausePath, "POST", { requestID: "not-a-uuid" }),
          ).rejects.toThrow();

          const guest = await seedDeveloper(f.sql, f.projectID, f.userID, { name: "Pause guest" });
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
        },
      ),
    60_000,
  );

  test(
    "ticket pause targets pinned Attempt, enforces role, and writer route reflects active build turn",
    () =>
      withOwnedResource(
        () => setupPause("ticket"),
        async (f) => {
          const pausePath = `/__kabiro/workspaces/${f.workspaceID}/runtime/pause`;
          const writerPath = `/__kabiro/workspaces/${f.workspaceID}/writer`;
          expect(await (await f.callRoute(writerPath, "GET"))?.json()).toEqual({
            state: "human",
            canWrite: true,
          });
          expect((await f.callRoute(writerPath, "POST"))?.status).toBe(405);
          for (const sub of ["activity", "release", "idle-takeover"])
            expect(await f.callRoute(`${writerPath}/${sub}`, "POST")).toBeUndefined();
          const pendingTurnID = uid();
          await f.sql`
          INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state)
          VALUES(${pendingTurnID},${uid()},${f.projectID},(SELECT ticket_id FROM kabiro.change WHERE id=${f.changeID}),${f.changeID},${f.userID},'{"kind":"change-prompt"}'::jsonb,'{"mode":"build"}'::jsonb,'pending')`;
          expect(await (await f.callRoute(writerPath, "GET"))?.json()).toEqual({
            state: "agent",
            canWrite: false,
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
          });
          await f.sql`UPDATE kabiro.change SET state='active',cancelled_at=NULL WHERE id=${f.changeID}`;

          await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
          await expect(f.callRoute(pausePath, "POST", { requestID: uid() })).rejects.toThrow(
            "Developer access required",
          );
        },
      ),
    60_000,
  );
});
