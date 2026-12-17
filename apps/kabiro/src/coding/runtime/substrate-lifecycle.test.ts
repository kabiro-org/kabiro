import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules } from "#domain/runtime";
import { createSubstrateControl, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { createMockSubstrateStore, fixtureRuntime } from "../../../../../test/fixtures/substrate";
import { selectRuntimeOwner } from "./controller";
import { createRuntimeDemand } from "./demand";
import {
  executionIdleMS,
  executionQuietMS,
  executionReviewMS,
  type IdlePreemptionCandidate,
  preemptIdleAttemptForCapacity,
  rankIdlePreemptionCandidates,
} from "./idle";
import { drainNativeOperations, trackNativeOperation } from "./substrate-resources";
import {
  absentBoundNativeResource,
  applyProjectExecutionPolicy,
  baseTagName,
  deleteNativeResource,
  ensureActorEgressPolicy,
  ensureProjectBaseTag,
  ensureSubstrateResources,
  extractPauseCheckpoint,
  resolveProjectBaseTag,
  retainedSubstrateConfiguration,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { substrateResourceReservation } from "./substrate-resources";
import { renderSubstrateTemplate } from "./substrate-template";
import {
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-workspaces";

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

describe("Substrate resources, configuration, tags, and lifecycle", () => {
  const atespace = "fa-owned-bound-provisioning";
  const template = renderTestTemplate(atespace, "runtime");

  test("ensureSubstrateResources creates idempotently and recovers lost Create replies", async () => {
    const store = new Set<string>();
    const roles: string[] = [];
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
      template,
      owner: call("owner"),
      editor: call("editor"),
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
      await absentBoundNativeResource(
        async () => {
          throw new SubstrateRPCError("NotFound", "absent");
        },
        "GetAtespace",
        {},
      ),
    ).toBeNull();
  });

  test("configuration, OOM step-up clamping, egress policy, and direct delete", async () => {
    const conn = {
      bridge: "/b",
      endpoint: "127.0.0.1:1",
      serverName: "api.ate-system.svc" as const,
      caFile: "/c",
      tokenFile: "/t",
    };
    const base: SubstrateWorkspaceConfiguration = substrateWorkspaceConfiguration({
      projectID: crypto.randomUUID(),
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
    const { projectID: _p, ...instInput } = base;
    expect(substrateInstallationConfiguration(instInput).resources).toEqual({
      cpuMilli: 1000,
      memoryMiB: 1536,
    });
    expect(substrateResourceReservation({})).toEqual({ cpuMilli: 1500, memoryMiB: 1024 });
    expect(retainedSubstrateConfiguration(base, base).projectID).toBe(base.projectID);
    const stepped = applyProjectExecutionPolicy(
      base,
      { computeTier: "small", egressHosts: ["extra.test"], cpuMilli: 4000, memoryMiB: 2048 },
      { applyTier: true, oomStepFrom: { cpuMilli: 1500, memoryMiB: 1536 } },
    );
    expect(stepped.resources?.memoryMiB).toBeLessThanOrEqual(2048);
    expect(stepped.egressHosts).toContain("extra.test");
    expect(
      resolveActorEgressRules({ connectorHost: "kabiro.test", connectorPort: 443, isolated: false })
        .length,
    ).toBeGreaterThan(0);

    const calls: string[] = [];
    const rpc = async (method: string) => {
      calls.push(method);
      if (calls.filter((m) => m === method).length > 1)
        throw new SubstrateRPCError(
          method.startsWith("Delete") ? "NotFound" : "AlreadyExists",
          "dup",
        );
      return { metadata: { atespace, name: "default", uid: crypto.randomUUID(), version: "1" } };
    };
    const rules = [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }];
    await ensureActorEgressPolicy(rpc, { atespace, name: "a1" }, rules);
    await ensureActorEgressPolicy(rpc, { atespace, name: "a1" }, rules);
    expect(
      await deleteNativeResource(
        rpc,
        "template",
        { atespace, name: "tpl-1" },
        crypto.randomUUID(),
        "1",
      ),
    ).toBe(true);
    expect(
      await deleteNativeResource(
        rpc,
        "template",
        { atespace, name: "tpl-1" },
        crypto.randomUUID(),
        "1",
      ),
    ).toBe(true);
    expect(calls).toEqual([
      "CreateActorEgressPolicy",
      "CreateActorEgressPolicy",
      "DeleteActorTemplate",
      "DeleteActorTemplate",
    ]);
  });

  test("base tags, checkpoint extraction, native lock, and owner dispatch", async () => {
    const projectID = crypto.randomUUID();
    const projSpace = `proj-${projectID.replaceAll("-", "")}`;
    const tpl = renderTestTemplate(projSpace);
    expect(baseTagName(tpl.metadata.name, 0)).not.toBe(baseTagName(tpl.metadata.name, 1));
    expect(baseTagName(tpl.metadata.name, 0, "development")).not.toBe(
      baseTagName(tpl.metadata.name, 0, "main-preview"),
    );
    expect(baseTagName("runtime", 0)).toBeNull();

    const store = createMockSubstrateStore(fixtureRuntime);
    const control = createSubstrateControl(store.call);
    await store.call("CreateAtespace", { atespace: { metadata: { name: projSpace } } });
    const createdTpl = (await store.call("CreateActorTemplate", { actorTemplate: tpl })) as {
      metadata: { uid: string };
    };
    const createdActor = (await store.call("CreateActor", {
      actor: {
        metadata: { atespace: projSpace, name: "a1" },
        actorTemplate: { atespace: projSpace, name: tpl.metadata.name },
      },
    })) as { metadata: { uid: string } };
    const expectedTag = baseTagName(tpl.metadata.name, 0);
    expect(expectedTag).toBeTruthy();
    expect(
      await ensureProjectBaseTag(control, {
        atespace: projSpace,
        templateName: tpl.metadata.name,
        envVersion: 0,
        actorName: "a1",
      }),
    ).toEqual({
      atespace: projSpace,
      name: expectedTag ?? "",
    });
    expect(
      await resolveProjectBaseTag(
        control,
        projSpace,
        tpl.metadata.name,
        0,
        createdTpl.metadata.uid,
      ),
    ).toBeDefined();
    expect(
      await resolveProjectBaseTag(control, projSpace, tpl.metadata.name, 0, crypto.randomUUID()),
    ).toBeUndefined();
    expect(
      extractPauseCheckpoint({
        metadata: {
          uid: createdActor.metadata.uid,
          name: "a1",
          version: "1",
          createTime: new Date().toISOString(),
        },
        actorTemplate: { atespace: projSpace, name: "r" },
        status: { state: "ACTOR_STATE_SUSPENDED", lastAssignedGeneration: 2 },
      }),
    ).toEqual({
      actorUID: createdActor.metadata.uid,
      generation: 2,
    });

    const owners = { isolated: "I", verification: "V", workspaces: "W" };
    expect([
      selectRuntimeOwner(owners, "staging"),
      selectRuntimeOwner(owners, "verification"),
      selectRuntimeOwner(owners, null),
    ]).toEqual(["I", "V", "W"]);
    const gate = Promise.withResolvers<void>();
    const p = trackNativeOperation(gate.promise);
    gate.resolve();
    await p;
    await drainNativeOperations(500);
  });

  test("idle preemption ranking, demand coalescing, and busy-candidate skip", async () => {
    expect([executionIdleMS({}), executionQuietMS({}), executionReviewMS({})]).toEqual([
      15 * 60_000,
      5 * 60_000,
      10 * 60_000,
    ]);
    const cands: IdlePreemptionCandidate[] = [
      {
        id: "a",
        kind: "personal",
        workspaceID: null,
        changeID: null,
        lastActivityAt: "2026-01-01T00:05:00Z",
      },
      {
        id: "b",
        kind: "ticket",
        workspaceID: null,
        changeID: null,
        lastActivityAt: "2026-01-01T00:01:00Z",
      },
      {
        id: "c",
        kind: "staging",
        workspaceID: null,
        changeID: null,
        lastActivityAt: "2026-01-01T00:00:00Z",
      },
    ];
    expect(rankIdlePreemptionCandidates(cands, "a").map((c) => c.id)).toEqual(["c", "b"]);

    let calls = 0;
    const demand = createRuntimeDemand(
      {
        get: async () => {
          calls++;
          await Bun.sleep(10);
          return { state: "ready", failure: null };
        },
        resumeForApp: async () => {},
      },
      { ready: () => false, use: () => true, waitForUpdate: async () => {} },
    );
    await Promise.all([demand("id-1", "u1"), demand("id-1", "u1")]);
    expect(calls).toBe(1);

    let txOpened = false;
    const fakeDb = {
      execute: async () => [
        {
          id: "busy-1",
          workspaceID: null,
          isolatedOwnerID: null,
          changeID: null,
          isolatedKind: null,
          workspaceKind: "personal",
          lastActivityAt: new Date(0),
        },
      ],
      transaction: async () => {
        txOpened = true;
      },
    };
    const preempted = await preemptIdleAttemptForCapacity(
      { db: fakeDb } as never,
      { pause: async () => undefined } as never,
      "req-1",
      { hub: { isIdleCandidate: () => false } as never },
    );
    expect([preempted, txOpened]).toEqual([false, false]);
  });
});
