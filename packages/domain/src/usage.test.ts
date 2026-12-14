import { expect, test } from "bun:test";
import { fixtureValue } from "../../../test/fixtures/value";
import * as MS from "./models";
import { modelRoleConnectionInput, resolveRoleModel } from "./models";
import * as EP from "./usage";
import * as U from "./usage";

const uid = () => crypto.randomUUID();

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

const defPol = (o = {}) => ({ ...EP.defaultExecutionPolicy(), ...o });

test("execution policy, model settings, role inheritance, and usage pricing", () => {
  const pol = EP.defaultExecutionPolicy();
  const dec = (spent: bigint, unknown = false) =>
    EP.spendingDecision({ capUSD: pol.spendingUSD, knownNanoUSD: spent, unknown });
  expect(dec(1000n, true).allowed).toBe(true);
  pol.spendingUSD = 1;
  expect([
    dec(800_000_000n).warning,
    dec(1_000_000_000n).allowed,
    dec(1_000_000_000n).reason,
    dec(0n, true).allowed,
    dec(0n, true).reason,
    dec(0n, true).warning,
  ]).toEqual([true, false, "spending-budget-used", true, null, false]);

  const k = defPol({ spendingUSD: 100, defaultUserUSD: 50, cpuMilli: 2000 });
  const p = defPol({ spendingUSD: 50, defaultUserUSD: 25, cpuMilli: 1000 });
  expect([
    EP.tighterExecutionPolicy(k, p),
    EP.tighterExecutionPolicy(k, { ...p, spendingUSD: 200 }),
    EP.tighterExecutionPolicy(k, { ...p, defaultUserUSD: 75 }),
    EP.validExecutionPolicy(defPol({ spendingUSD: 50, defaultUserUSD: 60 })),
    EP.validExecutionPolicy(defPol({ spendingUSD: 50, defaultUserUSD: 50 })),
  ]).toEqual([true, false, false, false, true]);
  expect(EP.effectiveExecutionPolicy(k, null)).toEqual({ ...k, defaultUserUSD: null });
  expect(
    EP.parseStoredExecutionPolicy({ codingUSD: 42, finishPercent: 15, computeTier: "medium" }),
  ).toEqual({
    ...EP.defaultExecutionPolicy(),
    spendingUSD: 42,
    computeTier: "medium",
  });
  expect(EP.resolveEffectiveMemberCap(100, null)).toBe(100);
  expect(EP.resolveEffectiveMemberCap(100, { mode: "unlimited" })).toBeNull();
  expect(EP.resolveEffectiveMemberCap(100, { mode: "usd", usd: 250 })).toBe(250);
  expect([
    EP.validateMemberCapOverride(200, null),
    EP.validateMemberCapOverride(200, { mode: "unlimited" }),
    EP.validateMemberCapOverride(200, { mode: "usd", usd: 200 }),
    EP.validateMemberCapOverride(200, { mode: "usd", usd: 201 }),
    EP.validateMemberCapOverride(null, { mode: "usd", usd: 500 }),
  ]).toEqual([true, true, true, false, true]);
  expect([
    EP.isCappedUsagePurpose("coding"),
    EP.isCappedUsagePurpose("research"),
    EP.isCappedUsagePurpose("probe"),
    EP.isUserAttributedUsagePurpose("coding"),
    EP.isUserAttributedUsagePurpose("requirements"),
    EP.isUserAttributedUsagePurpose("research"),
    EP.isUserAttributedUsagePurpose("learning"),
  ]).toEqual([true, true, false, true, true, false, false]);
  const exportCmd = (range: unknown) =>
    ok(EP.usageExportCommand, {
      projectID: null,
      format: "csv",
      granularity: "summary",
      range,
      anonymizeDevelopers: true,
    });
  expect([
    ok(EP.usageMonth, "2026-12"),
    ok(EP.usageMonth, "2026-13"),
    exportCmd({ kind: "custom", from: "2026-02-28", to: "2026-02-28" }),
    exportCmd({ kind: "custom", from: "2026-02-30", to: "2026-02-30" }),
    exportCmd({ kind: "month", month: "2026-12" }),
  ]).toEqual([true, false, true, false, true]);
  const cOk = (ex = {}) =>
    ok(EP.executionPolicyCommand, { commandID: uid(), version: 0, policy: {}, ...ex });
  expect([
    cOk({ timezone: "invalid" }),
    cOk({ timezone: "" }),
    cOk(),
    cOk({ timezone: "UTC" }),
  ]).toEqual([false, false, true, true]);

  const tiers = [
    ["small", "workspace", 1000, 1536],
    ["medium", "workspace", 2500, 6144],
    ["large", "workspace", 4000, 12288],
    ["small", "browser", 1500, 1536],
    ["small", "preview", 1000, 1024],
    ["medium", "preview", 1500, 1536],
    ["large", "browser", 3000, 4096],
  ] as const;
  for (const [tier, kind, cpuMilli, memoryMiB] of tiers)
    expect(EP.computeTierResources(tier, kind)).toEqual({ cpuMilli, memoryMiB });
  expect(EP.defaultExecutionPolicy().overcommitPercent).toBe(150);

  const step = (c: number, m: number, ceil?: [number, number]) =>
    EP.nextOomStepUp(
      { cpuMilli: c, memoryMiB: m },
      ceil ? { cpuMilli: ceil[0], memoryMiB: ceil[1] } : undefined,
    );
  expect([
    step(1000, 1024),
    step(1500, 1536),
    step(2000, 2048),
    step(2500, 3072),
    step(3000, 4096),
  ]).toEqual([
    { cpuMilli: 1500, memoryMiB: 1536 },
    { cpuMilli: 2000, memoryMiB: 2048 },
    { cpuMilli: 2500, memoryMiB: 3072 },
    { cpuMilli: 3000, memoryMiB: 4096 },
    null,
  ]);
  expect([step(1000, 1024, [1500, 1280]), step(1500, 1536, [1500, 1536])]).toEqual([
    { cpuMilli: 1500, memoryMiB: 1280 },
    null,
  ]);

  const lim = { cpuMilli: 1000, memoryMiB: 1024 };
  expect([
    EP.effectiveComputeReservation(lim, 100, true),
    EP.effectiveComputeReservation(lim, 200, false),
    EP.effectiveComputeReservation(lim, 200, true),
    EP.effectiveComputeReservation(lim, 150, true),
  ]).toEqual([lim, lim, { cpuMilli: 500, memoryMiB: 512 }, { cpuMilli: 667, memoryMiB: 683 }]);
  const k2 = defPol({ cpuMilli: 3000, overcommitPercent: 150 });
  expect([
    EP.tighterExecutionPolicy(k2, defPol({ computeTier: "medium" })),
    EP.tighterExecutionPolicy(k2, defPol({ computeTier: "large" })),
    EP.tighterExecutionPolicy(k2, defPol({ overcommitPercent: 200 })),
  ]).toEqual([true, false, false]);
  expect(
    EP.effectiveExecutionPolicy(k2, defPol({ computeTier: "medium", overcommitPercent: 120 })),
  ).toMatchObject({ computeTier: "medium", overcommitPercent: 120 });

  const conn = {
    commandID: uid(),
    connectionID: uid(),
    version: 1,
    settingsVersion: 0,
    role: "build",
    modelId: "gpt-6.1-sol",
    confirmInference: true,
  };
  expect(modelRoleConnectionInput.parse({ ...conn, reasoningEffort: "high" }).reasoningEffort).toBe(
    "high",
  );
  for (const reasoningEffort of ["low", "none", "invalid"])
    expect(ok(modelRoleConnectionInput, { ...conn, reasoningEffort })).toBe(false);
  for (const reasoningEffort of ["low", "high"] as const)
    expect(
      modelRoleConnectionInput.parse({ ...conn, role: "planning", reasoningEffort })
        .reasoningEffort,
    ).toBe(reasoningEffort);

  const rules = {
    planning: { models: ["plan"], allowOverride: true },
    build: { models: ["build"], allowOverride: true },
  };
  expect(MS.modelRulesInput.parse(rules).build).toHaveProperty("reasoningEffort", "medium");
  for (const r of ["medium", "high", "xhigh", "max"])
    expect(
      MS.modelRulesInput.parse({ ...rules, build: { ...rules.build, reasoningEffort: r } }).build,
    ).toHaveProperty("reasoningEffort", r);
  for (const r of ["none", "minimal", "low", "", null])
    expect(
      ok(MS.modelRulesInput, { ...rules, build: { ...rules.build, reasoningEffort: r } }),
    ).toBe(false);

  expect(
    MS.approvedModelCatalogue({
      planningModelId: "plan",
      buildModelId: "build",
      additionalIds: " plan, other, ,other ",
    }),
  ).toEqual(["plan", "build", "other"]);
  const mdOk = (o: Record<string, unknown>) =>
    ok(MS.modelDefaultsInput, { planningModelId: "plan", buildModelId: "build", version: 0, ...o });
  for (const planningModelId of ["https://evil.invalid", "Bearer secret", "", "a".repeat(201)])
    expect(mdOk({ planningModelId })).toBe(false);
  expect([
    mdOk({ planningModelId: "valid/model-v2", version: -1 }),
    mdOk({ apiKey: "secret" }),
  ]).toEqual([false, false]);

  const base = {
    systemModelId: "system",
    catalogue: ["system", "project", "personal"],
    systemRule: { models: ["system", "project", "personal"], allowOverride: true },
    project: { modelId: null, models: null, allowOverride: null },
    personalModelId: null,
  };
  expect([
    resolveRoleModel(base).source,
    resolveRoleModel({ ...base, project: { ...base.project, modelId: "project" } }).source,
    resolveRoleModel({ ...base, catalogue: ["personal"] }).available,
    resolveRoleModel({ ...base, project: { ...base.project, models: ["withdrawn"] } }).models,
  ]).toEqual(["system", "project", false, []]);
  expect(resolveRoleModel({ ...base, personalModelId: "personal" })).toMatchObject({
    modelId: "personal",
    source: "personal",
    lockedReason: null,
  });
  const sLock = resolveRoleModel({
    ...base,
    systemRule: { models: ["system"], allowOverride: false },
    project: { modelId: "project", models: ["system", "project"], allowOverride: true },
    personalModelId: "personal",
  });
  expect(sLock).toMatchObject({
    modelId: "system",
    models: ["system"],
    allowOverride: false,
    lockedReason: "Locked by System Manager",
  });
  expect(sLock.ignoredReason).not.toBeNull();
  const pLock = resolveRoleModel({
    ...base,
    project: { modelId: "project", models: ["project"], allowOverride: false },
    personalModelId: "personal",
  });
  expect(pLock).toMatchObject({
    modelId: "project",
    source: "project",
    lockedReason: "Locked by Project Manager",
    available: true,
  });

  const rate = U.usageRate.parse({
    provider: "p",
    model: "m",
    source: "catalogue",
    fetchedAt: "2026-10-11T00:00:00.000Z",
    tiers: [{ above: 0, input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
  });
  const t0 = fixtureValue(rate.tiers[0], "t0");
  const c = { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, reasoning: 40 };
  expect(U.estimateUsage(c, rate)).toEqual({
    nanoUSD: "729000",
    knownNanoUSD: "729000",
    complete: true,
  });
  expect(U.estimateUsage({ ...c, cacheRead: null }, rate)).toEqual({
    nanoUSD: null,
    knownNanoUSD: "725000",
    complete: false,
  });
  const tiered = { ...rate, tiers: [t0, { ...t0, above: 100, input: 4 }] };
  expect([
    U.estimateUsage({ ...c, reasoning: null }, rate).nanoUSD,
    U.estimateUsage(U.unknownCounters(), rate).nanoUSD,
    U.estimateUsage(c, null).nanoUSD,
    U.estimateUsage({ ...c, input: 0 }, { ...rate, tiers: [{ ...t0, input: null }] }).complete,
    U.estimateUsage(c, {
      ...rate,
      tiers: [{ above: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
    }).nanoUSD,
    U.estimateUsage(c, tiered).nanoUSD,
    U.estimateUsage({ ...c, input: 70 }, tiered).nanoUSD,
    U.estimateUsage({ ...c, cacheRead: null }, tiered).nanoUSD,
    ok(U.usageRate, { ...tiered, tiers: tiered.tiers.toReversed() }),
  ]).toEqual(["729000", null, null, true, "0", "929000", "669000", null, false]);
});

test.each([
  { host: "cdn.contentful.com", valid: true },
  { host: "API.ADAC.DE", valid: true },
  { host: "aiplatform.googleapis.com", valid: true },
  { host: "*.contentful.com", valid: false },
  { host: "127.0.0.1", valid: false },
  { host: "199.232.191.18", valid: false },
  { host: "0xa9.0xfe.0xa9.0xfe", valid: false },
  { host: "0x7f.0.0.1", valid: false },
  { host: "169.254.169.0xfe", valid: false },
  { host: "169-254-169-254.nip.io", valid: false },
  { host: "127.0.0.1.sslip.io", valid: false },
  { host: "localhost", valid: false },
  { host: "kabiro.localhost", valid: false },
  { host: "kabiro-edge.kabiro-local.svc.cluster.local", valid: false },
  { host: "api.ate-system.svc", valid: false },
  { host: "api.ate-system.svc.prod", valid: false },
  { host: "metadata.google.internal", valid: false },
  { host: "router.home.arpa", valid: false },
])("egressHost validation ($host -> $valid)", ({ host, valid }) => {
  expect(EP.isAllowedEgressHostname(host)).toBe(valid);
  expect(ok(EP.executionPolicy, { egressHosts: [host] })).toBe(valid);
});

test("effectiveExecutionPolicy merges global and project egressHosts and tierOomCeiling bounds step-ups", () => {
  const kabiro = EP.executionPolicy.parse({
    egressHosts: ["CDN.CONTENTFUL.COM", "cdn.contentful.com"],
  });
  const project = EP.executionPolicy.parse({
    computeTier: "medium",
    egressHosts: ["aiplatform.googleapis.com", "cdn.contentful.com"],
  });
  expect(kabiro.egressHosts).toEqual(["cdn.contentful.com"]);
  expect(EP.effectiveExecutionPolicy(kabiro, project).egressHosts).toEqual([
    "cdn.contentful.com",
    "aiplatform.googleapis.com",
  ]);
  expect(EP.nextOomStepUp({ cpuMilli: 2000, memoryMiB: 2048 }, EP.tierOomCeiling("small"))).toEqual(
    {
      cpuMilli: 2500,
      memoryMiB: 3072,
    },
  );
  expect(
    EP.nextOomStepUp({ cpuMilli: 3000, memoryMiB: 4096 }, EP.tierOomCeiling("small")),
  ).toBeNull();
  expect(
    EP.nextOomStepUp({ cpuMilli: 3000, memoryMiB: 4096 }, EP.tierOomCeiling("medium")),
  ).toEqual({
    cpuMilli: 3000,
    memoryMiB: 6144,
  });
  expect(EP.nextOomStepUp({ cpuMilli: 3000, memoryMiB: 6144 }, EP.tierOomCeiling("large"))).toEqual(
    {
      cpuMilli: 4000,
      memoryMiB: 8192,
    },
  );
});
