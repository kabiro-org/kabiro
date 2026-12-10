import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules } from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { fixtureRuntime } from "../../../../../test/fixtures/substrate";
import { selectRuntimeOwner } from "./controller";
import { drainNativeOperations, trackNativeOperation } from "./native-lock";
import {
  requireDurableROOTFS,
  requireSubstrateActor,
  type SubstrateConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import {
  classifyActorState,
  classifyTemplateState,
  planBrowserUpdate,
} from "./substrate-browser-state";
import {
  absentBoundNativeResource,
  applyProjectExecutionPolicy,
  type BoundNativeProvisioningFacts,
  boundNativeCreateRejected,
  boundNativeProvisioningChecks,
  boundNativeProvisioningKinds,
  boundNativeProvisioningResource,
  provisionBoundNativeResources,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { substrateResourceReservation } from "./substrate-resources";
import { renderSubstrateTemplate } from "./substrate-template";
import {
  retainedSubstrateConfiguration,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-workspaces";

type Kind = (typeof boundNativeProvisioningKinds)[number];

describe("bound native provisioning", () => {
  const atespace = "fa-owned-bound-provisioning";
  const editorPrincipal = "user:system:serviceaccount:owned:kabiro-control";
  const attempted = new Date("2026-11-20T12:00:00Z");
  const template = renderSubstrateTemplate(
    atespace,
    {
      workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
      workerSelector: { "kabiro.dev/deployment": "owned" },
    },
    nativeProjectBootstrap({ assignment: { runtimeAttemptId: crypto.randomUUID() } }),
    nativeProjectDefinition,
  );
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
  const makeRes = (
    kind: Kind,
    name: string,
    ts = attempted.toISOString(),
    uid = crypto.randomUUID(),
    extra?: Record<string, unknown>,
  ) => ({
    ...(kind === "template" ? template : {}),
    ...(kind === "policy" ? { bindings: [{ role: "editor", members: [editorPrincipal] }] } : {}),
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
        editorPrincipal,
        template,
        substrateTemplateSHA256(template),
      );
      const store = new Map<string, unknown>();
      const creates: string[] = [];
      const roles: string[] = [];
      let failing = true;
      const call = (role: string) => async (method: string) => {
        roles.push(`${role}:${method}`);
        const kind: Kind = method.includes("ActorTemplate")
          ? "template"
          : method.includes("AccessPolicy")
            ? "policy"
            : "atespace";
        if (method.startsWith("Get")) {
          const val = store.get(kind);
          if (!val) throw new SubstrateRPCError("NotFound", "absent");
          return structuredClone(val);
        }
        expect(facts[`${kind}AttemptedAt`]).toEqual(attempted);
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
        read: async () => structuredClone(facts),
        authorize: async () => {},
        dispatch: async (k: Kind) => {
          facts[`${k}AttemptedAt`] = attempted;
        },
        reject: async (k: Kind) => {
          facts[`${k}Rejected`] = true;
        },
        remember: async (k: Kind, val: typeof boundNativeProvisioningResource._output) => {
          if (failing && failure === "lost-outcome") {
            failing = false;
            throw new Error("lost local outcome write");
          }
          facts[k] = val;
        },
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
      expect(roles.slice(-2)).toEqual(["editor:CreateActorTemplate", "editor:GetActorTemplate"]);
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
      const checks = boundNativeProvisioningChecks(label, atespace, editorPrincipal, template, sha);
      for (const kind of boundNativeProvisioningKinds) {
        const c = checks(kind);
        const val = boundNativeProvisioningResource.parse(makeRes(kind, c.name));
        c.requireOriginal(val, null, attempted);
        c.requireOriginal(structuredClone(val), val, attempted);
        expect(() => c.requireOriginal(val, null, null)).toThrow("original identity");
        const near = {
          ...val,
          metadata: {
            ...val.metadata,
            createTime: new Date(attempted.getTime() - 5_000).toISOString(),
          },
        };
        c.requireOriginal(near, val, attempted);
        for (const md of [
          { name: "foreign" },
          { uid: crypto.randomUUID() },
          { version: "2" },
          { createTime: new Date(attempted.getTime() - 30_001).toISOString() },
          { atespace: kind === "template" ? undefined : atespace },
        ]) {
          const bad = { ...val, metadata: { ...val.metadata, ...md } };
          expect(() => c.requireOriginal(bad, val, attempted)).toThrow("original identity");
        }
        if (kind === "template")
          expect(() => c.requireOriginal({ ...val, containers: [] }, val, attempted)).toThrow(
            "frozen intent",
          );
        if (kind === "policy")
          expect(() => c.requireOriginal({ ...val, bindings: [] }, val, attempted)).toThrow(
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
            bindings: [{ role: "editor", members: [editorPrincipal] }],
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

    const rejected = boundNativeCreateRejected;
    for (const c of ["AlreadyExists", "InvalidArgument"])
      expect(rejected(new SubstrateRPCError(c, "r"))).toBe(true);
    for (const c of "Unauthenticated PermissionDenied Unavailable DeadlineExceeded Internal NotFound".split(
      " ",
    ))
      expect(rejected(new SubstrateRPCError(c, "u"))).toBe(false);
    expect([rejected(new Error("bridge reply lost")), rejected({ code: "AlreadyExists" })]).toEqual(
      [false, false],
    );

    const absent = absentBoundNativeResource;
    const nf = async () => {
      throw new SubstrateRPCError("NotFound", "absent");
    };
    expect(await absent(nf, "GetAtespace", {})).toBeNull();
    const unk = new SubstrateRPCError("Unavailable", "lost read");
    await expect(
      absent(
        async () => {
          throw unk;
        },
        "GetAtespace",
        {},
      ),
    ).rejects.toBe(unk);

    // Shared installation Atespace uses editor only.
    const sharedT = renderSubstrateTemplate(
      "kabiro",
      {
        workloadImage: `registry.example/workload@${"a".repeat(64)}`,
        workerSelector: { pool: "a" },
      },
      nativeProjectBootstrap(),
      nativeProjectDefinition,
      "runtime-0123456789abcdef0123456789abcdef",
    );
    const sChecks = boundNativeProvisioningChecks(
      "Workspace",
      "kabiro",
      editorPrincipal,
      sharedT,
      substrateTemplateSHA256(sharedT),
      true,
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
            bindings: [{ role: "editor", members: [editorPrincipal] }],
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
      read: async () => structuredClone(st),
      authorize: async () => {},
      dispatch: async (k) => {
        st[`${k}AttemptedAt`] = now;
      },
      reject: async (k) => {
        st[`${k}Rejected`] = true;
      },
      remember: async (k, v) => {
        st[k] = v;
      },
    });
    expect(ownCalls).toEqual([]);
    expect(edCalls).toEqual([
      "GetAtespace",
      "GetAtespaceAccessPolicy",
      "GetActorTemplate",
      "CreateActorTemplate",
      "GetActorTemplate",
    ]);
    expect([res.atespace?.metadata.name, res.template?.metadata.name]).toEqual([
      "kabiro",
      "runtime-0123456789abcdef0123456789abcdef",
    ]);
  });
});

describe("Browser state, Substrate config, Actor/ROOTFS invariants, lock & lifecycle", () => {
  test("Browser state classifiers and planBrowserUpdate enforce valid and illegal transitions", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const dt = new Date(at);
    const tUid = "11111111-1111-4111-8111-111111111111";
    const aUid = "22222222-2222-4222-8222-222222222222";
    const ct = classifyTemplateState;
    const ca = classifyActorState;
    const plan = planBrowserUpdate;

    expect([
      ct({}),
      ct({ templateAttemptedAt: at }),
      ct({ templateAttemptedAt: at, templateUid: tUid, templateVersion: "1" }),
      ct({ templateAttemptedAt: at, templateRejected: true }),
    ]).toEqual([
      { phase: "pending" },
      { phase: "attempted", attemptedAt: dt },
      { phase: "confirmed", attemptedAt: dt, uid: tUid, version: "1" },
      { phase: "rejected", attemptedAt: dt },
    ]);
    expect([
      ca({}, {}),
      ca({ actorAttemptedAt: at }, {}),
      ca({ actorAttemptedAt: at }, { actorUid: aUid }),
      ca({ actorAttemptedAt: at, actorRejected: true }, {}),
    ]).toEqual([
      { phase: "pending" },
      { phase: "attempted", attemptedAt: dt },
      { phase: "confirmed", attemptedAt: dt, uid: aUid },
      { phase: "rejected", attemptedAt: dt },
    ]);

    const tDone = { templateAttemptedAt: at, templateUid: tUid, templateVersion: "1" };
    expect([
      plan("intended", {}, {}, { templateAttemptedAt: true }),
      plan(
        "intended",
        { templateAttemptedAt: at },
        {},
        { templateUid: tUid, templateVersion: "1" },
      ),
      plan("intended", tDone, {}, { templateUid: tUid, templateVersion: "1" }),
      plan("intended", { ...tDone, actorAttemptedAt: at }, {}, { actorUid: aUid }),
      plan(
        "intended",
        { ...tDone, actorAttemptedAt: at },
        { actorUid: aUid },
        { resumeAttemptedAt: true },
      ),
      plan(
        "intended",
        { resumeAttemptedAt: at, resumeConfirmedAt: at },
        {},
        { connectAttemptedAt: true },
      ),
      plan("closing", { actorDeletedAt: at }, {}, { templateDeletedAt: true }),
    ]).toEqual([
      { kind: "timestamp", field: "templateAttemptedAt" },
      { kind: "template-identity", uid: tUid, version: "1" },
      { kind: "noop" },
      { kind: "actor-identity", uid: aUid },
      { kind: "timestamp", field: "resumeAttemptedAt" },
      { kind: "timestamp", field: "connectAttemptedAt", activate: true },
      { kind: "timestamp", field: "templateDeletedAt", close: true },
    ]);

    const imm = "Native Browser intent, identity and external outcomes are immutable";
    const illegal: Array<[Parameters<typeof plan>, string]> = [
      [["closed", {}, {}, { templateAttemptedAt: true }], imm],
      [
        ["closing", {}, {}, { actorAttemptedAt: true }],
        "Closing Browser cannot start native execution",
      ],
      [
        ["intended", { actorAttemptedAt: at }, {}, { resumeAttemptedAt: true }],
        "Native Browser Resume requires confirmed Actor UID",
      ],
      [
        ["intended", { resumeAttemptedAt: at }, {}, { connectAttemptedAt: true }],
        "Native Browser connect requires confirmed Resume",
      ],
      [["intended", tDone, {}, { templateUid: tUid, templateVersion: "2" }], imm],
      [
        ["closing", { actorAttemptedAt: at }, {}, { actorDeletedAt: true }],
        "Native Browser deletion requires confirmed identity",
      ],
      [
        ["active", {}, {}, { actorDeletedAt: true }],
        "Native Browser deletion requires saved cleanup intent",
      ],
    ];
    for (const [args, err] of illegal) expect(() => plan(...args)).toThrow(err);
  });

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
      workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
      profile: "nightly-20261109-975fb172241c",
      runtime: fixtureRuntime,
      workerSelector: {
        "kabiro.runtime/profile": "nightly-20261109-975fb172241c",
        "kabiro.dev/deployment": "owned-installation",
      },
      egressHosts: [],
    };
    const inst = substrateInstallationConfiguration;
    const ws = substrateWorkspaceConfiguration;
    const ret = retainedSubstrateConfiguration;
    const resv = substrateResourceReservation;

    expect(inst(cfg)).toEqual({ ...cfg, resources: { cpuMilli: 1500, memoryMiB: 3072 } });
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
      { cpuMilli: 1500, memoryMiB: 3072 },
      { cpuMilli: 1500, memoryMiB: 3072 },
      { cpuMilli: 1500, memoryMiB: 1024 },
      { cpuMilli: 2000, memoryMiB: 4096 },
    ]);
    expect(ret(desired, kept)).toEqual(kept);
    const changed = {
      ...kept,
      workloadImage: `registry.test/native@sha256:${"b".repeat(64)}`,
      resources: { cpuMilli: 2000, memoryMiB: 4096 },
    };
    expect(ret(changed, kept)).toEqual(kept);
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
    const badEp = {
      ...added,
      connection: { ...added.connection, endpoint: "another-cluster.invalid:443" },
    };
    expect(() => ret(badEp, withEg)).toThrow("immutable intent");

    // Revoking openRegistryEgress (true -> false / undefined) must invalidate continuation,
    // while admitting it (undefined -> true) keeps retained Actors on their original stricter policy.
    expect(ret({ ...withEg, openRegistryEgress: true }, withEg)).toEqual(withEg);
    const withOpenReg = ws({ ...withEg, openRegistryEgress: true });
    expect(() => ret({ ...withOpenReg, openRegistryEgress: false }, withOpenReg)).toThrow(
      "immutable intent",
    );
    expect(() => ret(withEg, withOpenReg)).toThrow("immutable intent");
  });

  test.each([
    {
      label:
        "dev workspace on port 443 with openRegistryEgress admits standard registries without interactive github.com",
      connectorPort: 443,
      openRegistryEgress: true,
      isolated: false,
      egressHosts: ["git.example"],
      expectRuleCount: 1,
      expectContains: [
        "kabiro.test",
        "git.example",
        "registry.npmjs.org",
        "pypi.org",
        "proxy.golang.org",
        "bun.sh",
      ],
      expectExcludes: ["github.com"],
    },
    {
      label:
        "dev workspace on custom connector port 8443 adds a dedicated port-443 rule for registries",
      connectorPort: 8443,
      openRegistryEgress: true,
      isolated: false,
      egressHosts: ["git.example"],
      expectRuleCount: 2,
      expectContains: ["kabiro.test", "git.example", "registry.npmjs.org", "pypi.org"],
      expectExcludes: ["github.com"],
    },
    {
      label: "strict mode (openRegistryEgress=false) admits only connector + explicit hosts",
      connectorPort: 443,
      openRegistryEgress: false,
      isolated: false,
      egressHosts: ["git.example"],
      expectRuleCount: 1,
      expectContains: ["kabiro.test", "git.example"],
      expectExcludes: ["registry.npmjs.org", "pypi.org"],
    },
    {
      label: "isolated verification/staging actors never admit open dev registries",
      connectorPort: 443,
      openRegistryEgress: true,
      isolated: true,
      egressHosts: ["git.example"],
      expectRuleCount: 1,
      expectContains: ["kabiro.test", "git.example"],
      expectExcludes: ["registry.npmjs.org", "pypi.org", "objects.githubusercontent.com"],
    },
  ])(
    "resolveActorEgressRules: $label",
    ({
      connectorPort,
      openRegistryEgress,
      isolated,
      egressHosts,
      expectRuleCount,
      expectContains,
      expectExcludes,
    }) => {
      const rules = resolveActorEgressRules({
        connectorHost: "kabiro.test",
        connectorPort,
        egressHosts,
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
    {
      name: "merges project egressHosts while preserving small tier base resources",
      tier: "small" as const,
      projectHosts: ["cdn.contentful.com", "aiplatform.googleapis.com"],
      oomStepFrom: null,
      expectedMemoryMiB: 2048,
      expectedHosts: ["registry.npmjs.org", "cdn.contentful.com", "aiplatform.googleapis.com"],
    },
    {
      name: "applies medium tier resources when selected",
      tier: "medium" as const,
      projectHosts: ["cdn.contentful.com"],
      oomStepFrom: null,
      expectedMemoryMiB: 6144,
      expectedHosts: ["registry.npmjs.org", "cdn.contentful.com"],
    },
    {
      name: "steps up memory after OOM crash up to small tier ceiling",
      tier: "small" as const,
      projectHosts: [],
      oomStepFrom: { cpuMilli: 1000, memoryMiB: 2048 },
      expectedMemoryMiB: 3072,
      expectedHosts: ["registry.npmjs.org"],
    },
    {
      name: "steps up memory after 4GiB OOM crash on medium tier to 6GiB",
      tier: "medium" as const,
      projectHosts: [],
      oomStepFrom: { cpuMilli: 3000, memoryMiB: 4096 },
      expectedMemoryMiB: 6144,
      expectedHosts: ["registry.npmjs.org"],
    },
  ])(
    "applyProjectExecutionPolicy: $name",
    ({ tier, projectHosts, oomStepFrom, expectedMemoryMiB, expectedHosts }) => {
      const base = {
        egressHosts: ["registry.npmjs.org"],
        resources: { cpuMilli: 1000, memoryMiB: 2048 },
      } as unknown as SubstrateWorkspaceConfiguration;
      const result = applyProjectExecutionPolicy(
        base,
        { computeTier: tier, egressHosts: [...projectHosts], cpuMilli: null, memoryMiB: null },
        { applyTier: true, oomStepFrom },
      );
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
});
