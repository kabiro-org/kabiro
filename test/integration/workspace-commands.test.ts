import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ServerWebSocket } from "bun";
import { decodeUTF8Text } from "#domain/workspace";
import type { RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { createWorkspaceCommands } from "../../apps/kabiro/src/coding/workspace/commands";
import { createWorkspaceContainerFiles } from "../../apps/kabiro/src/coding/workspace/container-files";
import {
  createDeveloperIDERuntime,
  type createWorkspaceLifecycle,
} from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createWorkspaceTransferRoutes } from "../../apps/kabiro/src/coding/workspace/transfer-routes";
import { createExternalKabiroMCP } from "../../apps/kabiro/src/integrations/mcp/external";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import {
  recordUncreatedWorkspaceAttempt,
  startSubstrateFixtureWorkspace,
  substrateFixture,
} from "../fixtures/substrate";

type Runtimes = Parameters<typeof createWorkspaceLifecycle>[1];

const uid = () => crypto.randomUUID();
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function seedGuestDeveloper(
  sql: Awaited<ReturnType<typeof substrateFixture>>["database"]["client"],
  projectID: string,
  ownerID: string,
  name: string,
) {
  const guest = uid();
  await sql`INSERT INTO auth."user"(id,name,email) VALUES(${guest},${name},${`${guest}@kabiro.invalid`})`;
  await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${guest},'developer',${ownerID})`;
  return guest;
}

async function openConnectorWorkspace(
  guestName: string,
  handleAction: (action: string, input: Record<string, unknown>) => unknown,
) {
  const fixture = await substrateFixture();
  const { database, userID: owner, projectID, workspaceID, attemptID, hub } = fixture;
  const sql = database.client;
  const guest = await seedGuestDeveloper(sql, projectID, owner, guestName);
  const runtime = await startSubstrateFixtureWorkspace(fixture);

  const ws = (role: "parent" | "child", send: (v: string) => number) =>
    ({
      data: { kind: "connector", role, attemptID, generation: 1 },
      close() {},
      send,
    }) as unknown as ServerWebSocket<RuntimeSocketData>;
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

async function setupContainerFiles() {
  const published = new Map<string, Buffer>([["/text", Buffer.from("A€B")]]);
  const native = new Map<
    string,
    {
      id: string;
      path: string;
      bytes: number;
      version: string;
      nextOffset: number;
      complete: boolean;
      content: Buffer;
    }
  >();
  const base = await openConnectorWorkspace("Files guest", (action, input) => {
    if (action === "file-context")
      return {
        workspaceFolder: "/workspaces/project",
        checkoutFolder: "/workspaces/project",
        userID: 1000,
      };
    if (action === "file-list")
      return {
        entries: [{ path: "/text", bytes: 5, directory: false, complete: true }],
        nextOffset: null,
      };
    if (["file-mkdir", "file-delete", "file-rename"].includes(action))
      return { path: input["path"], bytes: 0, complete: true };
    if (action === "file-read") {
      const content = published.get(String(input["path"])) ?? Buffer.alloc(0);
      const version = sha256(content);
      if (input["version"] && input["version"] !== version)
        throw new Error("container file version changed");
      const [offset, limit] = [Number(input["offset"]), Number(input["limit"])];
      let end = Math.min(offset + limit, content.length);
      while (end > offset && end < content.length && ((content[end] ?? 0) & 0xc0) === 0x80) end--;
      const bytes = content.subarray(offset, end);
      decodeUTF8Text(bytes);
      return {
        path: input["path"],
        bytes: content.length,
        version,
        content: bytes.toString("base64"),
        offset,
        nextOffset: offset + bytes.length,
        complete: end >= content.length,
      };
    }
    if (action === "file-upload-begin" || action === "file-download-begin") {
      const content =
        action === "file-download-begin"
          ? (published.get(String(input["path"])) ?? Buffer.from("pinned"))
          : Buffer.alloc(0);
      const entry = {
        id: String(input["id"]),
        path: String(input["path"]),
        bytes: Number(input["bytes"] ?? content.length),
        version: String(input["sha256"] ?? sha256(content)),
        nextOffset: 0,
        complete: false,
        content,
      };
      native.set(entry.id, entry);
      const { content: _c, ...view } = entry;
      return view;
    }
    if (action === "file-release") {
      native.delete(String(input["id"]));
      return { released: true };
    }
    const tr = native.get(String(input["id"]));
    if (!tr) throw new Error("native transfer missing");
    if (action === "file-upload-chunk") {
      tr.content = Buffer.concat([tr.content, Buffer.from(String(input["content"]), "base64")]);
      tr.nextOffset = tr.content.length;
    }
    if (action === "file-upload-commit") {
      tr.complete = true;
      published.set(tr.path, Buffer.from(tr.content));
    }
    const { content, ...view } = tr;
    if (action !== "file-download-chunk") return view;
    const [offset, limit] = [Number(input["offset"]), Number(input["limit"])];
    return {
      ...view,
      offset,
      nextOffset: Math.min(content.length, offset + limit),
      complete: offset + limit >= content.length,
      content: content.subarray(offset, offset + limit).toString("base64"),
    };
  });

  const files = createWorkspaceContainerFiles(base.database, base.hub, base.runtime);
  return {
    ...base,
    files,
    published,
    async dispose() {
      await files.close();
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

          const guest = await seedGuestDeveloper(f.sql, f.projectID, f.userID, "Pause guest");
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

describe("Workspace container files", () => {
  test(
    "context, UTF-8 paged reads, list, and mutations proxy with version safety",
    () =>
      withOwnedResource(setupContainerFiles, async (f) => {
        expect(await f.files.context(f.owner, f.workspaceID)).toMatchObject({
          workspaceFolder: "/workspaces/project",
          userID: 1000,
        });
        const first = await f.files.read(f.owner, {
          workspaceID: f.workspaceID,
          path: "/text",
          limit: 2,
        });
        expect(first).toMatchObject({ content: "A", bytes: 5, nextOffset: 1 });
        const nextRead = {
          workspaceID: f.workspaceID,
          path: "/text",
          offset: 1,
          limit: 4,
          version: first.version,
        };
        expect(await f.files.read(f.owner, nextRead)).toMatchObject({
          content: "€B",
          nextOffset: null,
        });
        f.published.set("/text", Buffer.from("A€C"));
        await expect(f.files.read(f.owner, nextRead)).rejects.toMatchObject({ code: "conflict" });
        expect(
          (await f.files.list(f.owner, { workspaceID: f.workspaceID, path: "/" })).entries,
        ).toHaveLength(1);
        expect(
          await f.files.mutate(f.owner, {
            requestID: uid(),
            workspaceID: f.workspaceID,
            path: "/dir",
            action: "mkdir",
          }),
        ).toMatchObject({ path: "/dir", complete: true });
      }),
    30_000,
  );

  test(
    "chunked upload, commit, download, release, and HTTP transfer route work end-to-end",
    () =>
      withOwnedResource(setupContainerFiles, async (f) => {
        const content = Buffer.alloc((1 << 20) + 17, 42);
        const up = await f.files.begin(f.owner, {
          requestID: uid(),
          workspaceID: f.workspaceID,
          path: "/workspaces/project/bin.dat",
          direction: "upload",
          bytes: content.length,
          sha256: sha256(content),
        });
        for (let off = 0; off < content.length; off += up.chunkBytes)
          await f.files.upload(
            f.owner,
            up.transferID,
            off,
            content.subarray(off, off + up.chunkBytes),
          );
        expect((await f.files.commit(f.owner, up.transferID)).state).toBe("committed");
        expect((await f.files.release(f.owner, up.transferID)).state).toBe("released");

        const dl = await f.files.begin(f.owner, {
          requestID: uid(),
          workspaceID: f.workspaceID,
          path: up.path,
          direction: "download",
        });
        const chunks: Buffer[] = [];
        for (let off = 0; ; ) {
          const chunk = await f.files.download(f.owner, dl.transferID, off);
          chunks.push(chunk.content);
          off = chunk.nextOffset;
          if (chunk.complete) break;
        }
        expect(Buffer.concat(chunks).equals(content)).toBe(true);

        const base = "http://kabiro.invalid";
        const route = createWorkspaceTransferRoutes({
          origin: base,
          files: f.files,
          identity: {
            async mcpSession(req) {
              const auth = req.headers.get("authorization");
              if (!auth) throw new Error("No bearer");
              return {
                userID: f.owner,
                sessionID: uid(),
                clientID: "c",
                scopes: auth === "Bearer ro" ? ["kabiro:read"] : ["kabiro:read", "kabiro:work"],
              };
            },
          },
        });
        const url = `${base}/api/workspace-transfers/${dl.transferID}`;
        expect((await route(new Request(url))).status).toBe(401);
        expect(
          (await route(new Request(url, { headers: { authorization: "Bearer ro" } }))).status,
        ).toBe(403);
        const ok = await route(
          new Request(`${url}?offset=0&limit=6`, { headers: { authorization: "Bearer ok" } }),
        );
        expect([ok.status, ok.headers.get("x-kabiro-next-offset")]).toEqual([200, "6"]);
      }),
    30_000,
  );

  test(
    "personal workspace enforces ownership and refuses stopped compute",
    () =>
      withOwnedResource(setupContainerFiles, async (f) => {
        await expect(f.files.context(f.guest, f.workspaceID)).rejects.toThrow(
          "Workspace not found",
        );
        const dl = await f.files.begin(f.owner, {
          requestID: uid(),
          workspaceID: f.workspaceID,
          path: "/text",
          direction: "download",
        });
        await expect(f.files.download(f.guest, dl.transferID, 0)).rejects.toThrow("not found");
        await f.sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
        await expect(f.files.context(f.owner, f.workspaceID)).rejects.toThrow(
          "Start this Workspace explicitly",
        );
      }),
    30_000,
  );
});
