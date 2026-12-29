import { existsSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type NativeActor,
  SubstrateRPCError,
} from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { createMockSubstrateStore, fixtureRuntime, mkMeta } from "./substrate-store";

export const LOCAL_RUNTIME_BRIDGE_PATH = fileURLToPath(import.meta.url);
const [kabiroBase = "", workRoot = "", connectorBin = "", seedRepo = "", sockPath = ""] =
  process.argv.slice(2);

type Proc = {
  dir: string;
  listenAddr: string;
  epoch: number;
  proc?: ReturnType<typeof Bun.spawn> | undefined;
};
const procs = new Map<string, Proc>();
const keyOf = (space?: string, name?: string) => `${space ?? ""}/${name ?? ""}`;

function reserveLoopbackAddr(): string {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port;
  void s.stop(true);
  return `127.0.0.1:${port}`;
}

async function initWorktree(dir: string) {
  if (existsSync(join(dir, ".git"))) return;
  await mkdir(dirname(dir), { recursive: true });
  if (seedRepo && (await Bun.$`git clone ${seedRepo} ${dir}`.quiet().nothrow()).exitCode === 0)
    return;
  await mkdir(join(dir, "src"), { recursive: true });
  await Bun.$`git init -b main ${dir}`.quiet();
  await Promise.all([
    writeFile(join(dir, "README.md"), "# Kabiro Workspace\n\nLive Native IDE E2E fixture.\n"),
    writeFile(join(dir, "src/app.ts"), 'export const greeting = "Hello from Native IDE";\n'),
    writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "workspace-e2e", private: true }, null, 2),
    ),
  ]);
  await Bun.$`git -C ${dir} add . && git -C ${dir} -c user.name="Kabiro E2E" -c user.email=e2e@kabiro.test commit -m "Initial workspace commit"`.quiet();
}

function stopActor(key: string) {
  const entry = procs.get(key);
  if (!entry) return;
  entry.epoch += 1;
  try {
    entry.proc?.kill("SIGTERM");
  } catch {}
  entry.proc = undefined;
}

const store = createMockSubstrateStore(fixtureRuntime, {
  allowOverwrite: true,
  allowMissingDelete: true,
  onCreateActor(incoming) {
    const meta = incoming["metadata"] as { atespace?: string; name: string };
    // Reserved UUID prefix lets cleanup identify owned UI actors without persisting transport URLs.
    const id = `e205a11d${crypto.randomUUID().slice(8)}`;
    const listenAddr = reserveLoopbackAddr();
    procs.set(keyOf(meta.atespace, meta.name), { dir: join(workRoot, id), listenAddr, epoch: 0 });
    return {
      ...incoming,
      metadata: mkMeta(meta.name, id, meta.atespace),
      status: {
        state: "ACTOR_STATE_RUNNING",
        assignedNode: `http://${listenAddr}`,
        lastAssignedGeneration: 1,
        snapshots: [],
      },
    };
  },
  onSet(kind, name, value, space) {
    if (kind !== "Actor") return;
    const [actor, key] = [value as unknown as NativeActor, keyOf(space, name)];
    if (actor.status.state !== "ACTOR_STATE_RUNNING") return stopActor(key);
    if (!procs.get(key)?.proc) setTimeout(() => void startActor(key, actor), 40);
  },
  onDelete(kind, name, space) {
    if (kind !== "Actor") return;
    const key = keyOf(space, name);
    stopActor(key);
    procs.delete(key);
  },
});

async function startActor(key: string, actor: NativeActor) {
  const entry = procs.get(key);
  const tpl = store
    .bucket(actor.actorTemplate?.atespace ?? "")
    .get(`ActorTemplate:${actor.actorTemplate?.name ?? ""}`) as
    | { containers?: Array<{ name?: string; env?: Array<{ name: string; value: string }> }> }
    | undefined;
  if (!entry || !tpl || entry.proc) return;
  const epoch = ++entry.epoch;
  await initWorktree(entry.dir);
  const current = store.bucket(actor.metadata.atespace ?? "").get(`Actor:${actor.metadata.name}`) as
    | NativeActor
    | undefined;
  if (entry.epoch !== epoch || current?.status.state !== "ACTOR_STATE_RUNNING") return;
  const envVal = tpl.containers
    ?.find((c) => c.name === "work")
    ?.env?.find((e) => e.name === "KABIRO_NATIVE_PROJECT")?.value;
  const parsed = envVal ? (JSON.parse(envVal) as { projectId?: string; entryToken?: string }) : {};
  const proc = Bun.spawn([connectorBin], {
    stdin: new TextEncoder().encode(
      JSON.stringify({
        controlUrl: kabiroBase,
        projectId: parsed.projectId ?? "",
        entryToken: parsed.entryToken ?? "",
        actorUid: actor.metadata.uid,
        workspaceDir: entry.dir,
        listenAddr: entry.listenAddr,
      }),
    ),
    stdout: "ignore",
    stderr: "inherit",
  });
  entry.proc = proc;
  void proc.exited.then(() => {
    if (entry.proc === proc) entry.proc = undefined;
  });
}

if (import.meta.main) {
  if (!kabiroBase || !workRoot || !connectorBin || !sockPath) {
    console.error(
      "usage: bun local-runtime-bridge.ts <kabiroBase> <workRoot> <connectorBin> <seedRepo> <sockPath>",
    );
    process.exit(1);
  }
  rmSync(sockPath, { force: true });
  const server = Bun.serve({
    unix: sockPath,
    async fetch(req) {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/rpc")
        return new Response(null, { status: 404 });
      let p: { method?: string; request?: Record<string, unknown> };
      try {
        p = (await req.json()) as typeof p;
      } catch {
        return Response.json({ error: { code: "InvalidArgument", message: "Invalid JSON" } });
      }
      if (!p.method)
        return Response.json({ error: { code: "InvalidArgument", message: "Missing method" } });
      try {
        const result = await store.call(p.method, p.request ?? {});
        return Response.json({ result });
      } catch (e) {
        const code = e instanceof SubstrateRPCError ? e.code : "Internal";
        const message = e instanceof Error ? e.message : "Bridge error";
        return Response.json({ error: { code, message } });
      }
    },
  });
  process.stdout.write("ready\n");
  const cleanupAll = () => {
    void server.stop(true);
    for (const key of procs.keys()) stopActor(key);
    rmSync(sockPath, { force: true });
  };
  const shutdown = () => {
    cleanupAll();
    process.exit(0);
  };
  process.stdin.resume();
  process.stdin.on("end", shutdown);
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, shutdown);
}
