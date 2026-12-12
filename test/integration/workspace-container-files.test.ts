import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { utf8TextPage } from "#domain/workspace";
import type { RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { createWorkspaceContainerFiles } from "../../apps/kabiro/src/coding/workspace/container-files";
import { createWorkspaceTransferRoutes } from "../../apps/kabiro/src/coding/workspace/transfer-routes";
import { startSubstrateFixtureWorkspace, substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function withFiles(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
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
  await sql`INSERT INTO auth."user"(id,name,email) VALUES(${guest},'Files guest',${`${guest}@kabiro.invalid`})`;
  await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${guest},'developer',${owner})`;
  const runtime = await startSubstrateFixtureWorkspace(fixture);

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

  function handleAction(action: string, input: Record<string, unknown>): unknown {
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
      const offset = Number(input["offset"]);
      const page = utf8TextPage(content, offset, Number(input["limit"]));
      const bytes = Buffer.from(page.content);
      return {
        path: input["path"],
        bytes: content.length,
        version,
        content: bytes.toString("base64"),
        offset,
        nextOffset: offset + bytes.length,
        complete: page.nextOffset === null,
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
    const offset = Number(input["offset"]);
    const limit = Number(input["limit"]);
    return {
      ...view,
      offset,
      nextOffset: Math.min(content.length, offset + limit),
      complete: offset + limit >= content.length,
      content: content.subarray(offset, offset + limit).toString("base64"),
    };
  }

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
  const files = createWorkspaceContainerFiles(database, hub, runtime);
  return {
    sql,
    owner,
    guest,
    workspaceID,
    attemptID,
    files,
    published,
    async dispose() {
      await files.close();
      hub.revoke(attemptID);
      await fixture.dispose();
    },
  };
}

test(
  "context, UTF-8 paged reads, list, and mutations proxy with version safety",
  () =>
    withFiles(async (f) => {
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
      expect(
        await f.files.read(f.owner, {
          workspaceID: f.workspaceID,
          path: "/text",
          offset: 1,
          limit: 4,
          version: first.version,
        }),
      ).toMatchObject({ content: "€B", nextOffset: null });
      f.published.set("/text", Buffer.from("A€C"));
      await expect(
        f.files.read(f.owner, {
          workspaceID: f.workspaceID,
          path: "/text",
          offset: 1,
          limit: 4,
          version: first.version,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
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
    withFiles(async (f) => {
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
      expect(ok.status).toBe(200);
      expect(ok.headers.get("x-kabiro-next-offset")).toBe("6");
    }),
  30_000,
);

test(
  "personal workspace enforces ownership and refuses stopped compute",
  () =>
    withFiles(async (f) => {
      await expect(f.files.context(f.guest, f.workspaceID)).rejects.toThrow("Workspace not found");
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
