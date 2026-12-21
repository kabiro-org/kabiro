import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules } from "#domain/runtime";
import { createSubstrateControl, isReadyNativeTag, SubstrateRPCError } from "./substrate-control";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { createMockSubstrateStore, fixtureRuntime } from "../../../../../test/fixtures/substrate";
import { createRuntimeDemand } from "./demand";
import { executionIdleMS, executionQuietMS, executionReviewMS } from "./idle";
import {
  applyActorEdgeConfiguration,
  applyProjectExecutionPolicy,
  canWarmForkTemplate,
  drainNativeOperations,
  ensureSubstrateResources,
  substrateInstallationConfiguration,
  substrateResourceReservation,
  trackNativeOperation,
  warmBaseTagName,
} from "./substrate-config";
import { renderSubstrateTemplate } from "./substrate-template";

const EDITOR_PRINCIPAL = "user:system:serviceaccount:owned:kabiro-control";
const WORKLOAD_IMAGE = `registry.test/native@sha256:${"a".repeat(64)}`;
const renderTestTemplate = (atespace: string, name?: string) =>
  renderSubstrateTemplate(
    atespace,
    { workloadImage: WORKLOAD_IMAGE, workerSelector: { "kabiro.dev/deployment": "owned" } },
    nativeProjectBootstrap(),
    nativeProjectDefinition,
    name,
  );

describe("Substrate resources, configuration, and lifecycle", () => {
  const atespace = "fa-owned-bound-provisioning";

  test("ensureSubstrateResources creates idempotently, recovers lost replies, and derives Pod defaults", async () => {
    const [store, roles] = [new Set<string>(), [] as string[]];
    let failFirst = true;
    const call = (role: string) => async (method: string) => {
      roles.push(`${role}:${method}`);
      if (store.has(method)) throw new SubstrateRPCError("AlreadyExists", "exists");
      store.add(method);
      if (failFirst && method === "CreateAtespace") {
        failFirst = false;
        throw new SubstrateRPCError("Unavailable", "lost reply");
      }
      return { metadata: { name: atespace, uid: crypto.randomUUID(), version: "1" } };
    };
    const input = {
      atespace,
      editorPrincipal: EDITOR_PRINCIPAL,
      template: renderTestTemplate(atespace, "runtime"),
      owner: createSubstrateControl(call("owner")),
      editor: createSubstrateControl(call("editor")),
    };
    await expect(ensureSubstrateResources(input)).rejects.toThrow("lost reply");
    await ensureSubstrateResources(input);
    expect(roles).toEqual([
      "owner:CreateAtespace",
      "owner:CreateAtespace",
      "owner:CreateAtespaceAccessPolicy",
      "editor:CreateActorTemplate",
    ]);
    expect(
      await createSubstrateControl(async () => {
        throw new SubstrateRPCError("NotFound", "absent");
      }).getActor({ atespace, name: "a1" }),
    ).toBeNull();

    const derived = substrateInstallationConfiguration(
      applyActorEdgeConfiguration(
        {
          profile: "microvm-default",
          runtime: fixtureRuntime,
          workerSelector: { pool: "default" },
          egressHosts: [],
        },
        {
          KABIRO_NAMESPACE: "kabiro",
          KABIRO_SERVICE_ACCOUNT: "kabiro",
          KABIRO_ACTOR_CONNECTOR_URL: "wss://kabiro.example/internal/runtime-connect",
          KABIRO_RUNTIME_ARTIFACTS: JSON.stringify({ "runtime-host": WORKLOAD_IMAGE }),
        },
      ),
    );
    expect(derived).toMatchObject({
      editorPrincipal: "user:system:serviceaccount:kabiro:kabiro",
      workloadImage: WORKLOAD_IMAGE,
      egressHosts: ["kabiro.example"],
    });
  });

  test("configuration, tier clamping, egress, direct delete, mock store, drain, and idle/demand", async () => {
    const conn = { bridge: "/b", endpoint: "127.0.0.1:1", caFile: "/c", tokenFile: "/t" };
    const base = substrateInstallationConfiguration({
      connection: conn,
      provisioner: conn,
      editorPrincipal: EDITOR_PRINCIPAL,
      connectorURL: "wss://kabiro.test/internal/runtime-connect",
      workloadImage: WORKLOAD_IMAGE,
      profile: "p1",
      runtime: fixtureRuntime,
      workerSelector: { k: "v" },
      egressHosts: ["kabiro.test"],
    });
    expect([base.resources, substrateResourceReservation({})]).toEqual([
      { cpuMilli: 1000, memoryMiB: 1536 },
      { cpuMilli: 1000, memoryMiB: 1536 },
    ]);
    const tiered = applyProjectExecutionPolicy(
      base,
      { computeTier: "small", egressHosts: ["extra.test"] },
      { applyTier: true },
    );
    expect([
      (tiered.resources?.memoryMiB ?? Infinity) <= 2048,
      tiered.egressHosts.includes("extra.test"),
      resolveActorEgressRules({ connectorHost: "kabiro.test", connectorPort: 443, isolated: false })
        .length > 0,
    ]).toEqual([true, true, true]);

    const calls: string[] = [];
    const control = createSubstrateControl(async (method) => {
      calls.push(method);
      if (calls.filter((m) => m === method).length > 1)
        throw new SubstrateRPCError(
          method.startsWith("Delete") ? "NotFound" : "AlreadyExists",
          "dup",
        );
      return { metadata: { atespace, name: "default", uid: crypto.randomUUID(), version: "1" } };
    });
    const rules = [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }];
    await control.ensureActorEgressPolicy({ atespace, name: "a1" }, rules);
    await control.ensureActorEgressPolicy({ atespace, name: "a1" }, rules);
    expect([
      await control.deleteActorTemplate({ atespace, name: "tpl-1" }),
      await control.deleteActorTemplate({ atespace, name: "tpl-1" }),
    ]).toEqual([true, false]);
    expect(calls).toEqual([
      "CreateActorEgressPolicy",
      "CreateActorEgressPolicy",
      "GetActorTemplate",
      "DeleteActorTemplate",
      "GetActorTemplate",
    ]);

    const projSpace = `proj-${crypto.randomUUID().replaceAll("-", "")}`;
    const tpl = renderTestTemplate(projSpace);
    const mockCtrl = createSubstrateControl(createMockSubstrateStore(fixtureRuntime).call);
    await mockCtrl.ensureAtespace(projSpace, EDITOR_PRINCIPAL);
    const createdTpl = await mockCtrl.ensureActorTemplate(
      { atespace: projSpace, name: tpl.metadata.name },
      tpl,
    );
    const baseActor = await mockCtrl.ensureActor(
      { atespace: projSpace, name: "a1" },
      {
        metadata: { atespace: projSpace, name: "a1" },
        actorTemplate: { atespace: projSpace, name: tpl.metadata.name },
      },
    );
    expect(baseActor.metadata.uid).toBeTruthy();
    await mockCtrl.resumeActor({ atespace: projSpace, name: "a1" });
    await mockCtrl.suspendActor({ atespace: projSpace, name: "a1" });
    const tagRef = {
      atespace: projSpace,
      name: warmBaseTagName(tpl.metadata.name, createdTpl.metadata.uid),
    };
    expect(warmBaseTagName(`${"a".repeat(58)}-`)).not.toEndWith("-");
    expect([
      canWarmForkTemplate({
        containers: [{ name: "work" }],
        snapshotConfig: { preferredFidelity: "SNAPSHOT_FIDELITY_MEMORY" },
      }),
      canWarmForkTemplate({
        containers: [{ name: "work" }],
        snapshotConfig: { preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS" },
      }),
      canWarmForkTemplate({
        containers: [
          { name: "work", volumeMounts: [{ name: "source" }] },
          { name: "postgres", volumeMounts: [{ name: "pgdata" }, { name: "kabiro-trust" }] },
        ],
        volumes: [
          { name: "source", durableDir: {} },
          { name: "pgdata", durableDir: {} },
          { name: "kabiro-trust", durableDir: {} },
        ],
        snapshotConfig: { preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS" },
      }),
      canWarmForkTemplate({
        containers: [
          { name: "work", volumeMounts: [{ name: "source" }] },
          { name: "cache", volumeMounts: [{ name: "kabiro-trust" }] },
        ],
        volumes: [
          { name: "source", durableDir: {} },
          { name: "kabiro-trust", durableDir: {} },
        ],
        snapshotConfig: { preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS" },
      }),
    ]).toEqual([false, true, false, true]);
    expect(await mockCtrl.getTag(tagRef)).toBeNull();
    const tag = await mockCtrl.ensureTag({
      metadata: tagRef,
      scope: "TAG_SCOPE_ATESPACE",
      sourceActor: { atespace: projSpace, name: "a1" },
    });
    expect(isReadyNativeTag(tag, createdTpl.metadata.uid)).toBe(true);
    expect(isReadyNativeTag(tag, crypto.randomUUID())).toBe(false);
    const forked = await mockCtrl.forkActor(
      { atespace: projSpace, name: "a2" },
      {
        metadata: { atespace: projSpace, name: "a2" },
        actorTemplate: { atespace: projSpace, name: tpl.metadata.name },
        sourceTag: tagRef,
      },
    );
    expect([
      forked.metadata.uid !== baseActor.metadata.uid,
      forked.sourceTag?.name,
      forked.status.snapshots?.[0]?.owner,
    ]).toEqual([true, tagRef.name, "SNAPSHOT_OWNER_TAG"]);
    expect(
      await mockCtrl.deleteTag(tagRef, { uid: tag.metadata.uid, version: tag.metadata.version }),
    ).toBe(true);
    expect(await mockCtrl.getTag(tagRef)).toBeNull();

    const gate = Promise.withResolvers<void>();
    const p = trackNativeOperation(gate.promise);
    gate.resolve();
    await p;
    await drainNativeOperations(500);

    expect([executionIdleMS({}), executionQuietMS({}), executionReviewMS({})]).toEqual([
      15 * 60_000,
      5 * 60_000,
      10 * 60_000,
    ]);
    let getCalls = 0;
    const demand = createRuntimeDemand(
      {
        get: async () => {
          getCalls++;
          await Bun.sleep(10);
          return { state: "ready", failure: null };
        },
        resumeForApp: async () => {},
      },
      { ready: () => false, use: () => true, waitForUpdate: async () => {} },
    );
    await Promise.all([demand("id-1", "u1"), demand("id-1", "u1")]);
    expect(getCalls).toBe(1);
  });
});
