import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules } from "#domain/runtime";
import { createSubstrateControl, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { createMockSubstrateStore, fixtureRuntime } from "../../../../../test/fixtures/substrate";
import { createRuntimeDemand } from "./demand";
import {
  executionIdleMS,
  executionQuietMS,
  executionReviewMS,
  type IdlePreemptionCandidate,
  rankIdlePreemptionCandidates,
} from "./idle";
import {
  applyActorEdgeConfiguration,
  applyProjectExecutionPolicy,
  baseTagName,
  drainNativeOperations,
  ensureProjectBaseTag,
  ensureSubstrateResources,
  resolveProjectBaseTag,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
  substrateResourceReservation,
  trackNativeOperation,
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
    const missing = createSubstrateControl(async () => {
      throw new SubstrateRPCError("NotFound", "absent");
    });
    expect(await missing.getAtespace(atespace)).toBeNull();
  });

  test("applyActorEdgeConfiguration derives Pod-owned defaults for minimal configuration.json", () => {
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
      connection: {
        bridge: "/usr/local/bin/kabiro-substrate-control",
        endpoint: "api.ate-system.svc:443",
        caFile: "/run/kabiro/substrate-control/ca.pem",
        tokenFile: "/run/kabiro/substrate-control/token",
      },
      provisioner: {
        bridge: "/usr/local/bin/kabiro-substrate-control",
        endpoint: "api.ate-system.svc:443",
        caFile: "/run/kabiro/substrate-control/ca.pem",
        tokenFile: "/run/kabiro/substrate-provisioner/token",
      },
      egressHosts: ["kabiro.example"],
    });
  });

  test("configuration, OOM step-up clamping, egress policy, and direct delete", async () => {
    const conn = {
      bridge: "/b",
      endpoint: "127.0.0.1:1",
      caFile: "/c",
      tokenFile: "/t",
    };
    const base: SubstrateInstallationConfiguration = substrateInstallationConfiguration({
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
    expect(base.resources).toEqual({ cpuMilli: 1000, memoryMiB: 1536 });
    expect(substrateResourceReservation({})).toEqual({ cpuMilli: 1000, memoryMiB: 1536 });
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
    const control = createSubstrateControl(rpc);
    const rules = [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }];
    await control.ensureActorEgressPolicy({ atespace, name: "a1" }, rules);
    await control.ensureActorEgressPolicy({ atespace, name: "a1" }, rules);
    expect(
      await control.deleteActorTemplate(
        { atespace, name: "tpl-1" },
        { uid: crypto.randomUUID(), version: "1" },
      ),
    ).toBe(true);
    expect(
      await control.deleteActorTemplate(
        { atespace, name: "tpl-1" },
        { uid: crypto.randomUUID(), version: "1" },
      ),
    ).toBe(true);
    expect(calls).toEqual([
      "CreateActorEgressPolicy",
      "CreateActorEgressPolicy",
      "DeleteActorTemplate",
      "DeleteActorTemplate",
    ]);
  });

  test("base tags, observation extraction, and native operation drain", async () => {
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
    await control.ensureAtespace(projSpace, EDITOR_PRINCIPAL);
    const createdTpl = await control.ensureActorTemplate(
      { atespace: projSpace, name: tpl.metadata.name },
      tpl,
    );
    const createdActor = await control.ensureActor(
      { atespace: projSpace, name: "a1" },
      {
        metadata: { atespace: projSpace, name: "a1" },
        actorTemplate: { atespace: projSpace, name: tpl.metadata.name },
      },
    );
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
    expect(createdActor.metadata.uid).toBeTruthy();

    const gate = Promise.withResolvers<void>();
    const p = trackNativeOperation(gate.promise);
    gate.resolve();
    await p;
    await drainNativeOperations(500);
  });

  test("idle preemption ranking and demand coalescing", async () => {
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
  });
});
