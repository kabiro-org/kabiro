import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type NativeActor,
  SubstrateRPCError,
} from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { createMockSubstrateStore, fixtureRuntime, mkMeta } from "./substrate-store";

export const LOCAL_RUNTIME_BRIDGE_PATH = fileURLToPath(import.meta.url);
const [kabiroBase = "", workRoot = "", connectorBin = "", seedRepo] = process.argv.slice(2);

type Proc = { dir: string; epoch: number; proc?: ReturnType<typeof Bun.spawn> | undefined };
const procs = new Map<string, Proc>();
const keyOf = (space?: string, name?: string) => `${space ?? ""}/${name ?? ""}`;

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
    const id = crypto.randomUUID();
    procs.set(keyOf(meta.atespace, meta.name), { dir: join(workRoot, id), epoch: 0 });
    return {
      ...incoming,
      metadata: mkMeta(meta.name, id, meta.atespace),
      status: {
        state: "ACTOR_STATE_RUNNING",
        assignedNode: "local-e2e-node",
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
        controlUrl: `${kabiroBase}/internal/runtime-ready`,
        projectId: parsed.projectId ?? "",
        entryToken: parsed.entryToken ?? "",
        actorUid: actor.metadata.uid,
        workspaceDir: entry.dir,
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
  if (!kabiroBase || !workRoot || !connectorBin) {
    console.error(
      "usage: bun local-runtime-bridge.ts <kabiroBase> <workRoot> <connectorBin> [seedRepo]",
    );
    process.exit(1);
  }
  const cleanupAll = () => {
    for (const key of procs.keys()) stopActor(key);
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.on(sig, () => {
      cleanupAll();
      process.exit(0);
    });
  for await (const raw of console) {
    const line = raw.trim();
    if (!line) continue;
    let p: { id?: string; method?: string; request?: Record<string, unknown>; cancel?: boolean };
    try {
      p = JSON.parse(line) as typeof p;
    } catch {
      continue;
    }
    if (p.cancel || !p.id || !p.method) continue;
    try {
      const result = await store.call(p.method, p.request ?? {});
      process.stdout.write(`${JSON.stringify({ id: p.id, result })}\n`);
    } catch (e) {
      const code = e instanceof SubstrateRPCError ? e.code : "Internal";
      const message = e instanceof Error ? e.message : "Bridge error";
      process.stdout.write(`${JSON.stringify({ id: p.id, error: { code, message } })}\n`);
    }
  }
  cleanupAll();
}
