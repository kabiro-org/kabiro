import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { createWorkspaceCommands } from "../../apps/kabiro/src/coding/workspace/commands";
import { eventually } from "../fixtures/kabiro-process";
import { startSubstrateFixtureWorkspace, substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

async function withCommands(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try {
    await fn(f);
  } finally {
    await f.dispose();
  }
}

async function setup() {
  const fixture = await substrateFixture();
  const { database, userID: owner, projectID, workspaceID, attemptID, hub } = fixture;
  const sql = database.client;
  const guest = uid();
  await sql`INSERT INTO auth."user"(id,name,email) VALUES(${guest},'Command guest',${`${guest}@kabiro.invalid`})`;
  await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${guest},'developer',${owner})`;
  const runtime = await startSubstrateFixtureWorkspace(fixture);

  const native = new Map<string, Record<string, unknown>>();
  const actions: string[] = [];
  const ws = (role: "parent" | "child", send: (v: string) => number) =>
    ({
      data: { kind: "connector", role, attemptID, generation: 1 },
      close() {},
      send,
    }) as unknown as ServerWebSocket<RuntimeSocketData>;
  const child = ws("child", (value) => {
    const msg = JSON.parse(value) as { operationId: string; action: string; data: string };
    const input = JSON.parse(msg.data) as { id: string; digest?: string };
    actions.push(msg.action);
    if (msg.action === "command-start" || msg.action === "pty-open") {
      native.set(input.id, {
        id: input.id,
        digest: input.digest ?? "0".repeat(64),
        state: "running",
        pid: 123,
        startedAt: new Date().toISOString(),
        stdoutFrom: 0,
        stderrFrom: 0,
        stdoutNext: 0,
        stderrNext: 0,
        outputLost: false,
      });
    }
    const result = native.get(input.id);
    if (!result) throw new Error("unknown command");
    if (msg.action === "command-cancel" || msg.action === "pty-close")
      result["state"] = "cancelled";
    queueMicrotask(() =>
      hub.message(
        child,
        JSON.stringify({
          type: "operation-response",
          operationId: msg.operationId,
          action: msg.action,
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
  const commands = createWorkspaceCommands(database, hub, runtime);
  return {
    sql,
    owner,
    guest,
    workspaceID,
    attemptID,
    commands,
    native,
    actions,
    hub,
    child,
    async dispose() {
      await commands.close();
      hub.revoke(attemptID);
      await fixture.dispose();
    },
  };
}

test(
  "shell commands start, observe live state/output, list safely, and cancel",
  () =>
    withCommands(async (f) => {
      const id = uid();
      expect(
        await f.commands.start(f.owner, {
          requestID: id,
          workspaceID: f.workspaceID,
          command: "printf hello",
          env: { SECRET: "hidden" },
        }),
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
      expect(await f.commands.read(f.owner, { commandID: id, stdout: 0, stderr: 0 })).toMatchObject(
        {
          state: "exited",
          exitCode: 0,
          stdout: "hello world",
          outputAvailable: true,
        },
      );
    }),
  30_000,
);

test(
  "terminal PTY open, input, resize, read, and close proxy cleanly",
  () =>
    withCommands(async (f) => {
      const id = uid();
      await f.commands.start(
        f.owner,
        { requestID: id, workspaceID: f.workspaceID, command: "bash", env: {} },
        "terminal",
      );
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
    withCommands(async (f) => {
      const id = uid();
      await expect(
        f.commands.start(f.guest, {
          requestID: uid(),
          workspaceID: f.workspaceID,
          command: "whoami",
          env: {},
        }),
      ).rejects.toThrow("Workspace not found");
      await f.commands.start(f.owner, {
        requestID: id,
        workspaceID: f.workspaceID,
        command: "sleep 5",
        env: {},
      });
      await expect(f.commands.status(f.guest, id)).rejects.toThrow("Workspace not found");
      await f.sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
      await expect(
        f.commands.start(f.owner, {
          requestID: uid(),
          workspaceID: f.workspaceID,
          command: "echo hi",
          env: {},
        }),
      ).rejects.toThrow("Start this Workspace explicitly");
    }),
  30_000,
);
