import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { runCommand } from "#runtime-kubernetes/command";
import { disposeRuntimeStorageCheck, requireWritableRuntimeStorage } from "./storage-readiness";

const image = `registry.invalid/runtime-host@sha256:${"a".repeat(64)}`;
const argAt = (args: string[], i: number) => {
  const v = args[i];
  if (!v) throw new Error("Missing arg");
  return v;
};
const readJSON = async (p: string) => JSON.parse(await readFile(p, "utf8"));
const intentPath = (dir: string) => join(dir, "storage-readiness.json");
const check = requireWritableRuntimeStorage;
const dispose = disposeRuntimeStorageCheck;

type Resource = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; uid: string; labels: Record<string, string> };
  spec: Record<string, unknown>;
  status: Record<string, unknown>;
};

class Cluster {
  resources = new Map<string, Resource>();
  calls: Array<{ args: string[]; body: Record<string, unknown> | undefined }> = [];
  pending = false;
  neverComplete = false;
  foreignVolume = false;
  failFirstPod = false;
  retainedPolicy = false;
  keepVolume = false;
  loseNamespaceResponse = false;
  loseClaimDeletionResponse = false;
  mutatePod = false;
  replaceNamespace = false;
  foreignSecret = false;
  helper = false;
  podCreates = 0;
  beforeCreate: (() => Promise<void>) | undefined;
  key = (kind: string, name: string) => `${kind}/${name}`;
  async invoke(argv: readonly string[], input?: string) {
    if (argv[0] === "docker") {
      return {
        exitCode: 0,
        stderr: "",
        stdout:
          argv[1] === "ps"
            ? "abcdefabcdef\n"
            : JSON.stringify({
                Status: "exited",
                Running: false,
                ExitCode: 1,
                OOMKilled: false,
                StartedAt: "2026-10-21T00:00:00Z",
                FinishedAt: "2026-10-21T00:00:01Z",
                Error: "secret-sentinel",
              }),
      };
    }
    const args = [
      ...argv.slice(argv.findIndex((a) => ["get", "create", "delete", "patch"].includes(a))),
    ];
    const body = input ? (JSON.parse(input) as Record<string, unknown>) : undefined;
    this.calls.push({ args, body });
    const ok = (v?: unknown) => ({ exitCode: 0, stderr: "", stdout: v ? JSON.stringify(v) : "" });
    if (args[0] === "create") {
      await this.beforeCreate?.();
      const item = structuredClone(body) as unknown as Resource;
      item.metadata.uid = `uid-${this.calls.length}`;
      item.spec ??= {};
      item.status = {};
      if (item.kind === "PersistentVolumeClaim") item.status["phase"] = "Pending";
      if (item.kind === "Pod") {
        this.podCreates++;
        if (this.mutatePod)
          item.spec["containers"] = [
            { name: "storage-check", image, command: ["/bin/sh", "-c", "exit 0"] },
          ];
        item.status["phase"] = this.failFirstPod && this.podCreates === 1 ? "Failed" : "Pending";
      }
      this.resources.set(this.key(item.kind, item.metadata.name), item);
      if (item.kind === "Namespace" && this.loseNamespaceResponse) {
        this.loseNamespaceResponse = false;
        throw new Error("Infrastructure command timed out; outcome is unconfirmed");
      }
      return ok(item);
    }
    if (args[0] === "get" && args[1] === "pods" && args.includes("--all-namespaces")) {
      return ok({
        items: this.helper
          ? [
              {
                apiVersion: "v1",
                kind: "Pod",
                metadata: {
                  name: "helper",
                  namespace: "kube-system",
                  uid: "helper-uid",
                  labels: {},
                },
                spec: { env: [{ name: "API_KEY", value: "secret-sentinel" }] },
                status: {
                  phase: "Running",
                  containerStatuses: [
                    {
                      name: "helper-pod",
                      state: { running: { startedAt: "2026-10-21T00:00:00Z" } },
                      lastState: { terminated: { message: "secret-sentinel" } },
                    },
                  ],
                },
              },
            ]
          : [],
      });
    }
    if (args[0] === "get" && args[1]?.startsWith("pods,pvc,secrets,"))
      return ok({
        items: this.foreignSecret
          ? [
              {
                apiVersion: "v1",
                kind: "Secret",
                metadata: { name: "foreign", uid: "foreign", labels: {} },
              },
            ]
          : [],
      });
    if (args[0] === "get") {
      const kind = args[1] === "pv" ? "PersistentVolume" : argAt(args, 1);
      const item = this.resources.get(this.key(kind, argAt(args, 2)));
      if (!item) return ok();
      if (
        kind === "Namespace" &&
        this.replaceNamespace &&
        [...this.resources.values()].some(
          (v) => v.kind === "Pod" && v.status["phase"] === "Succeeded",
        )
      )
        item.metadata.uid = "replacement";
      if (kind === "PersistentVolumeClaim" && !this.pending) {
        item.status["phase"] = "Bound";
        const name = `pvc-${item.metadata.uid}`;
        item.spec["volumeName"] = name;
        if (!this.resources.has(this.key("PersistentVolume", name)))
          this.resources.set(this.key("PersistentVolume", name), {
            apiVersion: "v1",
            kind: "PersistentVolume",
            metadata: { name, uid: "volume-uid", labels: {} },
            status: {},
            spec: {
              claimRef: {
                uid: this.foreignVolume ? "foreign-claim" : item.metadata.uid,
                name: item.metadata.name,
                namespace: item.metadata.namespace,
              },
              persistentVolumeReclaimPolicy: this.retainedPolicy ? "Retain" : "Delete",
            },
          });
      }
      if (kind === "Pod" && !this.pending && item.status["phase"] !== "Failed") {
        item.status["phase"] = this.neverComplete ? "Running" : "Succeeded";
        item.status["containerStatuses"] = [
          {
            name: "storage-check",
            state: {
              terminated: { exitCode: 0, reason: "Completed", finishedAt: "2026-10-21T00:00:02Z" },
            },
          },
        ];
      }
      return ok(item);
    }
    if (args[0] === "patch") {
      const item = this.resources.get(this.key("PersistentVolume", argAt(args, 2)));
      if (!item) throw new Error("Missing owned test volume");
      const patch = JSON.parse(argAt(args, args.indexOf("-p") + 1)) as Array<{
        path: string;
        value: unknown;
      }>;
      expect(patch[0]).toMatchObject({ path: "/metadata/uid", value: item.metadata.uid });
      expect(patch[1]).toMatchObject({
        path: "/spec/claimRef/uid",
        value: (item.spec["claimRef"] as { uid: string }).uid,
      });
      item.spec["persistentVolumeReclaimPolicy"] = "Delete";
      return ok();
    }
    if (args[0] === "delete") {
      const parts = argAt(args, args.indexOf("--raw") + 1).split("/");
      const p = parts.at(-2);
      const kind =
        p === "pods"
          ? "Pod"
          : p === "persistentvolumeclaims"
            ? "PersistentVolumeClaim"
            : "Namespace";
      const key = this.key(kind, argAt(parts, parts.length - 1));
      const item = this.resources.get(key);
      if (!item) throw new Error("Missing owned test resource");
      expect(body?.["preconditions"]).toEqual({ uid: item.metadata.uid });
      this.resources.delete(key);
      if (kind === "PersistentVolumeClaim") {
        if (!this.keepVolume)
          this.resources.delete(this.key("PersistentVolume", String(item.spec["volumeName"])));
        if (this.loseClaimDeletionResponse) {
          this.loseClaimDeletionResponse = false;
          throw new Error("Infrastructure command timed out; outcome is unconfirmed");
        }
      }
      return ok();
    }
    throw new Error(`Unexpected ${args.join(" ")}`);
  }
  run: typeof runCommand = (argv, input) => this.invoke(argv, input);
}

async function fx(run: (dir: string, c: Cluster) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "kabiro-storage-readiness-"));
  try {
    await run(dir, new Cluster());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const opts = (stateDirectory: string) => ({
  stateDirectory,
  image,
  timeoutMS: 100,
  cleanupTimeoutMS: 100,
  intervalMS: 1,
});

test("RWO write/read check, cleanup, non-caching, cold/serial deadlines, and expired Namespace cleanup", () =>
  fx(async (dir, c) => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      c.beforeCreate = async () => {
        expect((await readJSON(intentPath(dir))).id).toBeTruthy();
        if (c.calls.at(-1)?.body?.["kind"] === "Pod") now += 200_000;
      };
      const first = await check({ stateDirectory: dir, image, intervalMS: 1 }, c.run);
      expect(await readJSON(first.diagnosticFile)).toMatchObject({
        verified: true,
        cleanupConfirmed: true,
      });
      expect(c.resources.size).toBe(0);
      const pod = c.calls.find((x) => x.body?.["kind"] === "Pod")?.body;
      expect(pod?.["spec"]).toMatchObject({
        automountServiceAccountToken: false,
        securityContext: { runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000 },
        volumes: [{ persistentVolumeClaim: { claimName: "runtime-data" } }],
        containers: [{ image, securityContext: { readOnlyRootFilesystem: true } }],
      });
      expect(JSON.stringify(pod)).toContain("sync -d /data/kabiro-storage-check; test");
      await expect(readFile(intentPath(dir))).rejects.toMatchObject({ code: "ENOENT" });

      c.beforeCreate = undefined;
      const serialCmd: typeof runCommand = async (argv, input, limits) => {
        if (limits?.timeoutMS === 1)
          throw new Error("Infrastructure command timed out; outcome is unconfirmed");
        const res = await c.run(argv, input, limits);
        if (argv.includes("delete")) now += 90_000;
        return res;
      };
      const second = await check({ stateDirectory: dir, image, intervalMS: 1 }, serialCmd);
      expect(second.checkID).not.toBe(first.checkID);
      expect([c.podCreates, c.resources.size]).toEqual([2, 0]);

      // Expired Namespace cleanup deadline reports cleanly without calling expired commands.
      let expiredCalls = 0;
      const nsExpireCmd: typeof runCommand = async (argv, input, limits) => {
        if (limits?.timeoutMS === 1) {
          expiredCalls++;
          throw new Error("Infrastructure command timed out; outcome is unconfirmed");
        }
        const res = await c.run(argv, input, limits);
        const path = argv[argv.indexOf("--raw") + 1];
        if (argv.includes("delete") && path?.match(/^\/api\/v1\/namespaces\/[^/]+$/)) now += 101;
        return res;
      };
      await expect(check(opts(dir), nsExpireCmd)).rejects.toThrow(
        "Namespace cleanup is not confirmed",
      );
      expect(expiredCalls).toBe(0);
      expect((await readJSON(intentPath(dir))).cleanupIntended).toBe(true);
    } finally {
      clock.mockRestore();
    }
  }));

test.each([
  [
    "still-Running Pod",
    (c: Cluster) => {
      c.neverComplete = true;
    },
    "readiness was not confirmed",
    (c: Cluster) => expect(c.calls.some((x) => x.args[0] === "delete")).toBe(false),
  ],
  [
    "foreign backing volume",
    (c: Cluster) => {
      c.foreignVolume = true;
      c.retainedPolicy = true;
    },
    "volume identity differs",
    (c: Cluster) =>
      expect(c.calls.some((x) => ["patch", "delete"].includes(x.args[0] ?? ""))).toBe(false),
  ],
  [
    "replaced Namespace",
    (c: Cluster) => {
      c.replaceNamespace = true;
    },
    "identity or ownership changed",
    (c: Cluster) =>
      expect([c.calls.some((x) => x.args[0] === "delete"), c.resources.size]).toEqual([false, 4]),
  ],
  [
    "mutated Pod command",
    (c: Cluster) => {
      c.mutatePod = true;
    },
    "differs from its retained intent",
    (c: Cluster) => expect(c.calls.some((x) => x.args[0] === "delete")).toBe(false),
  ],
  [
    "remaining volume",
    (c: Cluster) => {
      c.keepVolume = true;
    },
    "volume cleanup is not confirmed",
    async (_c: Cluster, d: string) =>
      expect(await readJSON(intentPath(d))).toMatchObject({
        cleanupIntended: true,
        volume: { uid: "volume-uid" },
      }),
  ],
  [
    "foreign Secret",
    (c: Cluster) => {
      c.foreignSecret = true;
    },
    "unexpected resources",
    (c: Cluster) =>
      expect([
        c.calls.some((x) => x.args[0] === "delete" && x.args[2]?.endsWith("/namespaces")),
        [...c.resources.values()].some((i) => i.kind === "Namespace"),
      ]).toEqual([false, true]),
  ],
] as const)("fails closed on %s", (_, setup, err, verify) =>
  fx(async (dir, c) => {
    setup(c);
    await expect(check(opts(dir), c.run)).rejects.toThrow(err);
    await verify(c, dir);
  }),
);

test("unbound claim redacts diagnostics and resumes; lost Namespace create and Retain policy settle cleanly", async () => {
  await fx(async (dir, c) => {
    c.pending = true;
    c.helper = true;
    await expect(check(opts(dir), c.run)).rejects.toThrow("readiness was not confirmed");
    const intent = await readJSON(intentPath(dir));
    const diag = await readJSON(join(dir, "storage-readiness-diagnostic.json"));
    expect(intent).toMatchObject({ cleanupIntended: false });
    expect(c.calls.some((x) => x.args[0] === "delete")).toBe(false);
    expect(diag.snapshots[0]).toMatchObject({
      claim: { phase: "Pending" },
      helpers: [{ phase: "Running", actual: { Status: "exited", ExitCode: 1 } }],
    });
    expect(JSON.stringify(diag)).not.toContain("secret-sentinel");
    c.pending = false;
    const res = await check(opts(dir), c.run);
    expect(res.checkID).toBe(intent.id);
    expect(c.calls.filter((x) => x.args[0] === "create")).toHaveLength(3);
    const failDiag = await readJSON(join(dir, "storage-readiness-failure.json"));
    expect(failDiag).toMatchObject({ checkID: intent.id, verified: false });
    expect(failDiag.snapshots[0].helpers[0].actual.ExitCode).toBe(1);
    expect(JSON.stringify(failDiag)).not.toContain("secret-sentinel");
  });

  await fx(async (dir, c) => {
    c.loseNamespaceResponse = true;
    c.retainedPolicy = true;
    const res = await check(opts(dir), c.run);
    expect(res.checkID).toBeTruthy();
    expect([
      c.calls.filter((x) => x.args[0] === "create").length,
      c.calls.filter((x) => x.args[0] === "patch").length,
      c.resources.size,
    ]).toEqual([3, 1, 0]);
  });
});

test("unconfirmed claim deletion & delayed reclaimer resume exact cleanup; changes require a new probe", async () => {
  await fx(async (dir, c) => {
    c.loseClaimDeletionResponse = true;
    await expect(check(opts(dir), c.run)).rejects.toThrow("readiness was not confirmed");
    const prev = await readJSON(intentPath(dir));
    expect(prev.cleanupIntended).toBe(true);
    expect((await check(opts(dir), c.run)).checkID).toBe(prev.id);
    expect([c.podCreates, c.resources.size]).toEqual([1, 0]);

    c.keepVolume = true;
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    c.run = async (args, input) => {
      const res = await c.invoke(args, input);
      if (
        c.keepVolume &&
        args.includes("PersistentVolume") &&
        !c.resources.has(c.key("PersistentVolumeClaim", "runtime-data"))
      )
        now += 101;
      return res;
    };
    try {
      await expect(check(opts(dir), c.run)).rejects.toThrow("volume cleanup is not confirmed");
      const ret = await readJSON(intentPath(dir));
      c.resources.delete(c.key("PersistentVolume", ret.volume.name));
      c.keepVolume = false;
      c.beforeCreate = async () => {
        throw new Error("Second probe forbidden");
      };
      const done = await check(opts(dir), c.run);
      expect([done.checkID, c.podCreates, c.resources.size]).toEqual([ret.id, 2, 0]);
      expect(await readJSON(done.diagnosticFile)).toMatchObject({
        checkID: ret.id,
        verified: true,
        cleanupConfirmed: true,
      });
    } finally {
      clock.mockRestore();
    }
  });

  for (const mode of ["image", "storage-class", "missing-receipt"] as const) {
    await fx(async (dir, c) => {
      c.loseClaimDeletionResponse = true;
      await expect(check(opts(dir), c.run)).rejects.toThrow("readiness was not confirmed");
      const prev = await readJSON(intentPath(dir));
      const prevSC = process.env["KABIRO_STORAGE_CLASS"];
      if (mode === "storage-class") process.env["KABIRO_STORAGE_CLASS"] = "different-storage";
      if (mode === "missing-receipt") {
        delete prev.writeVerified;
        await writeFile(intentPath(dir), JSON.stringify(prev));
      }
      try {
        const nextImg = `registry.invalid/runtime-host@sha256:${"b".repeat(64)}`;
        const res = await check({ ...opts(dir), image: mode === "image" ? nextImg : image }, c.run);
        expect(res.checkID).not.toBe(prev.id);
        const claims = c.calls.filter(
          (x) => x.args[0] === "create" && x.body?.["kind"] === "PersistentVolumeClaim",
        );
        expect([c.podCreates, claims.length]).toEqual([2, 2]);
        if (mode === "storage-class")
          expect(claims[1]?.body?.["spec"]).toMatchObject({
            storageClassName: "different-storage",
          });
      } finally {
        if (prevSC === undefined) delete process.env["KABIRO_STORAGE_CLASS"];
        else process.env["KABIRO_STORAGE_CLASS"] = prevSC;
      }
    });
  }
});

test("forged receipt fails closed, failed probe reuses claim, and explicit dispose settles safely", () =>
  fx(async (dir, c) => {
    await dispose(dir, c.run);
    expect(c.calls).toHaveLength(0);

    c.pending = true;
    await expect(check(opts(dir), c.run)).rejects.toThrow("readiness was not confirmed");
    const creates = c.calls.filter((x) => x.args[0] === "create").length;
    await expect(dispose(dir, c.run)).rejects.toThrow("must settle before cleanup");
    expect(c.calls.filter((x) => x.args[0] === "create")).toHaveLength(creates);

    const saved = await readJSON(intentPath(dir));
    await writeFile(
      intentPath(dir),
      JSON.stringify({ ...saved, writeVerified: true, cleanupIntended: true }),
    );
    const before = c.calls.length;
    await expect(check(opts(dir), c.run)).rejects.toThrow(
      "missing its original resource identities",
    );
    expect(c.calls).toHaveLength(before);

    await writeFile(intentPath(dir), JSON.stringify(saved));
    c.pending = false;
    await dispose(dir, c.run);
    expect(c.resources.size).toBe(0);

    c.failFirstPod = true;
    c.podCreates = 0;
    const claimsBefore = c.calls.filter(
      (x) => x.args[0] === "create" && x.body?.["kind"] === "PersistentVolumeClaim",
    ).length;
    await expect(check(opts(dir), c.run)).rejects.toThrow("write/read check failed");
    expect(c.podCreates).toBe(1);
    const failedIntent = await readJSON(intentPath(dir));
    const retried = await check(opts(dir), c.run);
    expect([retried.checkID, c.podCreates]).toEqual([failedIntent.id, 2]);
    expect(
      c.calls.filter((x) => x.args[0] === "create" && x.body?.["kind"] === "PersistentVolumeClaim"),
    ).toHaveLength(claimsBefore + 1);
  }));
