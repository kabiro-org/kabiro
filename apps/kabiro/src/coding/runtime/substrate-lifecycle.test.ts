import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules } from "#domain/runtime";
import { parseSystemContract } from "#domain/system-contract";
import { createSubstrateControl, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { createMockSubstrateStore, fixtureRuntime } from "../../../../../test/fixtures/substrate";
import { selectRuntimeOwner } from "./controller";
import {
  executionIdleMS,
  executionQuietMS,
  executionReviewMS,
  type IdlePreemptionCandidate,
  rankIdlePreemptionCandidates,
} from "./idle";
import { drainNativeOperations, trackNativeOperation } from "./native-lock";
import {
  requireDurableROOTFS,
  requireSubstrateActor,
  type SubstrateConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import {
  absentBoundNativeResource,
  applyProjectExecutionPolicy,
  baseTagName,
  boundNativeCreateRejected,
  buildDeclaredAppAssignment,
  clearVerifiedSubstrateMetadataCache,
  deleteNativeResource,
  ensureProjectBaseTag,
  getCachedVerifiedProfile,
  invalidateVerifiedSubstrateMetadata,
  resolveProjectBaseTag,
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { createSubstrateExecContext, egress, profile } from "./substrate-exec-actor";
import {
  type BoundNativeProvisioningFacts,
  boundNativeProvisioningChecks,
  boundNativeProvisioningKinds,
  boundNativeProvisioningResource,
  provisionBoundNativeResources,
  verifyRetainedWorkspaceResources,
} from "./substrate-provisioning";
import { substrateResourceReservation } from "./substrate-resources";
import { renderSubstrateTemplate } from "./substrate-template";
import {
  retainedSubstrateConfiguration,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-workspaces";

type Kind = (typeof boundNativeProvisioningKinds)[number];

const EDITOR_PRINCIPAL = "user:system:serviceaccount:owned:kabiro-control";
const WORKLOAD_IMAGE = `registry.test/native@sha256:${"a".repeat(64)}`;
const ATTEMPTED = new Date("2026-11-20T12:00:00Z");

const emptyFacts = (): BoundNativeProvisioningFacts => ({
  atespace: null,
  policy: null,
  template: null,
  atespaceAttemptedAt: null,
  policyAttemptedAt: null,
  templateAttemptedAt: null,
  atespaceRejected: false,
  policyRejected: false,
  templateRejected: false,
});

const renderTestTemplate = (
  atespace: string,
  opts: {
    name?: string;
    projectId?: string;
    workloadImage?: string;
    workerSelector?: Record<string, string>;
  } = {},
) =>
  renderSubstrateTemplate(
    atespace,
    {
      workloadImage: opts.workloadImage ?? WORKLOAD_IMAGE,
      workerSelector: opts.workerSelector ?? { "kabiro.dev/deployment": "owned" },
    },
    nativeProjectBootstrap(opts.projectId ? { projectId: opts.projectId } : undefined),
    nativeProjectDefinition,
    opts.name,
  );

const makeFactsStore = (
  facts: BoundNativeProvisioningFacts,
  at = ATTEMPTED,
  onRemember?: (k: Kind, val: typeof boundNativeProvisioningResource._output) => void,
) => ({
  read: async () => structuredClone(facts),
  authorize: async () => {},
  dispatch: async (k: Kind) => {
    facts[`${k}AttemptedAt`] = at;
  },
  reject: async (k: Kind) => {
    facts[`${k}Rejected`] = true;
  },
  remember: async (k: Kind, val: typeof boundNativeProvisioningResource._output) => {
    onRemember?.(k, val);
    facts[k] = val;
  },
});

const kindForMethod = (method: string): Kind =>
  method.includes("ActorTemplate")
    ? "template"
    : method.includes("AccessPolicy")
      ? "policy"
      : "atespace";

describe("bound native provisioning", () => {
  const atespace = "fa-owned-bound-provisioning";
  const template = renderTestTemplate(atespace, { name: "runtime" });
  const makeRes = (
    kind: Kind,
    name: string,
    ts = ATTEMPTED.toISOString(),
    uid = crypto.randomUUID(),
    extra?: Record<string, unknown>,
  ) => ({
    ...(kind === "template" ? template : {}),
    ...(kind === "policy" ? { bindings: [{ role: "editor", members: [EDITOR_PRINCIPAL] }] } : {}),
    ...extra,
    metadata: {
      name,
      uid,
      version: "1",
      createTime: ts,
      ...(kind === "template" ? { atespace } : {}),
    },
  });

  test.each(["lost-create", "lost-outcome"] as const)(
    "observes original %s without repeating Create or retaining secrets",
    async (failure) => {
      const facts = emptyFacts();
      const checks = boundNativeProvisioningChecks(
        "Workspace",
        atespace,
        EDITOR_PRINCIPAL,
        template,
        substrateTemplateSHA256(template),
      );
      const store = new Map<string, unknown>();
      const creates: string[] = [];
      const roles: string[] = [];
      let failing = true;
      const call = (role: string) => async (method: string) => {
        roles.push(`${role}:${method}`);
        const kind = kindForMethod(method);
        if (method.startsWith("Get")) {
          const val = store.get(kind);
          if (!val) throw new SubstrateRPCError("NotFound", "absent");
          return structuredClone(val);
        }
        expect(facts[`${kind}AttemptedAt`]).toEqual(ATTEMPTED);
        creates.push(method);
        const val = makeRes(kind, checks(kind).name);
        store.set(kind, val);
        if (failing && failure === "lost-create") {
          failing = false;
          throw new SubstrateRPCError("Unavailable", "lost Create reply");
        }
        return val;
      };
      const input = {
        label: "Workspace",
        checks,
        owner: call("owner"),
        editor: call("editor"),
        ...makeFactsStore(facts, ATTEMPTED, () => {
          if (failing && failure === "lost-outcome") {
            failing = false;
            throw new Error("lost local outcome write");
          }
        }),
      };
      await expect(provisionBoundNativeResources(input)).rejects.toThrow("lost");
      const done = await provisionBoundNativeResources(input);
      expect(creates).toEqual([
        "CreateAtespace",
        "CreateAtespaceAccessPolicy",
        "CreateActorTemplate",
      ]);
      expect(done.template).toEqual({
        metadata: boundNativeProvisioningResource.parse(store.get("template")).metadata,
      });
      expect(roles.slice(-2)).toEqual(["editor:GetActorTemplate", "editor:CreateActorTemplate"]);
      await provisionBoundNativeResources(input);
      expect(creates).toHaveLength(3);
      expect(roles.slice(-3)).toEqual([
        "editor:GetAtespace",
        "editor:GetAtespaceAccessPolicy",
        "editor:GetActorTemplate",
      ]);
    },
  );

  test("provisioning checks, definitive rejections, absence detection, and shared Atespace", async () => {
    const sha = substrateTemplateSHA256(template);
    for (const label of ["Workspace", "Verification", "isolated"] as const) {
      const checks = boundNativeProvisioningChecks(
        label,
        atespace,
        EDITOR_PRINCIPAL,
        template,
        sha,
      );
      for (const kind of boundNativeProvisioningKinds) {
        const c = checks(kind);
        const val = boundNativeProvisioningResource.parse(makeRes(kind, c.name));
        c.requireOriginal(val, null, ATTEMPTED);
        c.requireOriginal(structuredClone(val), val, ATTEMPTED);
        expect(() => c.requireOriginal(val, null, null)).toThrow("original identity");
        const near = {
          ...val,
          metadata: {
            ...val.metadata,
            createTime: new Date(ATTEMPTED.getTime() - 5_000).toISOString(),
          },
        };
        c.requireOriginal(near, val, ATTEMPTED);
        for (const md of [
          { name: "foreign" },
          { uid: crypto.randomUUID() },
          { version: "2" },
          { atespace: kind === "template" ? undefined : atespace },
        ]) {
          expect(() =>
            c.requireOriginal({ ...val, metadata: { ...val.metadata, ...md } }, val, ATTEMPTED),
          ).toThrow("original identity");
        }
        if (kind === "template")
          expect(() => c.requireOriginal({ ...val, containers: [] }, val, ATTEMPTED)).toThrow(
            "frozen intent",
          );
        if (kind === "policy")
          expect(() => c.requireOriginal({ ...val, bindings: [] }, val, ATTEMPTED)).toThrow(
            "grant differs",
          );
      }
      expect(checks("atespace")).toMatchObject({
        getMethod: "GetAtespace",
        createMethod: "CreateAtespace",
        getRequest: { atespace: { name: atespace } },
        createRequest: { atespace: { metadata: { name: atespace } } },
      });
      expect(checks("policy")).toMatchObject({
        getMethod: "GetAtespaceAccessPolicy",
        createMethod: "CreateAtespaceAccessPolicy",
        getRequest: { atespace: { name: atespace }, name: "default" },
        createRequest: {
          atespace: { name: atespace },
          accessPolicy: {
            metadata: { name: "default" },
            bindings: [{ role: "editor", members: [EDITOR_PRINCIPAL] }],
          },
        },
      });
      expect(checks("template")).toMatchObject({
        getMethod: "GetActorTemplate",
        createMethod: "CreateActorTemplate",
        getRequest: { actorTemplate: { atespace, name: "runtime" } },
        createRequest: { actorTemplate: template },
      });
    }

    for (const c of ["AlreadyExists", "InvalidArgument"])
      expect(boundNativeCreateRejected(new SubstrateRPCError(c, "r"))).toBe(true);
    for (const c of "Unauthenticated PermissionDenied Unavailable DeadlineExceeded Internal NotFound".split(
      " ",
    ))
      expect(boundNativeCreateRejected(new SubstrateRPCError(c, "u"))).toBe(false);
    expect([
      boundNativeCreateRejected(new Error("bridge reply lost")),
      boundNativeCreateRejected({ code: "AlreadyExists" }),
    ]).toEqual([false, false]);

    expect(
      await absentBoundNativeResource(
        async () => {
          throw new SubstrateRPCError("NotFound", "absent");
        },
        "GetAtespace",
        {},
      ),
    ).toBeNull();
    const unk = new SubstrateRPCError("Unavailable", "lost read");
    await expect(
      absentBoundNativeResource(
        async () => {
          throw unk;
        },
        "GetAtespace",
        {},
      ),
    ).rejects.toBe(unk);

    // Shared installation Atespace uses editor only.
    const sharedT = renderTestTemplate("kabiro", {
      workloadImage: `registry.example/workload@${"a".repeat(64)}`,
      workerSelector: { pool: "a" },
      name: "runtime-0123456789abcdef0123456789abcdef",
    });
    const sChecks = boundNativeProvisioningChecks(
      "Workspace",
      "kabiro",
      EDITOR_PRINCIPAL,
      sharedT,
      substrateTemplateSHA256(sharedT),
    );
    const oldTS = "2026-01-01T00:00:00.000Z";
    const now = new Date("2026-11-30T12:00:00.000Z");
    const st = emptyFacts();
    let created: Record<string, unknown> | undefined;
    const edCalls: string[] = [];
    const ownCalls: string[] = [];
    const res = await provisionBoundNativeResources({
      label: "Workspace",
      checks: sChecks,
      sharedAtespace: true,
      editor: async (m, req) => {
        edCalls.push(m);
        if (m === "GetAtespace")
          return {
            metadata: {
              name: "kabiro",
              uid: "00000000-0000-4000-8000-000000000010",
              version: "1",
              createTime: oldTS,
            },
          };
        if (m === "GetAtespaceAccessPolicy")
          return {
            metadata: {
              name: "default",
              uid: "00000000-0000-4000-8000-000000000011",
              version: "1",
              createTime: oldTS,
            },
            bindings: [{ role: "editor", members: [EDITOR_PRINCIPAL] }],
          };
        if (m === "GetActorTemplate") {
          if (!created) throw new SubstrateRPCError("NotFound", "absent");
          return created;
        }
        if (m === "CreateActorTemplate") {
          const spec = (req as { actorTemplate: Record<string, unknown> }).actorTemplate;
          created = {
            ...spec,
            metadata: {
              name: sharedT.metadata.name,
              atespace: "kabiro",
              uid: "00000000-0000-4000-8000-000000000012",
              version: "1",
              createTime: now.toISOString(),
            },
          };
          return created;
        }
        throw new Error(`Unexpected ${m}`);
      },
      owner: async (m) => {
        ownCalls.push(m);
        throw new Error(`Owner forbidden: ${m}`);
      },
      ...makeFactsStore(st, now),
    });
    expect(ownCalls).toEqual([]);
    expect(edCalls).toEqual([
      "GetAtespace",
      "GetAtespaceAccessPolicy",
      "GetActorTemplate",
      "CreateActorTemplate",
    ]);
    expect([res.atespace?.metadata.name, res.template?.metadata.name]).toEqual([
      "kabiro",
      "runtime-0123456789abcdef0123456789abcdef",
    ]);
  });
});

describe("Substrate config, Actor/ROOTFS invariants, lock & lifecycle", () => {
  test("Substrate installation/workspace configuration preserves immutable Project intent and egress", () => {
    const conn = (token: string) => ({
      bridge: "/usr/local/bin/kabiro-substrate-control",
      endpoint: "api.ate-system.svc:443",
      serverName: "api.ate-system.svc" as const,
      caFile: "/run/kabiro/substrate-control/ca.pem",
      tokenFile: `/run/kabiro/${token}/token`,
    });
    const cfg: SubstrateInstallationConfiguration = {
      deployment: "fresh-workspaces",
      database: "kabiro",
      connection: conn("substrate-control"),
      provisioner: conn("substrate-provisioner"),
      editorPrincipal: "user:system:serviceaccount:kabiro:kabiro-control",
      connectorURL: "wss://kabiro.test/internal/runtime-connect",
      kabiroCAFile: "/run/kabiro/substrate-configuration/kabiro-ca.pem",
      workloadImage: WORKLOAD_IMAGE,
      profile: "nightly-20261109-975fb172241c",
      runtime: fixtureRuntime,
      workerSelector: {
        "kabiro.runtime/profile": "nightly-20261109-975fb172241c",
        "kabiro.dev/deployment": "owned-installation",
      },
      egressHosts: [],
    };
    const [inst, ws, ret, resv] = [
      substrateInstallationConfiguration,
      substrateWorkspaceConfiguration,
      retainedSubstrateConfiguration,
      substrateResourceReservation,
    ];

    expect(inst(cfg)).toEqual({ ...cfg, resources: { cpuMilli: 1000, memoryMiB: 1536 } });
    for (const extra of [
      { projectID: crypto.randomUUID() },
      { setupID: crypto.randomUUID() },
      { prebuildRegistry: "registry.test" },
    ])
      expect(() => inst({ ...cfg, ...extra })).toThrow();

    const pid = crypto.randomUUID();
    const kept = ws({ ...cfg, projectID: pid });
    const desired = ws({ ...inst(cfg), projectID: pid });
    expect([
      desired.resources,
      resv(desired),
      resv(kept),
      inst({ ...cfg, resources: { cpuMilli: 2000, memoryMiB: 4096 } }).resources,
    ]).toEqual([
      { cpuMilli: 1000, memoryMiB: 1536 },
      { cpuMilli: 1000, memoryMiB: 1536 },
      { cpuMilli: 1500, memoryMiB: 1024 },
      { cpuMilli: 2000, memoryMiB: 4096 },
    ]);
    expect(ret(desired, kept)).toEqual(kept);
    expect(
      ret(
        {
          ...kept,
          workloadImage: `registry.test/native@sha256:${"b".repeat(64)}`,
          resources: { cpuMilli: 2000, memoryMiB: 4096 },
        },
        kept,
      ),
    ).toEqual(kept);
    const rotated = {
      ...kept,
      connectorURL: "wss://rotated.kabiro.test/internal/runtime-connect",
      kabiroCAFile: "/run/kabiro/substrate-configuration/rotated-ca.pem",
    };
    expect(ret(rotated, kept)).toEqual({ ...rotated, connectorURL: kept.connectorURL });
    expect(() => ret(ws({ ...cfg, projectID: crypto.randomUUID() }), kept)).toThrow(
      "immutable intent",
    );
    expect(() => ws(cfg)).toThrow();

    const withEg = ws({
      ...cfg,
      projectID: crypto.randomUUID(),
      egressHosts: ["mcr.microsoft.com"],
    });
    const added = {
      ...withEg,
      egressHosts: ["mcr.microsoft.com", "westeurope.data.mcr.microsoft.com"],
    };
    expect(ret(added, withEg)).toEqual(withEg);
    for (const eg of [[], ["westeurope.data.mcr.microsoft.com"]])
      expect(() => ret({ ...withEg, egressHosts: eg }, withEg)).toThrow("immutable intent");
    expect(() =>
      ret(
        { ...added, connection: { ...added.connection, endpoint: "another-cluster.invalid:443" } },
        withEg,
      ),
    ).toThrow("immutable intent");

    expect(ret({ ...withEg, openRegistryEgress: true }, withEg)).toEqual(withEg);
    const withOpenReg = ws({ ...withEg, openRegistryEgress: true });
    expect(() => ret({ ...withOpenReg, openRegistryEgress: false }, withOpenReg)).toThrow(
      "immutable intent",
    );
    expect(() => ret(withEg, withOpenReg)).toThrow("immutable intent");
  });

  test.each([
    [
      "dev workspace on port 443 with openRegistryEgress admits standard registries without interactive github.com",
      443,
      true,
      false,
      1,
      [
        "kabiro.test",
        "git.example",
        "registry.npmjs.org",
        "pypi.org",
        "proxy.golang.org",
        "bun.sh",
      ],
      ["github.com"],
    ],
    [
      "dev workspace on custom connector port 8443 adds a dedicated port-443 rule for registries",
      8443,
      true,
      false,
      2,
      ["kabiro.test", "git.example", "registry.npmjs.org", "pypi.org"],
      ["github.com"],
    ],
    [
      "strict mode (openRegistryEgress=false) admits only connector + explicit hosts",
      443,
      false,
      false,
      1,
      ["kabiro.test", "git.example"],
      ["registry.npmjs.org", "pypi.org"],
    ],
    [
      "isolated verification/staging actors never admit open dev registries",
      443,
      true,
      true,
      1,
      ["kabiro.test", "git.example"],
      ["registry.npmjs.org", "pypi.org", "objects.githubusercontent.com"],
    ],
  ] as const)(
    "resolveActorEgressRules: %s",
    (_label, connectorPort, openRegistryEgress, isolated, expectRuleCount, expectContains, expectExcludes) => {
      const rules = resolveActorEgressRules({
        connectorHost: "kabiro.test",
        connectorPort,
        egressHosts: ["git.example"],
        openRegistryEgress,
        isolated,
      });
      expect(rules).toHaveLength(expectRuleCount);
      const allHosts = rules.flatMap((r) => r.tlsPassthrough.hostnames);
      for (const host of expectContains) expect(allHosts).toContain(host);
      for (const host of expectExcludes) expect(allHosts).not.toContain(host);
      if (expectRuleCount === 2) {
        expect(rules[0]?.tlsPassthrough.ports.numbers).toEqual([8443]);
        expect(rules[1]?.tlsPassthrough.ports.numbers).toEqual([443]);
      }
    },
  );

  test("requireDurableROOTFS and requireSubstrateActor reject mutated or foreign snapshots/actors", () => {
    const uid = "7337c55b-11e7-4a63-ae8c-71c843037959";
    const tUid = "0c6c6151-3a4b-4533-996a-7fd86515452f";
    const sUid = "574de7b7-93a4-4c5a-9514-4f70e0a668b6";
    const intent = {
      templateUID: tUid,
      runtime: fixtureRuntime,
      actorSelector: { "kabiro.dev/binding": "owned" },
    } as unknown as SubstrateConfiguration & { actorSelector: Record<string, string> };
    const b = {
      atespace: "owned",
      actorName: "original",
      actorUID: uid,
      attemptedAt: "2026-11-09T11:59:59Z",
      intent,
    };
    const orig = () => ({
      metadata: {
        atespace: "owned",
        name: "original",
        uid,
        version: "7",
        createTime: "2026-11-09T12:00:00Z",
      },
      actorTemplate: { atespace: "owned", name: "runtime" },
      status: {
        state: "ACTOR_STATE_SUSPENDED",
        lastAssignedGeneration: 3,
        snapshots: [
          {
            uuid: sUid,
            generation: 3,
            owner: "SNAPSHOT_OWNER_ACTOR",
            fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
            actorTemplateUid: tUid,
            sandboxRuntime: structuredClone(fixtureRuntime),
            durableSnapshot: {
              state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
              object: {
                snapshotUri: `s3://owned/prefix/atespaces/owned/actors/${uid}/snapshots/${sUid}`,
              },
            },
          },
        ],
      },
    });
    type A = ReturnType<typeof orig>;
    const snap = (a: A) => {
      const s = a.status.snapshots[0];
      if (!s) throw new Error("missing");
      return s;
    };
    expect(requireDurableROOTFS(orig(), b).generation).toBe(3);
    const mutations: Array<(a: A) => void> = [
      (a) => {
        a.metadata.uid = crypto.randomUUID();
      },
      (a) => {
        a.status.lastAssignedGeneration = 4;
      },
      (a) => {
        snap(a).fidelity = "SNAPSHOT_FIDELITY_VOLUMES";
      },
      (a) => {
        snap(a).durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_PENDING";
      },
      (a) => {
        snap(a).actorTemplateUid = crypto.randomUUID();
      },
      (a) => {
        const attr = snap(a).sandboxRuntime.version.attributes[0];
        if (attr) attr.value = "arm64";
      },
      (a) => {
        snap(a).durableSnapshot.object.snapshotUri = "s3://owned/alien";
      },
      (a) => {
        a.status.snapshots = [];
      },
    ];
    for (const mut of mutations) {
      const a = orig();
      mut(a);
      expect(() => requireDurableROOTFS(a, b)).toThrow();
    }
    const pendingActor = orig();
    snap(pendingActor).durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_PENDING";
    expect(
      requireDurableROOTFS(pendingActor, b, undefined, { allowPendingDurable: true })
        .durableSnapshot.state,
    ).toBe("SNAPSHOT_STORAGE_STATE_PENDING");
    expect(
      requireDurableROOTFS(orig(), b, undefined, { allowPendingDurable: true }).durableSnapshot
        .state,
    ).toBe("SNAPSHOT_STORAGE_STATE_COMPLETED");
    const failedActor = orig();
    snap(failedActor).durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_FAILED";
    expect(() =>
      requireDurableROOTFS(failedActor, b, undefined, { allowPendingDurable: true }),
    ).toThrow();
    expect(() =>
      requireDurableROOTFS(orig(), b, { uuid: crypto.randomUUID(), generation: 3 }),
    ).toThrow();

    const actor = { ...orig(), workerSelector: { matchLabels: intent.actorSelector } };
    expect(requireSubstrateActor(actor, b).metadata.uid).toBe(uid);
    expect(() =>
      requireSubstrateActor({ ...actor, status: { state: "ACTOR_STATE_RUNNING" } }, b),
    ).toThrow("runtime/profile");
    for (const bad of [
      b,
      { ...b, actorUID: crypto.randomUUID() },
      { ...b, attemptedAt: "2026-11-09T12:00:01Z" },
      { ...b, atespace: "alien" },
      { ...b, attemptedAt: null },
    ])
      expect(() => requireSubstrateActor(orig(), bad)).toThrow();
  });

  test("native operation lock drains/times out/releases on error and selectRuntimeOwner dispatches", async () => {
    const finish = Promise.withResolvers<void>();
    expect(trackNativeOperation(finish.promise)).toBe(finish.promise);
    const waiting = drainNativeOperations(5_000);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await Bun.sleep(30);
    expect(settled).toBe(false);
    finish.resolve();
    expect(await waiting).toBe(0);

    const stuck = Promise.withResolvers<void>();
    trackNativeOperation(stuck.promise);
    expect(await drainNativeOperations(40)).toBe(1);
    stuck.resolve();
    expect(await drainNativeOperations(1_000)).toBe(0);

    const fail = Promise.withResolvers<void>();
    const op = trackNativeOperation(fail.promise);
    fail.reject(new Error("Original native outcome is unavailable"));
    await expect(op).rejects.toThrow("Original native outcome is unavailable");
    expect(await drainNativeOperations(1_000)).toBe(0);

    const owners = {
      isolated: "isolated-owner",
      verification: "verification-owner",
      workspaces: "workspaces-owner",
    };
    expect([
      selectRuntimeOwner(owners, "staging"),
      selectRuntimeOwner(owners, "publication"),
      selectRuntimeOwner(owners, "verification"),
      selectRuntimeOwner(owners, null),
    ]).toEqual(["isolated-owner", "isolated-owner", "verification-owner", "workspaces-owner"]);
  });

  test.each([
    [
      "merges project egressHosts while preserving small tier base resources",
      "small",
      "workspace",
      ["cdn.contentful.com", "aiplatform.googleapis.com"],
      null,
      1000,
      2048,
      ["registry.npmjs.org", "cdn.contentful.com", "aiplatform.googleapis.com"],
    ],
    [
      "uses preview compute tier for staging preview instead of workspace base resources",
      "small",
      "preview",
      [],
      null,
      1000,
      1024,
      ["registry.npmjs.org"],
    ],
    [
      "uses medium preview compute tier for staging preview",
      "medium",
      "preview",
      ["cdn.contentful.com"],
      null,
      1500,
      1536,
      ["registry.npmjs.org", "cdn.contentful.com"],
    ],
    [
      "applies medium tier resources when selected",
      "medium",
      "workspace",
      ["cdn.contentful.com"],
      null,
      2500,
      6144,
      ["registry.npmjs.org", "cdn.contentful.com"],
    ],
    [
      "steps up memory after OOM crash up to small tier ceiling",
      "small",
      "workspace",
      [],
      { cpuMilli: 1000, memoryMiB: 2048 },
      2500,
      3072,
      ["registry.npmjs.org"],
    ],
    [
      "steps up memory after 4GiB OOM crash on medium tier to 6GiB",
      "medium",
      "workspace",
      [],
      { cpuMilli: 3000, memoryMiB: 4096 },
      2500,
      6144,
      ["registry.npmjs.org"],
    ],
  ] as const)(
    "applyProjectExecutionPolicy: %s",
    (_name, tier, kind, projectHosts, oomStepFrom, expectedCpuMilli, expectedMemoryMiB, expectedHosts) => {
      const base = {
        egressHosts: ["registry.npmjs.org"],
        resources: { cpuMilli: 1000, memoryMiB: 2048 },
      } as unknown as SubstrateWorkspaceConfiguration;
      const result = applyProjectExecutionPolicy(
        base,
        { computeTier: tier, egressHosts: [...projectHosts], cpuMilli: null, memoryMiB: null },
        { applyTier: true, kind, oomStepFrom },
      );
      expect(result.resources?.cpuMilli).toBe(expectedCpuMilli);
      expect(result.resources?.memoryMiB).toBe(expectedMemoryMiB);
      expect(result.egressHosts).toEqual([...expectedHosts]);
    },
  );

  test("applyProjectExecutionPolicy clamps OOM step-up to policy memoryMiB cap", () => {
    const base = {
      egressHosts: ["registry.npmjs.org"],
      resources: { cpuMilli: 1000, memoryMiB: 2048 },
    } as unknown as SubstrateWorkspaceConfiguration;
    const clamped = applyProjectExecutionPolicy(
      base,
      { computeTier: "small", egressHosts: [], cpuMilli: null, memoryMiB: 2560 },
      { applyTier: true, oomStepFrom: { cpuMilli: 1000, memoryMiB: 2048 } },
    );
    expect(clamped.resources?.memoryMiB).toBe(2560);
  });

  test("idle defaults are right-sized", () => {
    expect(executionIdleMS({})).toBe(15 * 60_000);
    expect(executionQuietMS({})).toBe(5 * 60_000);
    expect(executionReviewMS({})).toBe(10 * 60_000);
  });

  test("verified substrate metadata cache deduplicates immutable profile/egress RPCs and invalidates on delete", async () => {
    clearVerifiedSubstrateMetadataCache();
    const [projectID, workspaceID, atespaceUID, templateUID] = Array.from({ length: 4 }, () =>
      crypto.randomUUID(),
    ) as [string, string, string, string];
    const atespace = "fa-cache-test-atespace";
    const templateName = "runtime";
    const template = renderTestTemplate(atespace, { name: templateName });
    const fullTemplate = {
      ...template,
      metadata: {
        atespace,
        name: templateName,
        uid: templateUID,
        version: "1",
        createTime: "2026-11-20T12:00:00Z",
      },
    };
    const templateSHA = substrateTemplateSHA256(fullTemplate);
    const space = {
      metadata: {
        name: atespace,
        uid: atespaceUID,
        version: "1",
        createTime: "2026-11-20T12:00:00Z",
      },
    };
    const calls: string[] = [];
    const ctx = createSubstrateExecContext(
      {} as SubstrateDatabase,
      {} as never,
      "owned-secret",
      {
        deployment: "fresh-workspaces",
        database: "kabiro",
        projectID,
        workspaceID,
        generation: 1,
        connection: {
          bridge: "/usr/local/bin/kabiro-substrate-control",
          endpoint: "api.ate-system.svc:443",
          serverName: "api.ate-system.svc",
          caFile: "/run/kabiro/ca.pem",
          tokenFile: "/run/kabiro/token",
        },
        connectorURL: "wss://kabiro.test/internal/runtime-connect",
        atespace,
        templateName,
        atespaceUID,
        templateUID,
        templateVersion: "1",
        templateSHA256: templateSHA,
        profile: "test-profile",
        runtime: fixtureRuntime,
        egressHosts: [],
      },
      async () => {},
      async (method) => {
        calls.push(method);
        if (method === "GetAtespace") return structuredClone(space);
        if (method === "GetActorTemplate") return structuredClone(fullTemplate);
        if (method === "GetActorEgressPolicy")
          return {
            metadata: {
              atespace,
              name: "default",
              uid: crypto.randomUUID(),
              version: "1",
              createTime: "2026-11-20T12:00:00Z",
            },
            rules: ctx.egressRules,
          };
        if (method === "DeleteActorTemplate") return {};
        throw new Error(`Unexpected ${method}`);
      },
    );

    await profile(ctx);
    await profile(ctx);
    await egress(ctx);
    await egress(ctx);
    expect(calls).toEqual(["GetAtespace", "GetActorTemplate", "GetActorEgressPolicy"]);

    const retainedCalls: string[] = [];
    const policy = {
      metadata: {
        name: "default",
        uid: crypto.randomUUID(),
        version: "1",
        createTime: ATTEMPTED.toISOString(),
      },
      bindings: [{ role: "editor", members: [EDITOR_PRINCIPAL] }],
    };
    await verifyRetainedWorkspaceResources(
      async (method) => {
        retainedCalls.push(method);
        if (method === "GetAtespaceAccessPolicy") return structuredClone(policy);
        throw new Error(`Should not refetch cached ${method}`);
      },
      atespace,
      EDITOR_PRINCIPAL,
      templateSHA,
      {
        atespace: space,
        policy,
        template: { metadata: fullTemplate.metadata },
        atespaceAttemptedAt: ATTEMPTED,
        policyAttemptedAt: ATTEMPTED,
        templateAttemptedAt: ATTEMPTED,
        atespaceRejected: false,
        policyRejected: false,
        templateRejected: false,
      },
      { templateName },
    );
    expect(retainedCalls).toEqual(["GetAtespaceAccessPolicy"]);

    const profileKey = {
      atespace,
      templateName,
      templateVersion: "1",
      atespaceUID,
      templateUID,
      templateSHA256: templateSHA,
    };
    expect(getCachedVerifiedProfile(profileKey)).toBeDefined();
    await deleteNativeResource(ctx.call, "template", { atespace, name: templateName }, templateUID);
    expect(getCachedVerifiedProfile(profileKey)).toBeUndefined();

    const beforeCount = calls.length;
    await profile(ctx);
    await egress(ctx);
    expect(calls.slice(beforeCount)).toEqual([
      "GetAtespace",
      "GetActorTemplate",
      "GetActorEgressPolicy",
    ]);

    invalidateVerifiedSubstrateMetadata(atespace);
    clearVerifiedSubstrateMetadataCache();
  });

  test("project-scoped atespace and content-addressed tpl- templates ensure once, recover AlreadyExists, and validate sourceTag", async () => {
    const projectID = crypto.randomUUID();
    const projAtespace = `proj-${projectID.replaceAll("-", "")}`;
    const tpl = renderTestTemplate(projAtespace, { projectId: projectID });
    expect(tpl.metadata.name).toMatch(/^tpl-[a-f0-9]{16}$/);
    const checks = boundNativeProvisioningChecks(
      "Workspace",
      projAtespace,
      EDITOR_PRINCIPAL,
      tpl,
      substrateTemplateSHA256(tpl),
    );
    const store = new Map<string, Record<string, unknown>>();
    const creates: string[] = [];
    let simulateAlreadyExists = true;

    const call = async (method: string) => {
      const kind = kindForMethod(method);
      if (method.startsWith("Get")) {
        const value = store.get(kind);
        if (!value) throw new SubstrateRPCError("NotFound", "absent");
        return structuredClone(value);
      }
      creates.push(method);
      const value = {
        ...(kind === "template" ? tpl : {}),
        ...(kind === "policy"
          ? { bindings: [{ role: "editor", members: [EDITOR_PRINCIPAL] }] }
          : {}),
        metadata: {
          name: checks(kind).name,
          uid: crypto.randomUUID(),
          version: "1",
          createTime: ATTEMPTED.toISOString(),
          ...(kind === "template" ? { atespace: projAtespace } : {}),
        },
      };
      if (simulateAlreadyExists && kind === "template") {
        simulateAlreadyExists = false;
        store.set(kind, value);
        throw new SubstrateRPCError("AlreadyExists", "created concurrently by peer");
      }
      store.set(kind, value);
      return structuredClone(value);
    };

    const runAttempt = () =>
      provisionBoundNativeResources({
        label: "Workspace",
        checks,
        projectID,
        editor: call,
        owner: call,
        ...makeFactsStore(emptyFacts()),
      });

    const [first, second] = await Promise.all([runAttempt(), runAttempt()]);
    expect(creates).toEqual([
      "CreateAtespace",
      "CreateAtespaceAccessPolicy",
      "CreateActorTemplate",
    ]);
    expect(first.atespace?.metadata.uid).toBe(second.atespace?.metadata.uid);
    expect(first.template?.metadata.uid).toBe(second.template?.metadata.uid);

    const actorUID = crypto.randomUUID();
    const actorName = `runtime-${crypto.randomUUID().replaceAll("-", "")}`;
    const sourceTag = { atespace: projAtespace, name: "base-0123456789abcdef" };
    const baseActor = {
      metadata: {
        atespace: projAtespace,
        name: actorName,
        uid: actorUID,
        version: "1",
        createTime: ATTEMPTED.toISOString(),
      },
      actorTemplate: { atespace: projAtespace, name: tpl.metadata.name },
      workerSelector: { matchLabels: { "kabiro.dev/deployment": "owned" } },
      status: { state: "ACTOR_STATE_SUSPENDED" },
    };
    const bindingBase = {
      atespace: projAtespace,
      actorName,
      actorUID,
      attemptedAt: ATTEMPTED.toISOString(),
      intent: {
        templateName: tpl.metadata.name,
        templateUID: first.template?.metadata.uid ?? crypto.randomUUID(),
        runtime: fixtureRuntime,
        actorSelector: { "kabiro.dev/deployment": "owned" },
      },
    };
    expect(
      requireSubstrateActor(
        { ...baseActor, sourceTag },
        { ...bindingBase, intent: { ...bindingBase.intent, sourceTag } },
      ).metadata.uid,
    ).toBe(actorUID);
    expect(() => requireSubstrateActor({ ...baseActor, sourceTag }, bindingBase)).toThrow(
      "immutable create binding",
    );
    expect(() =>
      requireSubstrateActor(
        { ...baseActor, sourceTag: { atespace: projAtespace, name: "base-ffffffffffffffff" } },
        { ...bindingBase, intent: { ...bindingBase.intent, sourceTag } },
      ),
    ).toThrow("immutable create binding");
  });

  const cand = (
    id: string,
    kind: IdlePreemptionCandidate["kind"],
    lastActivityAt: string,
    workspaceID: string | null = kind === "staging" ? null : `ws-${id}`,
    changeID: string | null = kind === "ticket" ? `chg-${id}` : null,
  ): IdlePreemptionCandidate => ({ id, kind, workspaceID, changeID, lastActivityAt });

  test.each<[string, string, IdlePreemptionCandidate[], string[]]>([
    [
      "prefers personal > staging > ticket regardless of timestamps",
      "att-incoming",
      [
        cand("att-ticket", "ticket", "2026-12-12T08:00:00Z"),
        cand("att-staging", "staging", "2026-12-12T09:00:00Z"),
        cand("att-personal", "personal", "2026-12-12T10:00:00Z"),
      ],
      ["att-personal", "att-staging", "att-ticket"],
    ],
    [
      "picks least-recently-used within the same priority tier",
      "att-incoming",
      [
        cand("att-personal-new", "personal", "2026-12-12T11:30:00Z"),
        cand("att-personal-old", "personal", "2026-12-12T09:15:00Z"),
        cand("att-personal-mid", "personal", "2026-12-12T10:00:00Z"),
      ],
      ["att-personal-old", "att-personal-mid", "att-personal-new"],
    ],
    [
      "excludes the requesting attempt ID and falls back to staging then ticket",
      "att-self",
      [
        cand("att-self", "personal", "2026-12-12T07:00:00Z"),
        cand("att-ticket-old", "ticket", "2026-12-12T08:00:00Z"),
        cand("att-staging-1", "staging", "2026-12-12T10:00:00Z"),
      ],
      ["att-staging-1", "att-ticket-old"],
    ],
    [
      "breaks equal-timestamp ties deterministically by attempt ID",
      "att-incoming",
      [
        cand("att-b", "ticket", "2026-12-12T10:00:00Z"),
        cand("att-a", "ticket", "2026-12-12T10:00:00Z"),
      ],
      ["att-a", "att-b"],
    ],
  ])("rankIdlePreemptionCandidates: %s", (_name, exclude, candidates, expectedOrder) => {
    expect(rankIdlePreemptionCandidates(candidates, exclude).map((c) => c.id)).toEqual(
      expectedOrder,
    );
  });

  test("preview app_ready helpers trigger instant 0ms reload only on false -> true transition before loaded", async () => {
    const previewURL = new URL("./runtime-workspace-preview.tsx", import.meta.url).pathname;
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
        import { mock } from "bun:test";
        const solidWeb = await import("@solidjs/web");
        mock.module("@solidjs/web/jsx-dev-runtime", () => ({ ...solidWeb, jsxDEV: () => null, Fragment: () => null }));
        const preview = await import(${JSON.stringify(previewURL)});
        const readyCases = [
          { app: { ready: true }, attempt: undefined, appChannel: "app" },
          { app: { process: { state: "running" } }, attempt: undefined, appChannel: "app" },
          { app: { process: { state: "starting" } }, attempt: { appReadyAt: { "app-web": "2026-12-12T12:00:00Z" } }, appChannel: "app-web" },
          { app: { process: { state: "starting" } }, attempt: { appReadyAt: {} }, appChannel: "app" },
        ].map(preview.isPreviewAppReady);
        const base = { ready: true, previouslyReady: false, active: true, reconnecting: false, hasLoadedOnce: false, frameKind: "loading", retryable: true };
        const reloadCases = [
          {},
          { retryable: false },
          { hasLoadedOnce: true, frameKind: "failed" },
          { previouslyReady: undefined, retryable: false },
          { hasLoadedOnce: true, frameKind: "loaded", retryable: false },
          { active: false },
        ].map((o) => preview.shouldInstantReloadOnAppReady({ ...base, ...o }));
        process.stdout.write(JSON.stringify({ readyCases, reloadCases }));
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      readyCases: [true, true, true, false],
      reloadCases: [true, true, true, false, false, false],
    });
  });

  test.each([
    ["tpl-0123456789abcdef", 0, true],
    ["tpl-0123456789abcdef", 1, true],
    ["tpl-abcdef01", 2, true],
    ["tpl-0123456789abcdef", -1, false],
    ["tpl-0123456789abcdef", 1.5, false],
    ["runtime", 0, false],
    ["runtime-0123456789abcdef0123456789abcdef", 0, false],
    ["browser-0123456789abcdef0123456789abcdef", 0, false],
  ] as const)("baseTagName(%s, %s) valid=%s", (input, envVersion, valid) => {
    const tag = baseTagName(input, envVersion);
    if (valid) expect(tag).toMatch(/^base-[a-f0-9]{12}$/);
    else expect(tag).toBeNull();
  });

  test("baseTagName isolates development envVersion digests", () => {
    const v0 = baseTagName("tpl-0123456789abcdef", 0);
    const v1 = baseTagName("tpl-0123456789abcdef", 1);
    expect(v0).not.toBeNull();
    expect(v1).not.toBeNull();
    expect(v0).not.toBe(v1);
  });

  test("createSubstrateControl tag/revert wrappers and ensureProjectBaseTag/resolveProjectBaseTag lifecycle", async () => {
    clearVerifiedSubstrateMetadataCache();
    let tagSnapshotState = "SNAPSHOT_STORAGE_STATE_COMPLETED";
    const store = createMockSubstrateStore(fixtureRuntime, {
      tagSnapshotState: () => tagSnapshotState,
    });
    const control = createSubstrateControl(store.call);
    const atespace = `proj-${crypto.randomUUID().replaceAll("-", "")}`;
    const templateName = "tpl-0123456789abcdef";
    const actorName = `runtime-${crypto.randomUUID().replaceAll("-", "")}`;
    const expectedTagV0 = baseTagName(templateName, 0);
    const expectedTagV1 = baseTagName(templateName, 1);
    if (!expectedTagV0 || !expectedTagV1) throw new Error("Expected base tag names");

    await store.call("CreateAtespace", { atespace: { metadata: { name: atespace } } });
    const createdTemplate = (await store.call("CreateActorTemplate", {
      actorTemplate: { metadata: { atespace, name: templateName } },
    })) as { metadata: { uid: string } };
    const templateUID = createdTemplate.metadata.uid;
    await store.call("CreateActor", {
      actor: {
        metadata: { atespace, name: actorName },
        actorTemplate: { atespace, name: templateName },
      },
    });
    await store.call("SuspendActor", {
      actor: { atespace, name: actorName },
      options: { mode: "DURABILITY_MODE_SYNCHRONOUS" },
    });

    expect(
      await resolveProjectBaseTag(control, atespace, templateName, 0, templateUID),
    ).toBeUndefined();
    expect(
      await ensureProjectBaseTag(control, {
        atespace: "fa-legacy",
        templateName,
        envVersion: 0,
        actorName,
      }),
    ).toBeNull();
    expect(
      await ensureProjectBaseTag(control, {
        atespace,
        templateName: "runtime",
        envVersion: 0,
        actorName,
      }),
    ).toBeNull();

    tagSnapshotState = "SNAPSHOT_STORAGE_STATE_PENDING";
    expect(
      await ensureProjectBaseTag(control, { atespace, templateName, envVersion: 1, actorName }),
    ).toEqual({ atespace, name: expectedTagV1 });
    expect(
      await resolveProjectBaseTag(control, atespace, templateName, 1, templateUID),
    ).toBeUndefined();

    tagSnapshotState = "SNAPSHOT_STORAGE_STATE_COMPLETED";
    const created = await ensureProjectBaseTag(control, {
      atespace,
      templateName,
      envVersion: 0,
      actorName,
    });
    expect(created).toEqual({ atespace, name: expectedTagV0 });
    expect(store.creates.get("Tag")).toBe(2);
    expect(
      await ensureProjectBaseTag(control, { atespace, templateName, envVersion: 0, actorName }),
    ).toEqual(created);
    expect(store.creates.get("Tag")).toBe(2);

    const fetched = await control.getTag({ atespace, name: expectedTagV0 });
    expect(fetched.sourceActor).toEqual({ atespace, name: actorName });
    expect(fetched.status?.actorTemplateUid).toBe(templateUID);
    expect(fetched.status?.snapshot?.durableSnapshot?.state).toBe(
      "SNAPSHOT_STORAGE_STATE_COMPLETED",
    );
    expect(await resolveProjectBaseTag(control, atespace, templateName, 0, templateUID)).toEqual({
      atespace,
      name: expectedTagV0,
    });
    expect(
      await resolveProjectBaseTag(control, atespace, templateName, 0, crypto.randomUUID()),
    ).toBeUndefined();

    const forkedName = `runtime-${crypto.randomUUID().replaceAll("-", "")}`;
    const forked = (await store.call("CreateActor", {
      actor: {
        metadata: { atespace, name: forkedName },
        actorTemplate: { atespace, name: templateName },
        sourceTag: { atespace, name: expectedTagV0 },
      },
    })) as { sourceTag?: { atespace: string; name: string } };
    expect(forked.sourceTag).toEqual({ atespace, name: expectedTagV0 });
  });

  test.each([
    [
      "secondary app with autoStart: false forwards autoStart: false",
      undefined,
      false,
      undefined,
      false,
    ],
    [
      "primaryApp ignores autoStart: false so primary preview always starts",
      false,
      true,
      undefined,
      undefined,
    ],
    [
      "omitted autoStart defaults to auto-starting (property omitted)",
      undefined,
      undefined,
      undefined,
      undefined,
    ],
  ] as const)(
    "systemContract & buildDeclaredAppAssignment: %s",
    (_label, webAutoStart, docsAutoStart, expectedWeb, expectedDocs) => {
      const contract = parseSystemContract(
        JSON.stringify({
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Web",
              command: ["bun", "run", "dev"],
              port: 3000,
              healthPath: "/",
              ...(webAutoStart !== undefined ? { autoStart: webAutoStart } : {}),
            },
            {
              id: "docs",
              label: "Docs",
              command: ["bun", "run", "docs"],
              port: 3001,
              healthPath: "/",
              ...(docsAutoStart !== undefined ? { autoStart: docsAutoStart } : {}),
            },
          ],
        }),
      );
      const assignment = buildDeclaredAppAssignment(
        contract,
        { connectorURL: "wss://kabiro.test/internal/runtime-connect" },
        crypto.randomUUID(),
      );
      expect(assignment.processes.find((p) => p.name === "app")?.autoStart).toBe(expectedWeb);
      expect(assignment.processes.find((p) => p.name === "app-docs")?.autoStart).toBe(expectedDocs);
    },
  );
});
