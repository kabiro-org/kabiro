import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { developerIDEIdentity } from "#domain/workspace";
import { fixtureValue } from "../../../test/fixtures/value";
import {
  createDeveloperIDEClient,
  invalidateDeveloperIDEEndpoint,
  validateDeveloperIDEObservation,
} from "./developer-ide";
import {
  createDeveloperIDEKubernetesClient,
  DeveloperIDEObservationUnavailableError,
} from "./developer-ide-kubernetes";
import { renderDeveloperIDEResources } from "./developer-ide-manifest";
import { startServiceForward } from "./service-forward";

const k8s = createDeveloperIDEKubernetesClient;
const ok = (v: unknown) => ({ stdout: JSON.stringify(v), stderr: "", exitCode: 0 });
const fail = (stderr: string) => ({ stdout: "", stderr, exitCode: 1 });
const URL44 = "http://127.0.0.1:4400";

const input = {
  identity: developerIDEIdentity(
    "11111111-1111-4111-8111-111111111111",
    1,
    "22222222-2222-4222-8222-222222222222",
  ),
  image: `registry.invalid/ide@sha256:${"1".repeat(64)}`,
  namespaceUID: "namespace",
  podUID: "pod",
};

const intended = renderDeveloperIDEResources(input);
const intendedNs = fixtureValue(
  intended.find((i) => i.kind === "Namespace"),
  "Namespace",
);
const intendedPod = fixtureValue(
  intended.find((i) => i.kind === "Pod"),
  "Pod",
);

const readyPod = (req: typeof input, podIP?: string) => {
  const pod = fixtureValue(
    renderDeveloperIDEResources(req).find((i) => i.kind === "Pod"),
    "Pod",
  );
  return {
    ...pod,
    metadata: { ...pod.metadata, uid: req.podUID },
    status: {
      phase: "Running",
      ...(podIP ? { podIP } : {}),
      conditions: [{ type: "Ready", status: "True" }],
    },
  };
};

const nsClient = (uid = () => input.namespaceUID, onGet?: () => void) =>
  k8s(async (args) => {
    if (args[0] === "get") onGet?.();
    return ok({ ...intendedNs, metadata: { ...intendedNs.metadata, uid: uid() } });
  });

function forwardFx() {
  const obs = JSON.stringify(readyPod(input));
  const inv = Promise.withResolvers<string | null>();
  const validating = Promise.withResolvers<void>();
  type Conn = {
    ready: ReturnType<typeof Promise.withResolvers<string>>;
    exit: ReturnType<typeof Promise.withResolvers<number>>;
    stopping: ReturnType<typeof Promise.withResolvers<void>>;
    cancel: AbortController;
    kills: number;
  };
  const opened: Conn[] = [];
  const waiters = new Map<number, ReturnType<typeof Promise.withResolvers<Conn>>>();
  let reads = 0,
    defer = true,
    autoReady = false,
    absent = false,
    nsUID = input.namespaceUID,
    podUID = input.podUID;
  const client = createDeveloperIDEClient(
    nsClient(() => nsUID),
    async (args) => {
      if (args[0] === "delete") return "";
      reads++;
      validating.resolve();
      if (absent) return null;
      return defer
        ? inv.promise
        : JSON.stringify({
            ...JSON.parse(obs),
            metadata: { ...intendedPod.metadata, uid: podUID },
          });
    },
    () => {
      const c: Conn = {
        ready: Promise.withResolvers<string>(),
        exit: Promise.withResolvers<number>(),
        stopping: Promise.withResolvers<void>(),
        cancel: new AbortController(),
        kills: 0,
      };
      opened.push(c);
      waiters.get(opened.length - 1)?.resolve(c);
      if (autoReady) c.ready.resolve(URL44);
      return {
        endpoint: c.ready.promise,
        cancel: c.cancel,
        child: {
          exited: c.exit.promise,
          kill() {
            c.kills++;
            c.stopping.resolve();
          },
        },
      };
    },
  );
  return {
    client,
    opened,
    validating: validating.promise,
    reads: () => reads,
    setAbsent: (v: boolean) => {
      absent = v;
    },
    replace: (field: "namespaceUID" | "podUID") => {
      if (field === "namespaceUID") nsUID = "replacement";
      else podUID = "replacement";
    },
    waitFor(i: number) {
      if (opened[i]) return Promise.resolve(opened[i]);
      const w = Promise.withResolvers<Conn>();
      waiters.set(i, w);
      return w.promise;
    },
    release() {
      defer = false;
      inv.resolve(obs);
    },
    autoReady: () => {
      autoReady = true;
    },
    readyAll: () => {
      for (const c of opened) c.ready.resolve(URL44);
    },
  };
}

async function withForwardFx(
  fn: (f: ReturnType<typeof forwardFx>) => Promise<void>,
  release = false,
) {
  const f = forwardFx();
  if (release) f.release();
  try {
    await fn(f);
  } finally {
    f.client.close();
  }
}

test.each(["namespaceUID", "podUID", "unrecorded-namespace"] as const)(
  "IDE forward: replacement during opening closes and joins before rejection (%s)",
  (scenario) =>
    withForwardFx(async (f) => {
      let settled = false;
      const req = scenario === "unrecorded-namespace" ? { ...input, namespaceUID: null } : input;
      const pending = f.client.endpoint(req).finally(() => {
        settled = true;
      });
      void pending.catch(() => {});
      try {
        const c = await f.waitFor(0);
        f.replace(scenario === "unrecorded-namespace" ? "namespaceUID" : scenario);
        c.ready.resolve(URL44);
        await Promise.race([c.stopping.promise, pending]);
        expect([c.kills, c.cancel.signal.aborted, settled]).toEqual([1, true, false]);
        c.exit.resolve(0);
        await expect(pending).rejects.toThrow("differs");
        expect([f.reads(), f.opened.length]).toEqual([2, 1]);
      } finally {
        for (const c of f.opened) c.exit.resolve(0);
        await pending.catch(() => {});
      }
    }, true),
);

test("IDE forward: concurrent endpoints share validation, readiness failure cleans up, child exit reconnects", () =>
  withForwardFx(async (f) => {
    const [p1, p2] = [f.client.endpoint(input), f.client.endpoint(input)];
    await f.validating;
    f.release();
    const c0 = await f.waitFor(0);
    f.readyAll();
    expect(await Promise.all([p1, p2])).toEqual([URL44, URL44]);
    expect([f.reads(), f.opened.length]).toEqual([2, 1]);

    c0.exit.resolve(0);
    await Promise.resolve();
    expect([c0.cancel.signal.aborted, c0.kills]).toEqual([true, 0]);
    const failP = f.client.endpoint(input);
    const c1 = await f.waitFor(1);
    c1.ready.reject(new Error("Developer IDE connection exceeded its deadline"));
    c1.exit.resolve(0);
    await expect(failP).rejects.toThrow("Developer IDE connection exceeded its deadline");
    expect([c1.kills, c1.cancel.signal.aborted]).toEqual([1, true]);

    const retry = f.client.endpoint(input);
    const c2 = await f.waitFor(2);
    c2.ready.resolve(URL44);
    await retry;
    expect([f.reads(), c2.kills]).toEqual([5, 0]);
  }));

test.each(["close", "stop"] as const)(
  "IDE forward: %s invalidates validation and owns pending forwards without disrupting reconnect",
  async (action) => {
    await withForwardFx(async (f) => {
      const p = f.client.endpoint(input).then(
        () => "connected",
        () => "closed",
      );
      await f.validating;
      if (action === "close") f.client.close();
      else {
        f.setAbsent(true);
        await f.client.stop(input);
      }
      f.autoReady();
      f.release();
      expect(await p).toBe("closed");
      await f.client.observe(input);
      expect(f.opened).toHaveLength(0);
    });

    await withForwardFx(async (f) => {
      const p = f.client.endpoint(input).then(
        () => "connected",
        () => "closed",
      );
      const old = await f.waitFor(0);
      if (action === "close") f.client.close();
      else {
        f.setAbsent(true);
        await f.client.stop(input);
        f.setAbsent(false);
      }
      expect([old.kills, old.cancel.signal.aborted, await p]).toEqual([1, true, "closed"]);
      old.ready.resolve(URL44);
      const reconn = f.client.endpoint(input);
      const cur = await f.waitFor(1);
      cur.ready.resolve(URL44);
      await reconn;
      old.exit.resolve(0);
      await Promise.resolve();
      await f.client.endpoint(input);
      expect([f.opened.length, cur.kills, old.kills]).toEqual([2, 0, 1]);
    }, true);
  },
);

test.each(["namespaceUID", "podUID", "image"] as const)(
  "IDE forward: retained forward cannot bypass changed %s",
  (field) =>
    withForwardFx(async (f) => {
      const p = f.client.endpoint(input);
      const cur = await f.waitFor(0);
      cur.ready.resolve(URL44);
      await p;
      const val = field === "image" ? `registry.invalid/ide@sha256:${"2".repeat(64)}` : "changed";
      await expect(f.client.endpoint({ ...input, [field]: val })).rejects.toThrow("differs");
      expect([f.reads(), f.opened.length, cur.kills]).toEqual([3, 1, 0]);
      await f.client.endpoint(input);
      expect(f.reads()).toBe(3);
    }, true),
);

test("IDE forward: stopping one generation preserves another generation's forward", async () => {
  const next = {
    ...input,
    identity: developerIDEIdentity(input.identity.userID, 2, input.identity.resourceID),
    podUID: "next-pod",
  };
  const pods = new Map([input, next].map((r) => [r.identity.podName, readyPod(r)] as const));
  const opened: Array<{ podName: string; cancel: AbortController; kills: number }> = [];
  const client = createDeveloperIDEClient(
    nsClient(),
    async (args, body) => {
      if (args[0] === "delete") {
        expect((body as { preconditions: { uid: string } }).preconditions.uid).toBe(input.podUID);
        pods.delete(input.identity.podName);
        return "";
      }
      const pod = pods.get(args[2] ?? "");
      return pod ? JSON.stringify(pod) : null;
    },
    (_ns, podName) => {
      const owned = { podName, cancel: new AbortController(), kills: 0 };
      opened.push(owned);
      return {
        endpoint: Promise.resolve(URL44),
        cancel: owned.cancel,
        child: {
          exited: Promise.withResolvers<number>().promise,
          kill: () => {
            owned.kills++;
          },
        },
      };
    },
  );
  try {
    await Promise.all([client.endpoint(input), client.endpoint(next)]);
    await client.stop(input);
    expect([
      opened[0]?.kills,
      opened[0]?.cancel.signal.aborted,
      opened[1]?.kills,
      opened[1]?.cancel.signal.aborted,
    ]).toEqual([1, true, 0, false]);
    await client.endpoint(next);
    expect([opened.length, pods.has(next.identity.podName)]).toEqual([2, true]);
  } finally {
    client.close();
  }
});

test("IDE cache: in-cluster endpoint caches Pod IP with TTL, invalidation and bounded capacity", async () => {
  let nowMS = 1_000,
    podIP = "10.244.0.15",
    podReads = 0,
    nsReads = 0,
    absent = false;
  const client = createDeveloperIDEClient(
    nsClient(
      () => input.namespaceUID,
      () => nsReads++,
    ),
    async (args) => {
      if (args[0] === "delete") {
        absent = true;
        return "";
      }
      podReads++;
      return absent ? null : JSON.stringify(readyPod(input, podIP));
    },
    undefined,
    { inCluster: () => true, now: () => nowMS, endpointCacheTTLMS: 15_000 },
  );
  try {
    expect(await Promise.all([client.endpoint(input), client.endpoint(input)])).toEqual([
      "http://10.244.0.15:4400",
      "http://10.244.0.15:4400",
    ]);
    expect([podReads, nsReads]).toEqual([1, 1]);
    nowMS += 14_999;
    expect(await client.endpoint(input)).toBe("http://10.244.0.15:4400");
    expect(podReads).toBe(1);
    expect((await client.observe(input))?.podIP).toBe("10.244.0.15");
    expect(podReads).toBe(2);
    await expect(client.endpoint({ ...input, podUID: "different-pod" })).rejects.toThrow("differs");
    nowMS += 1;
    podIP = "10.244.0.22";
    expect(await client.endpoint(input)).toBe("http://10.244.0.22:4400");
    podIP = "10.244.0.33";
    client.invalidateEndpoint?.(input.identity.userID, input.identity.epoch);
    expect(await client.endpoint(input)).toBe("http://10.244.0.33:4400");
    podIP = "10.244.0.44";
    invalidateDeveloperIDEEndpoint(input.identity.userID, input.identity.epoch);
    expect(await client.endpoint(input)).toBe("http://10.244.0.44:4400");
    podIP = "10.244.0.55";
    await client.prepare(input);
    expect(await client.endpoint(input)).toBe("http://10.244.0.55:4400");
    expect(podReads).toBe(8);
    await client.stop(input);
    await expect(client.endpoint(input)).rejects.toThrow("not ready");
  } finally {
    client.close();
  }

  nowMS = 1_000;
  let capReads = 0;
  const reqs = [1, 2, 3].map((ep) => ({
    ...input,
    identity: developerIDEIdentity(input.identity.userID, ep, input.identity.resourceID),
    podUID: `pod-${ep}`,
  }));
  const pods = new Map(
    reqs.map(
      (r, i) => [r.identity.podName, JSON.stringify(readyPod(r, `10.244.1.${i + 1}`))] as const,
    ),
  );
  const bounded = createDeveloperIDEClient(
    nsClient(),
    async (a) => {
      capReads++;
      return pods.get(a[2] ?? "") ?? null;
    },
    undefined,
    {
      inCluster: () => true,
      now: () => nowMS,
      endpointCacheTTLMS: 15_000,
      endpointCacheMaxEntries: 2,
    },
  );
  try {
    const [r1, r2, r3] = reqs as [typeof input, typeof input, typeof input];
    expect(await bounded.endpoint(r1)).toBe("http://10.244.1.1:4400");
    expect(await bounded.endpoint(r2)).toBe("http://10.244.1.2:4400");
    expect(await bounded.endpoint(r3)).toBe("http://10.244.1.3:4400");
    expect(capReads).toBe(3);
    expect([await bounded.endpoint(r2), await bounded.endpoint(r3), capReads]).toEqual([
      "http://10.244.1.2:4400",
      "http://10.244.1.3:4400",
      3,
    ]);
    expect([await bounded.endpoint(r1), capReads]).toEqual(["http://10.244.1.1:4400", 4]);
    nowMS += 20_000;
    expect([await bounded.endpoint(r1), capReads]).toEqual(["http://10.244.1.1:4400", 5]);
  } finally {
    bounded.close();
  }
});

const k8sRes = renderDeveloperIDEResources({
  identity: input.identity,
  image: `registry.test/editor@sha256:${"a".repeat(64)}`,
  namespaceUID: null,
  podUID: null,
});
const k8sNs = fixtureValue(
  k8sRes.find((i) => i.kind === "Namespace"),
  "Namespace",
);
const observed = { metadata: { ...k8sNs.metadata, uid: "original-namespace" } };
const ownership = { ownerID: input.identity.userID, uid: "original-namespace" };

test("IDE identity, manifest bounds, incompatible fencing, and observation validation", async () => {
  const id = (ep: number) =>
    developerIDEIdentity(input.identity.userID, ep, input.identity.resourceID);
  expect([id(1), id(2).namespace]).toEqual([input.identity, input.identity.namespace]);
  expect(id(2).podName).not.toBe(input.identity.podName);
  for (const ep of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => id(ep)).toThrow();
  expect(() => developerIDEIdentity("../another-user", 1, input.identity.resourceID)).toThrow();
  expect(() => developerIDEIdentity(input.identity.userID, 1, "../another-service")).toThrow();
  expect(intendedPod.spec.containers[0]?.resources).toEqual({
    requests: { cpu: "50m", memory: "256Mi" },
    limits: { cpu: "1", memory: "768Mi" },
  });
  expect(JSON.stringify(intended)).not.toMatch(
    /Secret|PersistentVolumeClaim|hostPath|docker.sock|opencode|repository|token/,
  );
  expect(() => renderDeveloperIDEResources({ ...input, image: "ide:latest" })).toThrow(
    "pinned by digest",
  );

  const otherPod = {
    ...intendedPod,
    metadata: { ...intendedPod.metadata, uid: "other-pod" },
    spec: {
      ...intendedPod.spec,
      containers: [{ ...intendedPod.spec.containers[0], image: `other@sha256:${"2".repeat(64)}` }],
    },
  };
  const calls: string[] = [];
  const client = createDeveloperIDEClient(
    k8s(async (a) => {
      if (a[0] !== "get") throw new Error("Must not mutate");
      return ok({ ...intendedNs, metadata: { ...intendedNs.metadata, uid: "namespace" } });
    }),
    async (a) => {
      calls.push(fixtureValue(a[0], "a[0]"));
      if (a[0] !== "get") throw new Error("Must not delete");
      return JSON.stringify(otherPod);
    },
  );
  try {
    const unrec = { ...input, podUID: null };
    await expect(client.prepare(unrec)).rejects.toThrow("differs from persisted intent");
    await client.stop(unrec);
    await expect(client.stop(input)).rejects.toThrow("differs from persisted intent");
    expect(calls).toEqual(["get", "get", "get"]);
  } finally {
    client.close();
  }

  const ns = { uid: "namespace", labels: intendedNs.metadata.labels };
  const pod = readyPod(input);
  const validate = validateDeveloperIDEObservation;
  expect(validate(input, ns, pod)).toEqual({
    namespaceUID: "namespace",
    podUID: "pod",
    ready: true,
    failed: false,
  });
  for (const bad of [
    { ...pod, metadata: { ...pod.metadata, uid: "replacement" } },
    {
      ...pod,
      metadata: {
        ...pod.metadata,
        labels: { ...pod.metadata.labels, "kabiro.dev/editor-epoch": "2" },
      },
    },
    { ...pod, spec: { ...pod.spec, hostNetwork: true } },
    { ...pod, spec: { ...pod.spec, initContainers: [{ image: input.image }] } },
    {
      ...pod,
      spec: {
        ...pod.spec,
        containers: [{ ...pod.spec.containers[0], env: [{ name: "TOKEN", value: "forbidden" }] }],
      },
    },
    { ...pod, spec: { ...pod.spec, volumes: [{ name: "home", hostPath: { path: "/" } }] } },
  ])
    expect(() => validate(input, ns, bad)).toThrow("differs");
  expect(() => validate(input, { ...ns, uid: "other" }, pod)).toThrow("ownership");
  expect(() => validate(input, { ...ns, labels: {} }, pod)).toThrow("ownership");
});

test.each([
  ["ImagePullBackOff", true],
  ["ErrImagePull", false],
  ["CrashLoopBackOff", true],
  ["CreateContainerConfigError", true],
  ["InvalidImageName", true],
  ["ContainerCreating", false],
  ["PodInitializing", false],
] as const)(
  "IDE observation classifies container waiting reason %s as failed=%s",
  (reason, expectedFailed) => {
    const ns = { uid: "namespace", labels: intendedNs.metadata.labels };
    const pendingPod = {
      ...readyPod(input),
      status: {
        phase: "Pending",
        conditions: [{ type: "Ready", status: "False" }],
        containerStatuses: [{ state: { waiting: { reason } } }],
      },
    };
    expect(validateDeveloperIDEObservation(input, ns, pendingPod)).toEqual({
      namespaceUID: "namespace",
      podUID: "pod",
      ready: false,
      failed: expectedFailed,
    });
  },
);

test("IDE K8s client creates hardened Namespace+Pod, blocks conflicts/lost replies/bad namespaces, classifies errors", async () => {
  const calls: { args: string[]; input?: string }[] = [];
  const client = k8s(async (args, raw) => {
    calls.push({ args, ...(raw === undefined ? {} : { input: raw }) });
    if (args[0] === "get") return fail("NotFound");
    const r = JSON.parse(raw ?? "null");
    return ok({ ...r, metadata: { ...r.metadata, uid: `owned-${r.kind}` } });
  });
  expect(await client.apply(k8sRes)).toEqual({ namespaceUID: "owned-Namespace" });
  expect(calls.map((c) => c.args[0])).toEqual(["get", "create", "create"]);
  const decls = calls.slice(1).map((c) => JSON.parse(c.input ?? "null"));
  expect(decls).toEqual(k8sRes);
  expect(decls[0].metadata.labels).not.toHaveProperty("pod-security.kubernetes.io/enforce");
  expect(JSON.stringify(decls)).not.toMatch(
    /privileged|hostPath|docker\.sock|PersistentVolumeClaim/,
  );
  expect(decls[1].spec.automountServiceAccountToken).toBe(false);
  expect(decls[1].spec.containers[0].securityContext).toMatchObject({
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  });

  const missCalls: string[] = [];
  await expect(
    k8s(async (a) => {
      missCalls.push(a[0] ?? "");
      return fail("NotFound");
    }).apply(k8sRes, ownership),
  ).rejects.toThrow("disappeared");
  expect(missCalls).toEqual(["get"]);

  const confCalls: string[] = [];
  const confC = k8s(async (a) => {
    confCalls.push(a[0] ?? "");
    return a[0] === "get" ? ok(observed) : fail("AlreadyExists");
  });
  await expect(confC.apply(k8sRes, ownership)).rejects.toThrow("unconfirmed");
  expect(confCalls).toEqual(["get", "create"]);

  let touched = 0;
  const guard = k8s(async () => {
    touched++;
    throw Error("must not touch");
  });
  await expect(guard.apply([...k8sRes, ...k8sRes])).rejects.toThrow("exact Namespace");
  const nonEd = renderDeveloperIDEResources({
    identity: { ...input.identity, namespace: `kabiro-box-${"a".repeat(32)}` },
    image: `registry.test/editor@sha256:${"a".repeat(64)}`,
    namespaceUID: null,
    podUID: null,
  });
  await expect(guard.apply(nonEd)).rejects.toThrow("exact Namespace");
  expect(touched).toBe(0);

  for (const sc of ["foreign-owner", "foreign-manager", "replaced", "unrecorded"] as const) {
    const scCalls: string[] = [];
    const scClient = k8s(async (a) => {
      scCalls.push(a[0] ?? "");
      return ok({
        metadata: {
          ...observed.metadata,
          uid: sc === "replaced" ? "replacement" : observed.metadata.uid,
          labels: {
            ...observed.metadata.labels,
            ...(sc === "foreign-owner" ? { "kabiro.dev/runtime-owner": "another-user" } : {}),
            ...(sc === "foreign-manager" ? { "app.kubernetes.io/managed-by": "another-app" } : {}),
          },
        },
      });
    });
    await expect(
      scClient.apply(k8sRes, sc === "unrecorded" ? undefined : ownership),
    ).rejects.toThrow("Refusing");
    expect(scCalls).toEqual(["get"]);
  }

  for (const kind of ["Namespace", "Pod"] as const) {
    const writes: string[] = [];
    const lostC = k8s(async (a, raw) => {
      if (a[0] === "get") return fail("NotFound");
      const d = JSON.parse(raw ?? "null");
      writes.push(d.kind);
      if (d.kind === kind) throw Error("Owned create response lost");
      return ok({ metadata: { uid: "namespace" } });
    });
    await expect(lostC.apply(k8sRes)).rejects.toThrow("Owned create response lost");
    expect(writes).toEqual(kind === "Namespace" ? ["Namespace"] : ["Namespace", "Pod"]);
  }

  for (const msg of [
    "context deadline exceeded",
    "dial tcp: i/o timeout",
    "connection refused",
    "Error from server (ServiceUnavailable)",
    "Infrastructure command timed out; outcome is unconfirmed",
  ]) {
    for (const thrown of [false, true]) {
      const c = k8s(async () => {
        if (thrown) throw Error(msg);
        return fail(msg);
      });
      await expect(c.getNamespace(input.identity.namespace)).rejects.toBeInstanceOf(
        DeveloperIDEObservationUnavailableError,
      );
    }
  }
  for (const msg of [
    "Forbidden",
    "Unauthorized",
    "Infrastructure command output exceeded its bound",
  ]) {
    const c = k8s(async () => fail(msg));
    await expect(c.getNamespace(input.identity.namespace)).rejects.not.toBeInstanceOf(
      DeveloperIDEObservationUnavailableError,
    );
    await expect(c.getNamespace(input.identity.namespace)).rejects.toThrow(msg);
  }
});

test("IDE service-forward runs port-forward, exits when disconnected, and refuses arbitrary targets", async () => {
  async function fwdFx(hold = true) {
    const parent = resolve(".kabiro/test-results/service-forward");
    await mkdir(parent, { recursive: true });
    const dir = await mkdtemp(`${parent}/owned-`);
    const calls = resolve(dir, "arguments");
    const bin = resolve(dir, "kubectl");
    await writeFile(
      bin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${calls}'\nprintf 'Forwarding from 127.0.0.1:32123 -> service\\n'\nexec /bin/sleep ${hold ? 60 : 0}\n`,
      { flag: "wx" },
    );
    await chmod(bin, 0o700);
    const prev = process.env["PATH"];
    return {
      calls: () => readFile(calls, "utf8"),
      start(ns: string, pod: string) {
        try {
          process.env["PATH"] = `${dir}:${prev ?? ""}`;
          return startServiceForward(ns, pod);
        } finally {
          if (prev === undefined) delete process.env["PATH"];
          else process.env["PATH"] = prev;
        }
      },
      startDisconnected(ns: string, pod: string) {
        const worker = resolve(import.meta.dir, "service-forward-process.ts");
        const evalCode = `const { runServiceForward } = await import(${JSON.stringify(worker)}); await new Promise(r => { process.once("disconnect", r); process.disconnect(); }); await runServiceForward(${JSON.stringify([ns, pod])});`;
        return Bun.spawn([process.execPath, "--eval", evalCode], {
          env: { ...process.env, PATH: `${dir}:${prev ?? ""}` },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ipc() {},
        });
      },
      async close(conn?: ReturnType<typeof startServiceForward>) {
        if (conn?.child.exitCode === null) conn.child.kill("SIGTERM");
        if (conn) await conn.child.exited;
        await rm(dir, { recursive: true });
      },
    };
  }

  const ns = `kabiro-editor-${"a".repeat(32)}`;
  const f1 = await fwdFx(false);
  const disc = f1.startDisconnected(ns, "editor-2");
  try {
    await disc.exited;
    await expect(f1.calls()).rejects.toThrow();
  } finally {
    if (disc.exitCode === null) disc.kill();
    await disc.exited;
    await f1.close();
  }

  const f2 = await fwdFx();
  const conn = f2.start(ns, "editor-2");
  try {
    expect(await conn.endpoint).toBe("http://127.0.0.1:32123");
    expect((await f2.calls()).trim().split("\n").slice(-7)).toEqual([
      "port-forward",
      "--address",
      "127.0.0.1",
      "-n",
      ns,
      "pod/editor-2",
      "0:4400",
    ]);
  } finally {
    await f2.close(conn);
  }

  const a32 = "a".repeat(32),
    b32 = "b".repeat(32);
  for (const [badNs, badPod] of [
    [`kabiro-workspace-${"a".repeat(12)}`, "source-1"],
    [`kabiro-box-${a32}`, "source-1"],
    [`kabiro-box-${a32}`, "worker"],
    [`kabiro-box-${a32}`, `source-${b32}-0`],
    [`kabiro-editor-${a32}`, `source-${b32}-1`],
    [`kabiro-editor-${a32}`, "editor-0"],
    [`kabiro-editor-${a32}`, "worker"],
    ["kube-system", `source-${b32}-1`],
  ] as const) {
    const fx = await fwdFx();
    const c = fx.start(badNs, badPod);
    try {
      await expect(c.endpoint).rejects.toThrow("Developer IDE connection closed");
      await expect(fx.calls()).rejects.toThrow();
    } finally {
      await fx.close(c);
    }
  }
});
