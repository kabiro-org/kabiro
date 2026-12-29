import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules } from "#domain/runtime";
import { fixtureRuntime } from "../../../../../test/fixtures/substrate";
import { executionIdleMS, executionQuietMS, executionReviewMS } from "./idle";
import {
  applyActorEdgeConfiguration,
  applyProjectExecutionPolicy,
  substrateInstallationConfiguration,
} from "./substrate-config";
import { substrateResourceReservation } from "./substrate-template";

const EDITOR_PRINCIPAL = "user:system:serviceaccount:owned:kabiro-control";
const WORKLOAD_IMAGE = `registry.test/native@sha256:${"a".repeat(64)}`;

describe("Substrate configuration, tier clamping, egress, and idle defaults", () => {
  test("derives Pod edge defaults, clamps compute tiers, resolves egress rules, and sets idle bounds", () => {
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
          KABIRO_ACTOR_CONNECTOR_URL: "https://kabiro.example/internal/runtime-ready",
          KABIRO_RUNTIME_ARTIFACTS: JSON.stringify({ "runtime-host": WORKLOAD_IMAGE }),
        },
      ),
    );
    expect(derived).toMatchObject({
      editorPrincipal: "user:system:serviceaccount:kabiro:kabiro",
      workloadImage: WORKLOAD_IMAGE,
      egressHosts: ["kabiro.example"],
    });

    const conn = { bridge: "/b", endpoint: "127.0.0.1:1", caFile: "/c", tokenFile: "/t" };
    const base = substrateInstallationConfiguration({
      connection: conn,
      provisioner: conn,
      editorPrincipal: EDITOR_PRINCIPAL,
      connectorURL: "https://kabiro.test/internal/runtime-ready",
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
    expect([executionIdleMS({}), executionQuietMS({}), executionReviewMS({})]).toEqual([
      15 * 60_000,
      5 * 60_000,
      10 * 60_000,
    ]);
  });
});
