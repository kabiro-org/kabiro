import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeConnectorTokens } from "#domain/runtime";
import {
  decodeBinarySocketFrame,
  encodeBinarySocketFrame,
  encodeBinaryStreamFrame,
} from "#runtime-kubernetes/frame-transport";

export const LOCAL_RUNTIME_BRIDGE_PATH = fileURLToPath(import.meta.url);
const [rawBase, rawRoot, rawSecret, seedRepo] = process.argv.slice(2);
const [kabiroBase, workRoot, signingSecret] = [rawBase ?? "", rawRoot ?? "", rawSecret ?? ""];

type Meta = { name: string; uid: string; version: string; createTime: string; atespace?: string };
type Template = { meta: Meta; projectId: string; bootstrapToken: string };
type Actor = { meta: Meta; templateKey: string; state: string; sockets: WebSocket[] };

const atespaces = new Map<string, { metadata: Meta }>();
const templates = new Map<string, Template>();
const actors = new Map<string, Actor>();
const keyOf = (r?: { atespace?: string; name?: string }) => `${r?.atespace ?? ""}/${r?.name ?? ""}`;
const sha256Hex = (d: Uint8Array | string) => createHash("sha256").update(d).digest("hex");
const hdr = (h: Record<string, string> | undefined, k: string) =>
  Object.entries(h ?? {}).find(([name]) => name.toLowerCase() === k.toLowerCase())?.[1] ?? "";

function sendHttp(
  ws: WebSocket,
  streamId: string,
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string[]> = { "content-type": ["application/json"] },
  end = true,
) {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  ws.send(JSON.stringify({ type: "http-response", streamId, status, headers }));
  for (let i = 0; i < bytes.byteLength; i += 32_768)
    ws.send(encodeBinaryStreamFrame(0x01, streamId, bytes.subarray(i, i + 32_768)));
  if (end) ws.send(JSON.stringify({ type: "stream-end", streamId }));
}

const sendErr = (ws: WebSocket, id: string, status: number, error: string) =>
  sendHttp(ws, id, status, JSON.stringify({ error }));

function safePath(root: string, rel = ""): string | null {
  const cleaned = rel.replace(/^\/+/, "");
  const full = resolve(root, cleaned);
  return (full !== root && !full.startsWith(`${root}/`)) ||
    cleaned.split("/").some((p) => p === ".git" || p === "..")
    ? null
    : full;
}

async function runGit(cwd: string, args: string[]) {
  const p = Bun.spawn(["git", ...args], {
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
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { stdout, stderr, code };
}

async function initWorktree(dir: string) {
  await mkdir(dir, { recursive: true });
  if (seedRepo && (await runGit(dirname(dir), ["clone", seedRepo, dir])).code === 0) return;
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
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listAllFiles(root, full)));
    else if (e.isFile()) out.push(relative(root, full).replaceAll("\\", "/"));
  }
  return out.sort();
}

async function toWireStat(full: string) {
  const s = await stat(full);
  return {
    kind: s.isDirectory() ? ("directory" as const) : ("file" as const),
    size: s.size,
    mtime: Math.trunc(s.mtimeMs),
    ctime: Math.trunc(s.ctimeMs),
  };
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
  if (op === "events")
    return sendHttp(
      ws,
      streamId,
      200,
      ": ready\n\n",
      { "content-type": ["text/event-stream"], "cache-control": ["no-store"] },
      false,
    );
  const okJson = (v: unknown) => sendHttp(ws, streamId, 200, JSON.stringify(v));
  try {
    if (op === "read" || op === "write") {
      let rel = "";
      try {
        rel = decodeURIComponent(hdr(headers, "x-kabiro-source-path"));
      } catch {
        return sendErr(ws, streamId, 400, "Invalid source path");
      }
      const full = safePath(dir, rel);
      if (!full) return sendErr(ws, streamId, 403, "Forbidden path");
      if (op === "read") {
        const [bytes, st] = [await readFile(full), await toWireStat(full)];
        const version = sha256Hex(bytes);
        const etag = `"${version}"`;
        const h: Record<string, string[]> = {
          "cache-control": ["private, no-cache"],
          etag: [etag],
          "x-kabiro-source-version": [version],
          "x-kabiro-source-size": [String(st.size)],
          "x-kabiro-source-mtime": [String(st.mtime)],
          "x-kabiro-source-ctime": [String(st.ctime)],
        };
        if (
          hdr(headers, "if-none-match")
            .split(",")
            .some((p) => ["*", etag].includes(p.trim().replace(/^W\//, "")))
        )
          return sendHttp(ws, streamId, 304, new Uint8Array(0), h);
        return sendHttp(ws, streamId, 200, bytes, {
          ...h,
          "content-type": ["application/octet-stream"],
          "content-length": [String(bytes.byteLength)],
        });
      }
      const expected = hdr(headers, "x-kabiro-source-version");
      const existing = await readFile(full).catch(() => null);
      if (existing && expected && sha256Hex(existing) !== expected)
        return sendErr(ws, streamId, 409, "Source changed. Reload before saving.");
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, rawBody);
      return okJson({ ...(await toWireStat(full)), version: sha256Hex(rawBody) });
    }
    const raw = Buffer.from(rawBody).toString("utf8");
    const payload = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const full = safePath(dir, typeof payload["path"] === "string" ? payload["path"] : "");
    if (!full) return sendErr(ws, streamId, 403, "Forbidden path");
    if (op === "stat") return okJson(await toWireStat(full));
    if (op === "files") return okJson({ files: await listAllFiles(dir) });
    if (op === "mkdir") {
      await mkdir(full, { recursive: true });
      return okJson(await toWireStat(full));
    }
    if (op === "list") {
      const items = [];
      for (const e of await readdir(full, { withFileTypes: true }))
        if (e.name !== ".git")
          items.push({ name: e.name, ...(await toWireStat(join(full, e.name))) });
      return okJson(items.sort((a, b) => a.name.localeCompare(b.name)));
    }
    if (op === "rename") {
      const to = safePath(dir, String(payload["to"] ?? ""));
      if (!to) return sendErr(ws, streamId, 403, "Forbidden path");
      await mkdir(dirname(to), { recursive: true });
      await rename(full, to);
      return okJson({ ok: true });
    }
    if (op === "delete") {
      await rm(full, { recursive: Boolean(payload["recursive"]), force: true });
      return okJson({ ok: true });
    }
    if (op === "search") {
      const q = String(payload["query"] ?? "").toLowerCase();
      const results: Array<{ path: string; matches: unknown[] }> = [];
      if (q) {
        for (const p of await listAllFiles(dir)) {
          const matches = (await readFile(join(dir, p), "utf8").catch(() => ""))
            .split("\n")
            .flatMap((lineText, i) => {
              const idx = lineText.toLowerCase().indexOf(q);
              return idx >= 0
                ? [{ line: i + 1, character: idx + 1, length: q.length, lineText }]
                : [];
            });
          if (matches.length) results.push({ path: p, matches });
        }
      }
      return okJson({ results, truncated: false });
    }
    return sendErr(ws, streamId, 404, `Unknown op ${op}`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const status =
      code === "ENOENT" ? 404 : code === "EACCES" ? 403 : code === "EEXIST" ? 409 : 500;
    return sendErr(ws, streamId, status, err instanceof Error ? err.message : "Source error");
  }
}

async function handleWorkspaceGit(dir: string, rawData: string) {
  const input = JSON.parse(rawData || "{}") as Record<string, unknown>;
  const [action, target] = [
    String(input["action"] ?? "status"),
    typeof input["path"] === "string" ? input["path"] : "",
  ];
  if (action === "diff")
    return JSON.stringify({
      diff: (
        await runGit(
          dir,
          input["scope"] === "staged" ? ["diff", "--cached", "--", target] : ["diff", "--", target],
        )
      ).stdout,
    });
  if (action === "show") {
    const ref = typeof input["ref"] === "string" && input["ref"] ? input["ref"] : "HEAD";
    const res = await runGit(dir, ["show", `${ref}:${target}`]);
    return JSON.stringify({ content: res.code === 0 ? res.stdout : "" });
  }
  if (action === "stage" && target) await runGit(dir, ["add", "--", target]);
  else if (action === "unstage" && target) await runGit(dir, ["reset", "HEAD", "--", target]);
  else if (action === "discard" && target) await runGit(dir, ["checkout", "--", target]);
  else if (action === "commit") {
    await runGit(dir, ["add", "-A"]);
    await runGit(dir, ["commit", "-m", String(input["message"] || "Workspace commit")]);
  }
  const [head, branchRes, status, log] = await Promise.all([
    runGit(dir, ["rev-parse", "HEAD"]),
    runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(dir, ["status", "--porcelain=v1", "-uall"]),
    runGit(dir, ["log", "-n", "10", "--format=%H%x1f%s%x1f%an%x1f%cr"]),
  ]);
  const branch = branchRes.stdout.trim() || "main";
  return JSON.stringify({
    head: head.stdout.trim() || "0".repeat(40),
    branch,
    files: status.stdout
      .split("\n")
      .filter((l) => l.length >= 4)
      .map((l) => ({ status: l.slice(0, 2), path: l.slice(3).trim() })),
    branches: [branch],
    commits: log.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha = "", subject = "", author = "", relativeDate = ""] = line.split("\x1f");
        return { sha, subject, author, relativeDate };
      }),
    stashes: [],
  });
}

async function connectActor(actor: Actor) {
  const tpl = templates.get(actor.templateKey);
  if (!tpl) return;
  type Boot = { attemptId: string; generation: number; parentToken: string };
  let boot: Boot | null = null;
  for (let i = 0; i < 40 && !boot; i++) {
    const res = await fetch(`${kabiroBase}/internal/runtime-bootstrap`, {
      headers: {
        authorization: `Bearer ${tpl.bootstrapToken}`,
        "X-Kabiro-Project-ID": tpl.projectId,
        "X-Kabiro-Runtime-Actor-UID": actor.meta.uid,
      },
    }).catch(() => null);
    if (res?.ok) boot = (await res.json()) as Boot;
    else await Bun.sleep(50);
  }
  if (!boot) return;
  const resolvedBoot: Boot = boot;
  const dir = join(workRoot, resolvedBoot.attemptId);
  await initWorktree(dir);

  const tokens = runtimeConnectorTokens(
    signingSecret,
    resolvedBoot.attemptId,
    resolvedBoot.generation,
  );
  const wsURL = `${kabiroBase.replace(/^http/, "ws")}/internal/runtime-connect`;
  const openSocket = (role: "parent" | "child", token: string) => {
    const ws = new WebSocket(wsURL, {
      protocols: ["kabiro-runtime-connector-v1"],
      headers: {
        authorization: `Bearer ${token}`,
        "x-kabiro-connector-role": role,
        "x-kabiro-runtime-attempt": resolvedBoot.attemptId,
        "x-kabiro-runtime-generation": String(resolvedBoot.generation),
        "x-kabiro-runtime-actor-uid": actor.meta.uid,
      },
    } as never);
    actor.sockets.push(ws);
    return ws;
  };
  const [parent, child] = [
    openSocket("parent", resolvedBoot.parentToken),
    openSocket("child", tokens.child),
  ];
  const pendingBodies = new Map<
    string,
    { path: string; headers: Record<string, string> | undefined; chunks: Uint8Array[] }
  >();
  const termBuffers = new Map<string, string>();

  parent.addEventListener("open", () =>
    parent.send(
      JSON.stringify({
        type: "hello",
        role: "parent",
        channels: [{ name: "source", kind: "source" }],
      }),
    ),
  );
  parent.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") {
      const raw =
        ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : ArrayBuffer.isView(ev.data)
            ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
            : null;
      const idLen = raw && raw.byteLength >= 2 && raw[0] === 0x01 ? (raw[1] ?? 0) : 0;
      if (raw && idLen > 0 && 2 + idLen <= raw.byteLength)
        pendingBodies
          .get(new TextDecoder().decode(raw.subarray(2, 2 + idLen)))
          ?.chunks.push(raw.subarray(2 + idLen));
      return;
    }
    const msg = JSON.parse(ev.data) as Record<string, unknown>;
    const streamId = String(msg["streamId"] ?? "");
    if (msg["type"] === "http-request" && msg["channel"] === "source") {
      const reqHeaders =
        msg["headers"] && typeof msg["headers"] === "object"
          ? (msg["headers"] as Record<string, string>)
          : undefined;
      if (msg["bodyStream"] === true)
        pendingBodies.set(streamId, {
          path: String(msg["path"] ?? ""),
          headers: reqHeaders,
          chunks: [],
        });
      else
        void handleSourceHttp(
          parent,
          streamId,
          String(msg["path"] ?? ""),
          Buffer.from(String(msg["data"] ?? ""), "base64"),
          reqHeaders,
          dir,
        );
    } else if (msg["type"] === "stream-end") {
      const p = pendingBodies.get(streamId);
      if (p) {
        pendingBodies.delete(streamId);
        void handleSourceHttp(parent, streamId, p.path, Buffer.concat(p.chunks), p.headers, dir);
      }
    } else if (msg["type"] === "stream-close") pendingBodies.delete(streamId);
    else if (msg["type"] === "operation-request" && msg["action"] === "workspace-git") {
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

  child.addEventListener("open", () =>
    child.send(
      JSON.stringify({
        type: "hello",
        role: "child",
        terminalCount: 0,
        commandCount: 0,
        channels: [{ name: "agent", kind: "agent" }],
      }),
    ),
  );
  child.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") {
      const bin = decodeBinarySocketFrame(
        ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : new Uint8Array(ev.data as Buffer),
        0x02,
      );
      if (!bin) return;
      const acc = (termBuffers.get(bin.id) ?? "") + Buffer.from(bin.payload).toString("utf8");
      const nl = acc.search(/[\r\n]/);
      if (nl === -1) return void termBuffers.set(bin.id, acc);
      const line = acc.slice(0, nl).trim();
      termBuffers.set(bin.id, acc.slice(nl + 1));
      if (!line) return;
      const p = Bun.spawn(["sh", "-c", line], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      void Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]).then(
        ([o, e]) => {
          const reply = `${o}${e}`.replaceAll("\n", "\r\n");
          if (reply)
            child.send(encodeBinarySocketFrame(0x02, bin.id, 2, Buffer.from(reply, "utf8")));
        },
      );
      return;
    }
    const msg = JSON.parse(ev.data) as Record<string, unknown>;
    if (msg["type"] === "websocket-open") {
      const streamId = String(msg["streamId"]);
      child.send(JSON.stringify({ type: "websocket-ready", streamId }));
      if (msg["channel"] === "terminal")
        child.send(
          encodeBinarySocketFrame(0x02, streamId, 2, Buffer.from("kabiro-workspace$ ", "utf8")),
        );
    } else if (msg["type"] === "http-request")
      sendHttp(child, String(msg["streamId"]), 200, JSON.stringify({ ok: true }));
  });
}

const actorPayload = (a: Actor) => ({
  metadata: a.meta,
  actorTemplate: {
    atespace: a.templateKey.split("/")[0] ?? "",
    name: a.templateKey.split("/")[1] ?? "",
  },
  status: {
    state: a.state,
    assignedNode: "local-e2e-node",
    lastAssignedGeneration: 1,
    snapshots: [],
  },
});

function handleRpc(method: string, req: Record<string, unknown>) {
  const now = new Date().toISOString();
  const ref = (k: string) => keyOf(req[k] as { atespace?: string; name?: string });
  const notFound = (k: string): never => {
    throw { code: "NotFound", message: `${k} not found` };
  };
  if (method === "CreateAtespace") {
    const name = (req["atespace"] as { metadata?: { name?: string } })?.metadata?.name ?? "default";
    const res = { metadata: { name, uid: crypto.randomUUID(), version: "1", createTime: now } };
    atespaces.set(name, res);
    return res;
  }
  if (method === "GetAtespace")
    return (
      atespaces.get((req["atespace"] as { name?: string })?.name ?? "") ?? notFound("Atespace")
    );
  if (method === "CreateActorTemplate") {
    const tpl = req["actorTemplate"] as {
      metadata: { atespace: string; name: string };
      containers?: Array<{ env?: Array<{ name: string; value: string }> }>;
    };
    const envVal = tpl.containers
      ?.flatMap((c) => c.env ?? [])
      .find((e) => e.name === "KABIRO_SUBSTRATE_BOOTSTRAP")?.value;
    const parsed = envVal
      ? (JSON.parse(envVal) as { projectId?: string; bootstrapToken?: string })
      : {};
    const meta: Meta = { ...tpl.metadata, uid: crypto.randomUUID(), version: "1", createTime: now };
    templates.set(keyOf(tpl.metadata), {
      meta,
      projectId: parsed.projectId ?? "",
      bootstrapToken: parsed.bootstrapToken ?? "",
    });
    return { metadata: meta };
  }
  if (method === "GetActorTemplate")
    return { metadata: (templates.get(ref("actorTemplate")) ?? notFound("ActorTemplate")).meta };
  if (method === "DeleteActorTemplate") {
    templates.delete(ref("actorTemplate"));
    return {};
  }
  if (method === "CreateActor") {
    const input = req["actor"] as {
      metadata: { atespace: string; name: string };
      actorTemplate: { atespace: string; name: string };
    };
    const actor: Actor = {
      meta: { ...input.metadata, uid: crypto.randomUUID(), version: "1", createTime: now },
      templateKey: keyOf(input.actorTemplate),
      state: "ACTOR_STATE_RUNNING",
      sockets: [],
    };
    actors.set(keyOf(input.metadata), actor);
    setTimeout(() => void connectActor(actor), 40);
    return actorPayload(actor);
  }
  if (method === "GetActor" || method === "ResumeActor" || method === "SuspendActor") {
    const actor = actors.get(ref("actor")) ?? notFound("Actor");
    if (method === "GetActor") return actorPayload(actor);
    if (method === "ResumeActor") {
      actor.state = "ACTOR_STATE_RUNNING";
      if (!actor.sockets.length) setTimeout(() => void connectActor(actor), 40);
      return { actor: actorPayload(actor) };
    }
    actor.state = "ACTOR_STATE_SUSPENDED";
    for (const s of actor.sockets.splice(0)) s.close();
    const base = actorPayload(actor);
    return {
      actor: {
        ...base,
        status: {
          ...base.status,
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
    const key = ref("actor");
    for (const s of actors.get(key)?.sockets.splice(0) ?? []) s.close();
    actors.delete(key);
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
  const dec = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let p: { id?: string; method?: string; request?: Record<string, unknown>; cancel?: boolean };
      try {
        p = JSON.parse(line) as typeof p;
      } catch {
        continue;
      }
      if (p.cancel || !p.id || !p.method) continue;
      try {
        process.stdout.write(
          `${JSON.stringify({ id: p.id, result: handleRpc(p.method, p.request ?? {}) })}\n`,
        );
      } catch (e) {
        const err = e as { code?: string; message?: string };
        process.stdout.write(
          `${JSON.stringify({ id: p.id, error: { code: err?.code ?? "Internal", message: err?.message ?? (e instanceof Error ? e.message : "Bridge error") } })}\n`,
        );
      }
    }
  }
}
