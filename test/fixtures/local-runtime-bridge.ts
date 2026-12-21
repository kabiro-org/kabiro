import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LOCAL_RUNTIME_BRIDGE_PATH = fileURLToPath(import.meta.url);
const [rawBase, rawRoot, rawBin, seedRepo] = process.argv.slice(2);
const [kabiroBase, workRoot, connectorBin] = [rawBase ?? "", rawRoot ?? "", rawBin ?? ""];

type Meta = { name: string; uid: string; version: string; createTime: string; atespace?: string };
type Template = { meta: Meta; projectId: string; entryToken: string };
type Actor = {
  meta: Meta;
  templateKey: string;
  state: string;
  dir: string;
  epoch: number;
  proc?: ReturnType<typeof Bun.spawn> | undefined;
};

const atespaces = new Map<string, { metadata: Meta }>();
const templates = new Map<string, Template>();
const actors = new Map<string, Actor>();
const tags = new Map<string, Record<string, unknown>>();
const keyOf = (r?: { atespace?: string; name?: string }) => `${r?.atespace ?? ""}/${r?.name ?? ""}`;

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
  return p.exited;
}

async function initWorktree(dir: string) {
  if (existsSync(join(dir, ".git"))) return;
  await mkdir(dirname(dir), { recursive: true });
  if (seedRepo && (await runGit(dirname(dir), ["clone", seedRepo, dir])) === 0) return;
  await mkdir(join(dir, "src"), { recursive: true });
  await runGit(dir, ["init", "-b", "main"]);
  await writeFile(join(dir, "README.md"), "# Kabiro Workspace\n\nLive Static Theia E2E fixture.\n");
  await writeFile(join(dir, "src/app.ts"), 'export const greeting = "Hello from Static Theia";\n');
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "workspace-e2e", private: true }, null, 2),
  );
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "Initial workspace commit"]);
}

function stopActor(actor: Actor) {
  actor.epoch += 1;
  if (!actor.proc) return;
  try {
    actor.proc.kill("SIGTERM");
  } catch {}
  actor.proc = undefined;
}

async function startActor(actor: Actor) {
  const tpl = templates.get(actor.templateKey);
  if (!tpl || actor.proc) return;
  const epoch = ++actor.epoch;
  await initWorktree(actor.dir);
  if (actor.epoch !== epoch || actor.state !== "ACTOR_STATE_RUNNING") return;
  const cfg = JSON.stringify({
    controlUrl: `${kabiroBase.replace(/^http/, "ws")}/internal/runtime-connect`,
    projectId: tpl.projectId,
    entryToken: tpl.entryToken,
    actorUid: actor.meta.uid,
    workspaceDir: actor.dir,
  });
  const proc = Bun.spawn([connectorBin], {
    stdin: new TextEncoder().encode(cfg),
    stdout: "ignore",
    stderr: "inherit",
  });
  actor.proc = proc;
  void proc.exited.then(() => {
    if (actor.proc === proc) actor.proc = undefined;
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
      containers?: Array<{ name?: string; env?: Array<{ name: string; value: string }> }>;
    };
    const envVal = tpl.containers
      ?.find((c) => c.name === "work")
      ?.env?.find((e) => e.name === "KABIRO_NATIVE_PROJECT")?.value;
    const parsed = envVal
      ? (JSON.parse(envVal) as { projectId?: string; entryToken?: string })
      : {};
    const meta: Meta = { ...tpl.metadata, uid: crypto.randomUUID(), version: "1", createTime: now };
    templates.set(keyOf(tpl.metadata), {
      meta,
      projectId: parsed.projectId ?? "",
      entryToken: parsed.entryToken ?? "",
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
      sourceTag?: { atespace: string; name: string };
    };
    const uid = crypto.randomUUID();
    const actor: Actor = {
      meta: { ...input.metadata, uid, version: "1", createTime: now },
      templateKey: keyOf(input.actorTemplate),
      state: "ACTOR_STATE_RUNNING",
      dir: join(workRoot, uid),
      epoch: 0,
    };
    actors.set(keyOf(input.metadata), actor);
    setTimeout(() => void startActor(actor), 40);
    return {
      ...actorPayload(actor),
      ...(input.sourceTag ? { sourceTag: input.sourceTag } : {}),
    };
  }
  if (method === "GetTag") return tags.get(ref("tag")) ?? notFound("Tag");
  if (method === "CreateTag") {
    const input = req["tag"] as {
      metadata: { atespace: string; name: string };
      scope: string;
      sourceActor: { atespace: string; name: string };
    };
    const src = actors.get(keyOf(input.sourceActor)) ?? notFound("Actor");
    const tpl = templates.get(src.templateKey);
    const uid = crypto.randomUUID();
    const tag = {
      ...input,
      metadata: { ...input.metadata, uid, version: "1", createTime: now },
      status: {
        actorTemplateUid: tpl?.meta.uid ?? crypto.randomUUID(),
        snapshot: {
          uuid: crypto.randomUUID(),
          generation: 1,
          owner: "SNAPSHOT_OWNER_TAG",
          fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
          durableSnapshot: {
            state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
            object: { snapshotUri: `s3://local/tags/${uid}` },
          },
        },
      },
    };
    tags.set(keyOf(input.metadata), tag);
    return tag;
  }
  if (method === "DeleteTag") {
    tags.delete(ref("tag"));
    return {};
  }
  if (method === "GetActor" || method === "ResumeActor" || method === "SuspendActor") {
    const actor = actors.get(ref("actor")) ?? notFound("Actor");
    if (method === "GetActor") return actorPayload(actor);
    if (method === "ResumeActor") {
      actor.state = "ACTOR_STATE_RUNNING";
      if (!actor.proc) setTimeout(() => void startActor(actor), 40);
      return { actor: actorPayload(actor) };
    }
    actor.state = "ACTOR_STATE_SUSPENDED";
    stopActor(actor);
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
    const actor = actors.get(key);
    if (actor) stopActor(actor);
    actors.delete(key);
    return {};
  }
  if (method === "CreateAtespaceAccessPolicy" || method === "CreateActorEgressPolicy") return {};
  throw { code: "Unimplemented", message: `Unsupported method ${method}` };
}

if (import.meta.main) {
  if (!kabiroBase || !workRoot || !connectorBin) {
    console.error(
      "usage: bun local-runtime-bridge.ts <kabiroBase> <workRoot> <connectorBin> [seedRepo]",
    );
    process.exit(1);
  }
  const cleanupAll = () => {
    for (const actor of actors.values()) stopActor(actor);
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.on(sig, () => {
      cleanupAll();
      process.exit(0);
    });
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
  cleanupAll();
}
