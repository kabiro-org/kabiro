import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { runtimeIdentity } from "#domain/runtime/identity";
import { utf8TextPage } from "#domain/workspace/text-page";
import type { RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { createWorkspaceContainerFiles } from "../../apps/kabiro/src/coding/workspace/container-files";
import { createWorkspaceSharing } from "../../apps/kabiro/src/coding/workspace/sharing";
import { createWorkspaceTransferRoutes } from "../../apps/kabiro/src/coding/workspace/transfer-routes";
import { startSubstrateFixtureWorkspace, substrateFixture } from "../fixtures/substrate";

type FileFixture = Awaited<ReturnType<typeof fileFixture>>;

const uid = () => crypto.randomUUID();
const sha256 = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");

async function fileFixture() {
  const fixture = await substrateFixture();
  const { database, userID: owner, projectID: project, workspaceID, attemptID, hub } = fixture;
  const sql = database.client;
  const guest = uid();
  await sql`INSERT INTO auth."user"(id,name,email) VALUES(${guest},'Files fixture',${`${guest}@kabiro.invalid`})`;
  await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${project},${guest},'developer',${owner})`;
  const runtime = await startSubstrateFixtureWorkspace(fixture);
  const actions: string[] = [];
  const published = new Map<string, Buffer>();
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
  let loseBegin = false;
  let loseCommit = false;
  let readReply: Record<string, unknown> | undefined;
  const parent = {
    data: { kind: "connector", role: "parent", attemptID, generation: 1 },
    close() {},
    send: () => 1,
  } as unknown as ServerWebSocket<RuntimeSocketData>;
  const child = {
    data: { kind: "connector", role: "child", attemptID, generation: 1 },
    close() {},
    send(value: string) {
      const request = JSON.parse(value) as { operationId: string; action: string; data: string };
      const input = JSON.parse(request.data);
      actions.push(request.action);
      let result: unknown;
      if (request.action === "file-context") {
        result = {
          workspaceFolder: "/workspaces/project/services/python",
          checkoutFolder: "/workspaces/project",
          userID: 1000,
        };
      } else if (request.action === "file-read") {
        const content = published.get(input.path) ?? Buffer.from("A€B");
        const version = sha256(content);
        if (input.version && input.version !== version)
          throw new Error("container file version changed");
        const page = utf8TextPage(content, input.offset, input.limit);
        const bytes = Buffer.from(page.content);
        result = readReply ?? {
          path: input.path,
          bytes: content.length,
          version,
          content: bytes.toString("base64"),
          offset: input.offset,
          nextOffset: input.offset + bytes.length,
          complete: page.nextOffset === null,
        };
      } else if (
        request.action === "file-upload-begin" ||
        request.action === "file-download-begin"
      ) {
        const content =
          request.action === "file-download-begin"
            ? (published.get(input.path) ?? Buffer.from("pinned-download"))
            : Buffer.alloc(0);
        native.set(input.id, {
          id: input.id,
          path: input.path,
          bytes: input.bytes ?? content.length,
          version: input.sha256 ?? sha256(content),
          nextOffset: 0,
          complete: false,
          content,
        });
        if (loseBegin) throw new Error("lost begin acknowledgement");
        const { content: _c, ...view } = native.get(input.id) ?? {};
        result = view;
      } else if (request.action === "file-release") {
        native.delete(input.id);
        result = { released: true };
      } else if (["file-mkdir", "file-delete", "file-rename"].includes(request.action)) {
        result = { path: input.path, bytes: 0, complete: true };
      } else {
        const transfer = native.get(input.id);
        if (!transfer) throw new Error("native transfer no longer exists");
        if (request.action === "file-upload-chunk") {
          const bytes = Buffer.from(input.content, "base64");
          if (input.offset === transfer.content.length)
            transfer.content = Buffer.concat([transfer.content, bytes]);
          else if (
            !transfer.content.subarray(input.offset, input.offset + bytes.length).equals(bytes)
          )
            throw new Error("repeated chunk has different input");
          transfer.nextOffset = transfer.content.length;
        }
        if (request.action === "file-upload-commit") {
          if (
            sha256(transfer.content) !== transfer.version ||
            transfer.bytes !== transfer.content.length
          )
            throw new Error("checksum mismatch");
          transfer.complete = true;
          published.set(transfer.path, Buffer.from(transfer.content));
          if (loseCommit) throw new Error("lost commit acknowledgement");
        }
        const { content, ...view } = transfer;
        result =
          request.action === "file-download-chunk"
            ? {
                ...view,
                offset: input.offset,
                nextOffset: Math.min(content.length, input.offset + input.limit),
                complete: input.offset + input.limit >= content.length,
                content: content
                  .subarray(input.offset, input.offset + input.limit)
                  .toString("base64"),
              }
            : view;
      }
      queueMicrotask(() =>
        hub.message(
          child,
          JSON.stringify({
            type: "operation-response",
            operationId: request.operationId,
            action: request.action,
            data: JSON.stringify(result),
          }),
        ),
      );
      return 1;
    },
  } as ServerWebSocket<RuntimeSocketData>;
  hub.open(parent);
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
  const files = createWorkspaceContainerFiles(database, hub, runtime, "files-fixture");
  const sharing = createWorkspaceSharing(database, () => {});
  return {
    database,
    sql,
    owner,
    guest,
    workspaceID,
    attemptID,
    files,
    sharing,
    actions,
    native,
    published,
    count: (action: string) => actions.filter((a) => a === action).length,
    setReadReply: (reply: Record<string, unknown> | undefined) => {
      readReply = reply;
    },
    loseBegin: () => {
      loseBegin = true;
    },
    loseCommit: () => {
      loseCommit = true;
    },
    async dispose() {
      await files.close();
      hub.revoke(attemptID);
      await fixture.dispose();
    },
  };
}

const run = (name: string, fn: (f: FileFixture) => Promise<void>) =>
  test(name, async () => {
    const f = await fileFixture();
    try {
      await fn(f);
    } finally {
      await f.dispose();
    }
  }, 30_000);

run(
  "container text pages reconstruct multibyte content, preserve byte cursors and reject changed versions",
  async (f) => {
    const input = { workspaceID: f.workspaceID, path: "/text", limit: 2 };
    const first = await f.files.read(f.owner, input);
    expect(first).toMatchObject({ content: "A", bytes: 5, nextOffset: 1 });
    const second = await f.files.read(f.owner, {
      ...input,
      offset: 1,
      limit: 3,
      version: first.version,
    });
    expect(second).toMatchObject({ content: "€", bytes: 5, nextOffset: 4, version: first.version });
    const last = await f.files.read(f.owner, {
      ...input,
      offset: 4,
      limit: 1,
      version: first.version,
    });
    expect(last).toMatchObject({
      content: "B",
      bytes: 5,
      nextOffset: null,
      version: first.version,
    });
    expect(first.content + second.content + last.content).toBe("A€B");
    expect(await f.files.read(f.owner, { ...input, offset: 5 })).toMatchObject({
      content: "",
      nextOffset: null,
      bytes: 5,
    });
    f.published.set("/empty", Buffer.alloc(0));
    expect(await f.files.read(f.owner, { ...input, path: "/empty" })).toMatchObject({
      content: "",
      nextOffset: null,
      bytes: 0,
    });
    for (const text of ["\ufeffA¢€😀B\ufeff", "\ufffd\x00é界🦊"]) {
      f.published.set(input.path, Buffer.from(text));
      for (const limit of [4, 5, 6, 7]) {
        let offset = 0;
        let content = "";
        const version = sha256(Buffer.from(text));
        for (;;) {
          const page = await f.files.read(f.owner, { ...input, offset, limit, version });
          const len = Buffer.byteLength(page.content);
          expect(len).toBeLessThanOrEqual(limit);
          expect(page.version).toBe(version);
          content += page.content;
          if (page.nextOffset === null) {
            expect(offset + len).toBe(page.bytes);
            break;
          }
          expect(page.nextOffset).toBe(offset + len);
          expect(page.nextOffset).toBeGreaterThan(offset);
          offset = page.nextOffset;
        }
        expect(content).toBe(text);
      }
    }
    f.published.set(input.path, Buffer.from("A€C"));
    await expect(
      f.files.read(f.owner, { ...input, offset: 4, limit: 1, version: first.version }),
    ).rejects.toMatchObject({ code: "conflict", message: "File changed between pages" });
  },
);

run(
  "container text paging refuses split offsets, insufficient budgets and invalid native text or cursors",
  async (f) => {
    const input = { workspaceID: f.workspaceID, path: "/text", limit: 2 };
    await expect(f.files.read(f.owner, { ...input, offset: 2, limit: 3 })).rejects.toMatchObject({
      code: "invalid",
      message: "UTF-8 text page offset must be a character boundary",
    });
    await expect(f.files.read(f.owner, { ...input, offset: 1 })).rejects.toMatchObject({
      code: "invalid",
      message: "UTF-8 text page limit cannot fit the next character; increase limit",
    });
    const native = {
      path: input.path,
      bytes: 5,
      version: sha256(Buffer.from("A€B")),
      content: Buffer.from([0x41, 0xe2]).toString("base64"),
      offset: 0,
      nextOffset: 2,
      complete: false,
    };
    f.setReadReply(native);
    await expect(f.files.read(f.owner, input)).rejects.toMatchObject({
      code: "invalid",
      message: "UTF-8 text page contains invalid encoding; use a binary file transfer",
    });
    for (const reply of [
      { ...native, content: Buffer.from("A").toString("base64"), nextOffset: 2 },
      { ...native, content: Buffer.from("A€").toString("base64"), nextOffset: 4 },
      { ...native, content: "", nextOffset: 0 },
      { ...native, content: Buffer.from("A").toString("base64"), nextOffset: 1, complete: true },
    ]) {
      f.setReadReply(reply);
      await expect(f.files.read(f.owner, input)).rejects.toMatchObject({
        code: "unavailable",
        message: "Container text page has an invalid byte window",
      });
    }
    f.setReadReply(undefined);
    f.published.set(input.path, Buffer.from([0x41, 0xe2, 0x82]));
    await expect(f.files.read(f.owner, input)).rejects.toMatchObject({ code: "invalid" });
  },
);

run(
  "container transfers retain exact intent, not file bytes, and never recreate uncertain uploads",
  async (f) => {
    const content = Buffer.from("private-file-bytes-must-not-be-in-history");
    const input = {
      requestID: uid(),
      workspaceID: f.workspaceID,
      path: "/workspaces/project/artifact",
      direction: "upload" as const,
      bytes: content.length,
      sha256: sha256(content),
    };
    f.loseBegin();
    await expect(f.files.begin(f.owner, input)).rejects.toThrow("lost begin");
    expect((await f.files.begin(f.owner, input)).state).toBe("active");
    expect(f.count("file-upload-begin")).toBe(1);
    await f.files.upload(f.owner, input.requestID, 0, content);
    f.loseCommit();
    await expect(f.files.commit(f.owner, input.requestID)).rejects.toThrow("lost commit");
    expect((await f.files.commit(f.owner, input.requestID)).state).toBe("committed");
    expect((await f.files.commit(f.owner, input.requestID)).state).toBe("committed");
    expect(f.count("file-upload-commit")).toBe(1);
    await expect(f.files.begin(f.owner, { ...input, path: "/another-path" })).rejects.toThrow(
      "different input",
    );
    const [retained] = await f.sql<{ value: string }[]>`
    SELECT row_to_json(transfer)::text AS value FROM kabiro.operation transfer WHERE id=${input.requestID} AND kind='workspace.file_transfer'`;
    expect(retained?.value).not.toContain(content.toString());
    await f.files.release(f.owner, input.requestID);
    expect((await f.files.begin(f.owner, input)).state).toBe("released");
    expect(f.count("file-upload-begin")).toBe(1);
  },
);

run("a lost native handle never turns an existing transfer into a new write", async (f) => {
  const input = {
    requestID: uid(),
    workspaceID: f.workspaceID,
    path: "/artifact",
    direction: "upload" as const,
    bytes: 0,
    sha256: sha256(Buffer.alloc(0)),
  };
  await f.files.begin(f.owner, input);
  f.loseCommit();
  await expect(f.files.commit(f.owner, input.requestID)).rejects.toThrow("lost commit");
  f.native.clear();
  expect((await f.files.commit(f.owner, input.requestID)).state).toBe("uncertain");
  expect((await f.files.begin(f.owner, input)).state).toBe("uncertain");
  expect(f.count("file-upload-begin")).toBe(1);
  expect(f.count("file-upload-commit")).toBe(1);
});

run(
  "large files use bounded chunks and verify the assembled download without retaining bytes",
  async (f) => {
    const content = Buffer.alloc((3 << 20) + 17);
    for (let i = 0; i < content.length; i++) content[i] = i % 251;
    const upload = await f.files.begin(f.owner, {
      requestID: uid(),
      workspaceID: f.workspaceID,
      path: "/workspaces/project/large.bin",
      direction: "upload",
      bytes: content.length,
      sha256: sha256(content),
    });
    for (let offset = 0; offset < content.length; offset += upload.chunkBytes)
      await f.files.upload(
        f.owner,
        upload.transferID,
        offset,
        content.subarray(offset, offset + upload.chunkBytes),
      );
    expect((await f.files.commit(f.owner, upload.transferID)).state).toBe("committed");
    await f.files.release(f.owner, upload.transferID);
    const download = await f.files.begin(f.owner, {
      requestID: uid(),
      workspaceID: f.workspaceID,
      path: upload.path,
      direction: "download",
    });
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const chunk = await f.files.download(f.owner, download.transferID, offset);
      expect(chunk.content.length).toBeLessThanOrEqual(download.chunkBytes);
      chunks.push(chunk.content);
      offset = chunk.nextOffset;
      if (chunk.complete) break;
    }
    expect(sha256(Buffer.concat(chunks))).toBe(download.sha256 ?? "");
    expect(Buffer.concat(chunks).equals(content)).toBe(true);
    const [retained] = await f.sql<{ bytes: number }[]>`
    SELECT max(octet_length(result::text))::int AS bytes FROM kabiro.operation WHERE kind='workspace.file_transfer'`;
    expect(retained?.bytes ?? Infinity).toBeLessThan(1024);
    await f.sql`UPDATE kabiro.operation SET lease_expires_at=now()-interval '1 second' WHERE id=${download.transferID} AND kind='workspace.file_transfer'`;
    await expect(f.files.download(f.owner, download.transferID, 0)).rejects.toThrow("expired");
  },
);

run(
  "container access rechecks sharing, preserves actor ownership and refuses explicit Stop",
  async (f) => {
    const share = (permission: "observe" | "collaborate" | null, expectedVersion: number) =>
      f.sharing.decide(f.owner, {
        commandID: uid(),
        workspaceID: f.workspaceID,
        userID: f.guest,
        permission,
        expectedVersion,
      });
    await share("observe", 0);
    await expect(f.files.context(f.guest, f.workspaceID)).rejects.toThrow("observation only");
    await expect(
      f.files.read(f.guest, { workspaceID: f.workspaceID, path: "/text", limit: 4 }),
    ).rejects.toThrow("observation only");
    await share("collaborate", 1);
    expect(await f.files.context(f.guest, f.workspaceID)).toEqual({
      workspaceFolder: "/workspaces/project/services/python",
      checkoutFolder: "/workspaces/project",
      userID: 1000,
    });
    expect(
      (await f.files.read(f.guest, { workspaceID: f.workspaceID, path: "/text", limit: 4 }))
        .content,
    ).toBe("A€");
    const download = await f.files.begin(f.guest, {
      requestID: uid(),
      workspaceID: f.workspaceID,
      path: "/artifact",
      direction: "download",
    });
    await expect(f.files.download(f.owner, download.transferID, 0)).rejects.toThrow("not found");
    expect((await f.files.download(f.guest, download.transferID, 0)).content.toString()).toBe(
      "pinned-download",
    );
    await share(null, 2);
    await expect(f.files.download(f.guest, download.transferID, 0)).rejects.toThrow(
      "Workspace not found",
    );
    await expect(
      f.files.read(f.guest, { workspaceID: f.workspaceID, path: "/text", limit: 4 }),
    ).rejects.toThrow("Workspace not found");
    expect(
      (
        await f.sql<
          { state: string }[]
        >`SELECT state FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`
      )[0]?.state,
    ).toBe("ready");
    await f.sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
    const count = f.actions.length;
    await expect(f.files.context(f.owner, f.workspaceID)).rejects.toThrow(
      "Start this Workspace explicitly",
    );
    await expect(
      f.files.read(f.owner, { workspaceID: f.workspaceID, path: "/text", limit: 4 }),
    ).rejects.toThrow("Start this Workspace explicitly");
    expect(f.actions).toHaveLength(count);
  },
);

run(
  "HTTP file chunks require header authentication and current scope without credentials in the URL",
  async (f) => {
    const base = "http://kabiro.invalid";
    const route = createWorkspaceTransferRoutes({
      origin: base,
      files: f.files,
      identity: {
        async mcpSession(req) {
          const token = req.headers.get("authorization");
          if (!token) throw new Error("No bearer token");
          return {
            userID: f.owner,
            sessionID: uid(),
            clientID: "owned-client",
            scopes: token === "Bearer read-only" ? ["kabiro:read"] : ["kabiro:read", "kabiro:work"],
          };
        },
      },
    });
    const download = await f.files.begin(f.owner, {
      requestID: uid(),
      workspaceID: f.workspaceID,
      path: "/artifact",
      direction: "download",
    });
    const url = `${base}/api/workspace-transfers/${download.transferID}`;
    for (const [req, status] of [
      [new Request(url), 401],
      [new Request(`${url}?token=ignored`), 401],
      [new Request(url, { headers: { authorization: "Bearer read-only" } }), 403],
      [
        new Request(url, {
          headers: { authorization: "Bearer owned", origin: "https://foreign.invalid" },
        }),
        403,
      ],
      [new Request(`${url}?limit=999999`, { headers: { authorization: "Bearer owned" } }), 400],
    ] as const) {
      expect((await route(req)).status).toBe(status);
    }
    const response = await route(
      new Request(`${url}?offset=0&limit=6`, { headers: { authorization: "Bearer owned" } }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-kabiro-sha256")).toBe(download.sha256);
    expect(response.headers.get("x-kabiro-next-offset")).toBe("6");
    expect(await response.text()).toBe("pinned");
  },
);

run(
  "file mutation IDs do not replay and an old transfer cannot wake replacement compute",
  async (f) => {
    const mutation = {
      requestID: uid(),
      workspaceID: f.workspaceID,
      path: "/old-file",
      action: "delete" as const,
    };
    const first = await f.files.mutate(f.owner, mutation);
    expect(await f.files.mutate(f.owner, mutation)).toEqual(first);
    expect(f.count("file-delete")).toBe(1);
    await expect(f.files.mutate(f.owner, { ...mutation, path: "/another-file" })).rejects.toThrow(
      "different input",
    );
    const download = await f.files.begin(f.owner, {
      requestID: uid(),
      workspaceID: f.workspaceID,
      path: "/artifact",
      direction: "download",
    });
    await f.sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
    const successorID = runtimeIdentity(f.workspaceID, 2).attemptID;
    await f.sql.begin(async (tx) => {
      await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,
      created_by,atespace,meta)
      SELECT ${successorID},project_id,workspace_id,2,revision,'create-intended',created_by,
        ${`fa-${successorID.replaceAll("-", "")}`},
        jsonb_build_object(
          'parentConnectorTokenHash','replacement-parent',
          'createIntendedAt',now()::text,
          'actorName',${`runtime-${successorID.replaceAll("-", "")}`}::text,
          'bindingIntent','{}'::jsonb
        )
      FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
      await tx`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${successorID}`;
    });
    const before = f.actions.length;
    await expect(f.files.download(f.owner, download.transferID, 0)).rejects.toThrow(
      "cannot wake replacement compute",
    );
    expect(f.actions).toHaveLength(before);
  },
);
