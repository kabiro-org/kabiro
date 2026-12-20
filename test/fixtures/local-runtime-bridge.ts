import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeConnectorTokens } from "#domain/runtime";
import {
  decodeBinarySocketFrame,
  encodeBinarySocketFrame,
} from "#runtime-kubernetes/frame-transport";

export const LOCAL_RUNTIME_BRIDGE_PATH = fileURLToPath(import.meta.url);

const HUB_PROTOCOL = "kabiro-runtime-connector-v1";
const WS_MSG_OPCODE = 0x02;
const [rawKabiroBase, rawWorkRoot, rawSigningSecret, seedRepo] = process.argv.slice(2);
const kabiroBase: string = rawKabiroBase ?? "";
const workRoot: string = rawWorkRoot ?? "";
const signingSecret: string = rawSigningSecret ?? "";

type ResourceMeta = {
  name: string;
  uid: string;
  version: string;
  createTime: string;
  atespace?: string;
};
type TemplateInfo = {
  meta: ResourceMeta;
  projectId: string;
  bootstrapToken: string;
};
type ActorInfo = {
  meta: ResourceMeta;
  templateKey: string;
  state: string;
  attemptId?: string;
  sockets: WebSocket[];
  dir?: string;
};

const atespaces = new Map<string, { metadata: ResourceMeta }>();
const templates = new Map<string, TemplateInfo>();
const actors = new Map<string, ActorInfo>();
const keyOf = (ref: { atespace?: string; name?: string } | undefined) =>
  `${ref?.atespace ?? ""}/${ref?.name ?? ""}`;

const sha256Hex = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function writeFrame(frame: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function sendHttpResponse(
  ws: WebSocket,
  streamId: string,
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string[]> = { "content-type": ["application/json"] },
  end = true,
) {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  ws.send(JSON.stringify({ type: "http-response", streamId, status, headers }));
  if (bytes.byteLength > 0) {
    for (let i = 0; i < bytes.byteLength; i += 32_768) {
      ws.send(
        JSON.stringify({
          type: "stream-data",
          streamId,
          data: bytes.subarray(i, i + 32_768).toString("base64"),
        }),
      );
    }
  }
  if (end) ws.send(JSON.stringify({ type: "stream-end", streamId }));
}

function safePath(root: string, rel = ""): string | null {
  const cleaned = rel.replace(/^\/+/, "");
  const full = resolve(root, cleaned);
  if (full !== root && !full.startsWith(`${root}/`)) return null;
  if (cleaned.split("/").some((p) => p === ".git" || p === "..")) return null;
  return full;
}

async function runGit(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      GIT_AUTHOR_NAME: "Kabiro E2E",
      GIT_AUTHOR_EMAIL: "e2e@kabiro.test",
      GIT_COMMITTER_NAME: "Kabiro E2E",
      GIT_COMMITTER_EMAIL: "e2e@kabiro.test",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function initWorktree(dir: string) {
  await mkdir(dir, { recursive: true });
  if (seedRepo) {
    const cloned = await runGit(dirname(dir), ["clone", seedRepo, dir]);
    if (cloned.code === 0) return;
  }
  await runGit(dir, ["init", "-b", "main"]);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "README.md"), "# Kabiro Workspace\n\nLive Static Theia E2E fixture.\n");
  await writeFile(join(dir, "src/app.ts"), 'export const greeting = "Hello from Static Theia";\n');
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "workspace-e2e", private: true }, null, 2),
  );
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "Initial workspace commit"]);
}

async function listAllFiles(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listAllFiles(root, full)));
    else if (entry.isFile()) out.push(relative(root, full).replaceAll("\\", "/"));
  }
  return out.sort();
}

async function toWireStat(full: string) {
  const info = await stat(full);
  return {
    kind: info.isDirectory() ? ("directory" as const) : ("file" as const),
    size: info.size,
    mtime: Math.trunc(info.mtimeMs),
    ctime: Math.trunc(info.ctimeMs),
  };
}

function decodeBinaryStreamData(raw: Uint8Array): { streamId: string; payload: Uint8Array } | null {
  if (raw.byteLength < 2 || raw[0] !== 0x01) return null;
  const idLen = raw[1] ?? 0;
  if (idLen === 0 || 2 + idLen > raw.byteLength) return null;
  const streamId = new TextDecoder().decode(raw.subarray(2, 2 + idLen));
  return { streamId, payload: raw.subarray(2 + idLen) };
}

function headerValue(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return v;
  }
  return "";
}

async function handleSourceHttp(
  ws: WebSocket,
  streamId: string,
  path: string,
  rawBody: Uint8Array,
  headers: Record<string, string> | undefined,
  dir: string,
) {
  const op = path.split("?")[0]?.split("/").filter(Boolean).at(-1) ?? "";
  if (op === "events") {
    sendHttpResponse(
      ws,
      streamId,
      200,
      ": ready\n\n",
      { "content-type": ["text/event-stream"], "cache-control": ["no-store"] },
      false,
    );
    return;
  }
  if (op === "read" || op === "write") {
    let rel: string;
    try {
      rel = decodeURIComponent(headerValue(headers, "x-kabiro-source-path"));
    } catch {
      return sendHttpResponse(ws, streamId, 400, JSON.stringify({ error: "Invalid source path" }));
    }
    const full = safePath(dir, rel);
    if (!full)
      return sendHttpResponse(ws, streamId, 403, JSON.stringify({ error: "Forbidden path" }));
    try {
      if (op === "read") {
        const bytes = await readFile(full);
        const st = await toWireStat(full);
        const version = sha256Hex(bytes);
        const etag = `"${version}"`;
        const inm = headerValue(headers, "if-none-match");
        const respHeaders: Record<string, string[]> = {
          "cache-control": ["private, no-cache"],
          etag: [etag],
          "x-kabiro-source-version": [version],
          "x-kabiro-source-size": [String(st.size)],
          "x-kabiro-source-mtime": [String(st.mtime)],
          "x-kabiro-source-ctime": [String(st.ctime)],
        };
        if (
          inm?.split(",").some((p) => {
            const t = p.trim().replace(/^W\//, "");
            return t === "*" || t === etag;
          })
        ) {
          return sendHttpResponse(ws, streamId, 304, new Uint8Array(0), respHeaders);
        }
        respHeaders["content-type"] = ["application/octet-stream"];
        respHeaders["content-length"] = [String(bytes.byteLength)];
        return sendHttpResponse(ws, streamId, 200, bytes, respHeaders);
      }
      const expected = headerValue(headers, "x-kabiro-source-version");
      const existing = await readFile(full).catch(() => null);
      if (existing && expected && sha256Hex(existing) !== expected) {
        return sendHttpResponse(
          ws,
          streamId,
          409,
          JSON.stringify({ error: "Source changed. Reload before saving." }),
        );
      }
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, rawBody);
      const st = await toWireStat(full);
      return sendHttpResponse(
        ws,
        streamId,
        200,
        JSON.stringify({ ...st, version: sha256Hex(rawBody) }),
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const status = code === "ENOENT" ? 404 : code === "EACCES" ? 403 : 500;
      return sendHttpResponse(
        ws,
        streamId,
        status,
        JSON.stringify({ error: err instanceof Error ? err.message : "Source error" }),
      );
    }
  }
  let payload: Record<string, unknown> = {};
  try {
    const raw = Buffer.from(rawBody).toString("utf8");
    if (raw.trim()) payload = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return sendHttpResponse(ws, streamId, 400, JSON.stringify({ error: "Invalid JSON" }));
  }
  const rel = typeof payload["path"] === "string" ? payload["path"] : "";
  const full = safePath(dir, rel);
  if (!full)
    return sendHttpResponse(ws, streamId, 403, JSON.stringify({ error: "Forbidden path" }));

  try {
    if (op === "stat") {
      return sendHttpResponse(ws, streamId, 200, JSON.stringify(await toWireStat(full)));
    }
    if (op === "list") {
      const entries = await readdir(full, { withFileTypes: true });
      const items = [];
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        items.push({ name: entry.name, ...(await toWireStat(join(full, entry.name))) });
      }
      items.sort((a, b) => a.name.localeCompare(b.name));
      return sendHttpResponse(ws, streamId, 200, JSON.stringify(items));
    }
    if (op === "files") {
      return sendHttpResponse(
        ws,
        streamId,
        200,
        JSON.stringify({ files: await listAllFiles(dir) }),
      );
    }
    if (op === "mkdir") {
      await mkdir(full, { recursive: true });
      return sendHttpResponse(ws, streamId, 200, JSON.stringify(await toWireStat(full)));
    }
    if (op === "rename") {
      const to = safePath(dir, String(payload["to"] ?? ""));
      if (!to)
        return sendHttpResponse(ws, streamId, 403, JSON.stringify({ error: "Forbidden path" }));
      await mkdir(dirname(to), { recursive: true });
      await rename(full, to);
      return sendHttpResponse(ws, streamId, 200, JSON.stringify({ ok: true }));
    }
    if (op === "delete") {
      await rm(full, { recursive: Boolean(payload["recursive"]), force: true });
      return sendHttpResponse(ws, streamId, 200, JSON.stringify({ ok: true }));
    }
    if (op === "search") {
      const q = String(payload["query"] ?? "").toLowerCase();
      const results: Array<{ path: string; matches: unknown[] }> = [];
      if (q) {
        for (const filePath of await listAllFiles(dir)) {
          const text = await readFile(join(dir, filePath), "utf8").catch(() => "");
          const lines = text.split("\n");
          const matches = [];
          for (let i = 0; i < lines.length; i++) {
            const idx = (lines[i] ?? "").toLowerCase().indexOf(q);
            if (idx >= 0) {
              matches.push({
                line: i + 1,
                character: idx + 1,
                length: q.length,
                lineText: lines[i] ?? "",
              });
            }
          }
          if (matches.length) results.push({ path: filePath, matches });
        }
      }
      return sendHttpResponse(ws, streamId, 200, JSON.stringify({ results, truncated: false }));
    }
    return sendHttpResponse(ws, streamId, 404, JSON.stringify({ error: `Unknown op ${op}` }));
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code;
    const status = code === "ENOENT" ? 404 : code === "EEXIST" ? 409 : 500;
    return sendHttpResponse(
      ws,
      streamId,
      status,
      JSON.stringify({ error: cause instanceof Error ? cause.message : "Source failed" }),
    );
  }
}

async function handleWorkspaceGit(dir: string, rawData: string) {
  const input = JSON.parse(rawData || "{}") as Record<string, unknown>;
  const action = String(input["action"] ?? "status");
  if (action === "diff") {
    const target = typeof input["path"] === "string" ? input["path"] : "";
    const args =
      input["scope"] === "staged" ? ["diff", "--cached", "--", target] : ["diff", "--", target];
    const res = await runGit(dir, args);
    return JSON.stringify({ diff: res.stdout });
  }
  if (action === "show") {
    const ref = typeof input["ref"] === "string" && input["ref"] ? input["ref"] : "HEAD";
    const target = typeof input["path"] === "string" ? input["path"] : "";
    const res = await runGit(dir, ["show", `${ref}:${target}`]);
    return JSON.stringify({ content: res.code === 0 ? res.stdout : "" });
  }
  if (action === "stage" && typeof input["path"] === "string") {
    await runGit(dir, ["add", "--", input["path"]]);
  } else if (action === "unstage" && typeof input["path"] === "string") {
    await runGit(dir, ["reset", "HEAD", "--", input["path"]]);
  } else if (action === "discard" && typeof input["path"] === "string") {
    await runGit(dir, ["checkout", "--", input["path"]]);
  } else if (action === "commit") {
    await runGit(dir, ["add", "-A"]);
    await runGit(dir, ["commit", "-m", String(input["message"] || "Workspace commit")]);
  }
  const [headRes, branchRes, statusRes, logRes] = await Promise.all([
    runGit(dir, ["rev-parse", "HEAD"]),
    runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(dir, ["status", "--porcelain=v1", "-uall"]),
    runGit(dir, ["log", "-n", "10", "--format=%H%x1f%s%x1f%an%x1f%cr"]),
  ]);
  const files = statusRes.stdout
    .split("\n")
    .filter((l) => l.length >= 4)
    .map((l) => ({ status: l.slice(0, 2), path: l.slice(3).trim() }));
  const commits = logRes.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", subject = "", author = "", relativeDate = ""] = line.split("\x1f");
      return { sha, subject, author, relativeDate };
    });
  return JSON.stringify({
    head: headRes.stdout.trim() || "0".repeat(40),
    branch: branchRes.stdout.trim() || "main",
    files,
    branches: [branchRes.stdout.trim() || "main"],
    commits,
    stashes: [],
  });
}

async function connectActor(actor: ActorInfo) {
  const tpl = templates.get(actor.templateKey);
  if (!tpl) return;
  let boot: { attemptId: string; generation: number; parentToken: string } | null = null;
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${kabiroBase}/internal/runtime-bootstrap`, {
      headers: {
        authorization: `Bearer ${tpl.bootstrapToken}`,
        "X-Kabiro-Project-ID": tpl.projectId,
        "X-Kabiro-Runtime-Actor-UID": actor.meta.uid,
      },
    }).catch(() => null);
    if (res?.ok) {
      boot = (await res.json()) as { attemptId: string; generation: number; parentToken: string };
      break;
    }
    await Bun.sleep(50);
  }
  if (!boot) return;
  actor.attemptId = boot.attemptId;
  const dir = join(workRoot, boot.attemptId);
  actor.dir = dir;
  await initWorktree(dir);

  const tokens = runtimeConnectorTokens(signingSecret, boot.attemptId, boot.generation);
  const wsURL = `${kabiroBase.replace(/^http/, "ws")}/internal/runtime-connect`;
  const openSocket = (role: "parent" | "child", token: string) => {
    const ws = new WebSocket(wsURL, {
      protocols: [HUB_PROTOCOL],
      headers: {
        authorization: `Bearer ${token}`,
        "x-kabiro-connector-role": role,
        "x-kabiro-runtime-attempt": boot.attemptId,
        "x-kabiro-runtime-generation": String(boot.generation),
        "x-kabiro-runtime-actor-uid": actor.meta.uid,
      },
    } as never);
    actor.sockets.push(ws);
    return ws;
  };

  const parent = openSocket("parent", boot.parentToken);
  const child = openSocket("child", tokens.child);
  const termBuffers = new Map<string, string>();

  parent.addEventListener("open", () => {
    parent.send(
      JSON.stringify({
        type: "hello",
        role: "parent",
        channels: [{ name: "source", kind: "source" }],
      }),
    );
  });
  const pendingBodies = new Map<
    string,
    { path: string; headers: Record<string, string> | undefined; chunks: Uint8Array[] }
  >();
  parent.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") {
      const raw =
        ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : ArrayBuffer.isView(ev.data)
            ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
            : null;
      const frame = raw ? decodeBinaryStreamData(raw) : null;
      if (frame) pendingBodies.get(frame.streamId)?.chunks.push(frame.payload);
      return;
    }
    const msg = JSON.parse(ev.data) as Record<string, unknown>;
    if (msg["type"] === "http-request" && msg["channel"] === "source") {
      const streamId = String(msg["streamId"]);
      const reqPath = String(msg["path"] ?? "");
      const reqHeaders =
        msg["headers"] && typeof msg["headers"] === "object"
          ? (msg["headers"] as Record<string, string>)
          : undefined;
      if (msg["bodyStream"] === true) {
        pendingBodies.set(streamId, { path: reqPath, headers: reqHeaders, chunks: [] });
      } else {
        const bytes = Buffer.from(String(msg["data"] ?? ""), "base64");
        void handleSourceHttp(parent, streamId, reqPath, bytes, reqHeaders, dir);
      }
    } else if (msg["type"] === "stream-end") {
      const streamId = String(msg["streamId"]);
      const pending = pendingBodies.get(streamId);
      if (pending) {
        pendingBodies.delete(streamId);
        void handleSourceHttp(
          parent,
          streamId,
          pending.path,
          Buffer.concat(pending.chunks),
          pending.headers,
          dir,
        );
      }
    } else if (msg["type"] === "stream-close") {
      pendingBodies.delete(String(msg["streamId"]));
    } else if (msg["type"] === "operation-request" && msg["action"] === "workspace-git") {
      void handleWorkspaceGit(dir, String(msg["data"] ?? "{}")).then(
        (data) =>
          parent.send(
            JSON.stringify({
              type: "operation-response",
              operationId: msg["operationId"],
              action: "workspace-git",
              data,
            }),
          ),
        (err) =>
          parent.send(
            JSON.stringify({
              type: "operation-response",
              operationId: msg["operationId"],
              action: "workspace-git",
              error: err instanceof Error ? err.message : "Git failed",
            }),
          ),
      );
    }
  });

  child.addEventListener("open", () => {
    child.send(
      JSON.stringify({
        type: "hello",
        role: "child",
        terminalCount: 0,
        commandCount: 0,
        channels: [{ name: "agent", kind: "agent" }],
      }),
    );
  });
  child.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") {
      const bin = decodeBinarySocketFrame(
        ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : new Uint8Array(ev.data as Buffer),
        WS_MSG_OPCODE,
      );
      if (!bin) return;
      const chunk = Buffer.from(bin.payload).toString("utf8");
      const acc = (termBuffers.get(bin.id) ?? "") + chunk;
      const nl = acc.search(/[\r\n]/);
      if (nl === -1) {
        termBuffers.set(bin.id, acc);
        return;
      }
      const line = acc.slice(0, nl).trim();
      termBuffers.set(bin.id, acc.slice(nl + 1));
      if (!line) return;
      const proc = Bun.spawn(["sh", "-c", line], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      void Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(
        ([out, err]) => {
          const reply = `${out}${err}`.replaceAll("\n", "\r\n");
          if (reply)
            child.send(
              encodeBinarySocketFrame(WS_MSG_OPCODE, bin.id, 2, Buffer.from(reply, "utf8")),
            );
        },
      );
      return;
    }
    const msg = JSON.parse(ev.data) as Record<string, unknown>;
    if (msg["type"] === "websocket-open") {
      const streamId = String(msg["streamId"]);
      child.send(JSON.stringify({ type: "websocket-ready", streamId }));
      if (msg["channel"] === "terminal") {
        child.send(
          encodeBinarySocketFrame(
            WS_MSG_OPCODE,
            streamId,
            2,
            Buffer.from("kabiro-workspace$ ", "utf8"),
          ),
        );
      }
    } else if (msg["type"] === "http-request") {
      sendHttpResponse(child, String(msg["streamId"]), 200, JSON.stringify({ ok: true }));
    }
  });
}

function actorPayload(actor: ActorInfo) {
  return {
    metadata: actor.meta,
    actorTemplate: {
      atespace: actor.templateKey.split("/")[0] ?? "",
      name: actor.templateKey.split("/")[1] ?? "",
    },
    status: {
      state: actor.state,
      assignedNode: "local-e2e-node",
      lastAssignedGeneration: 1,
      snapshots: [],
    },
  };
}

function handleRpc(method: string, req: Record<string, unknown>) {
  const now = new Date().toISOString();
  if (method === "CreateAtespace") {
    const raw = (req["atespace"] as { metadata?: { name?: string } })?.metadata;
    const name = raw?.name ?? "default";
    const meta: ResourceMeta = { name, uid: crypto.randomUUID(), version: "1", createTime: now };
    atespaces.set(name, { metadata: meta });
    return { metadata: meta };
  }
  if (method === "GetAtespace") {
    const name = (req["atespace"] as { name?: string })?.name ?? "";
    const found = atespaces.get(name);
    if (!found) throw { code: "NotFound", message: "Atespace not found" };
    return found;
  }
  if (method === "CreateActorTemplate") {
    const tpl = req["actorTemplate"] as {
      metadata: { atespace: string; name: string };
      containers?: Array<{ env?: Array<{ name: string; value: string }> }>;
    };
    const key = keyOf(tpl.metadata);
    const envVal = tpl.containers
      ?.flatMap((c) => c.env ?? [])
      .find((e) => e.name === "KABIRO_SUBSTRATE_BOOTSTRAP")?.value;
    const parsed = envVal
      ? (JSON.parse(envVal) as { projectId?: string; bootstrapToken?: string })
      : {};
    const meta: ResourceMeta = {
      atespace: tpl.metadata.atespace,
      name: tpl.metadata.name,
      uid: crypto.randomUUID(),
      version: "1",
      createTime: now,
    };
    templates.set(key, {
      meta,
      projectId: parsed.projectId ?? "",
      bootstrapToken: parsed.bootstrapToken ?? "",
    });
    return { metadata: meta };
  }
  if (method === "GetActorTemplate") {
    const found = templates.get(
      keyOf(req["actorTemplate"] as { atespace?: string; name?: string }),
    );
    if (!found) throw { code: "NotFound", message: "ActorTemplate not found" };
    return { metadata: found.meta };
  }
  if (method === "DeleteActorTemplate") {
    templates.delete(keyOf(req["actorTemplate"] as { atespace?: string; name?: string }));
    return {};
  }
  if (method === "CreateActor") {
    const input = req["actor"] as {
      metadata: { atespace: string; name: string };
      actorTemplate: { atespace: string; name: string };
    };
    const key = keyOf(input.metadata);
    const actor: ActorInfo = {
      meta: {
        atespace: input.metadata.atespace,
        name: input.metadata.name,
        uid: crypto.randomUUID(),
        version: "1",
        createTime: now,
      },
      templateKey: keyOf(input.actorTemplate),
      state: "ACTOR_STATE_RUNNING",
      sockets: [],
    };
    actors.set(key, actor);
    setTimeout(() => void connectActor(actor), 40);
    return actorPayload(actor);
  }
  if (method === "GetActor") {
    const actor = actors.get(keyOf(req["actor"] as { atespace?: string; name?: string }));
    if (!actor) throw { code: "NotFound", message: "Actor not found" };
    return actorPayload(actor);
  }
  if (method === "ResumeActor") {
    const actor = actors.get(keyOf(req["actor"] as { atespace?: string; name?: string }));
    if (!actor) throw { code: "NotFound", message: "Actor not found" };
    actor.state = "ACTOR_STATE_RUNNING";
    if (!actor.sockets.length) setTimeout(() => void connectActor(actor), 40);
    return { actor: actorPayload(actor) };
  }
  if (method === "SuspendActor") {
    const actor = actors.get(keyOf(req["actor"] as { atespace?: string; name?: string }));
    if (!actor) throw { code: "NotFound", message: "Actor not found" };
    actor.state = "ACTOR_STATE_SUSPENDED";
    for (const s of actor.sockets.splice(0)) s.close();
    return {
      actor: {
        ...actorPayload(actor),
        status: {
          ...actorPayload(actor).status,
          snapshots: [
            {
              durableSnapshot: {
                state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
                fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
              },
            },
          ],
        },
      },
    };
  }
  if (method === "DeleteActor") {
    const key = keyOf(req["actor"] as { atespace?: string; name?: string });
    const actor = actors.get(key);
    if (actor) {
      for (const s of actor.sockets.splice(0)) s.close();
      actors.delete(key);
    }
    return {};
  }
  if (method === "CreateAtespaceAccessPolicy" || method === "CreateActorEgressPolicy") return {};
  throw { code: "Unimplemented", message: `Unsupported method ${method}` };
}

if (import.meta.main) {
  if (!kabiroBase || !workRoot || !signingSecret) {
    console.error(
      "usage: bun local-runtime-bridge.ts <kabiroBase> <workRoot> <signingSecret> [seedRepo]",
    );
    process.exit(1);
  }
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed: {
        id?: string;
        method?: string;
        request?: Record<string, unknown>;
        cancel?: boolean;
      };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        continue;
      }
      if (parsed.cancel || !parsed.id || !parsed.method) continue;
      try {
        const result = handleRpc(parsed.method, parsed.request ?? {});
        writeFrame({ id: parsed.id, result });
      } catch (cause) {
        const err = cause as { code?: string; message?: string };
        writeFrame({
          id: parsed.id,
          error: {
            code: err?.code ?? "Internal",
            message: err?.message ?? (cause instanceof Error ? cause.message : "Bridge error"),
          },
        });
      }
    }
  }
}
