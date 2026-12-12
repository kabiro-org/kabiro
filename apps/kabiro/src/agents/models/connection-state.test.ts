import { expect, test } from "bun:test";
import type { ModelConnectionView } from "#domain/models";
import {
  type Catalogue,
  connectionLabel,
  describeRoleAccessStatus,
  isConnectionFormLocked,
  isProbingRole,
  nextPendingAdoption,
  nextPendingCheck,
  startEditingConnection,
  upsertCatalogueConnection,
} from "./connection-state";

const sample: ModelConnectionView = {
  connectionID: "abcdef123456",
  version: 3,
  provider: "openai",
  endpoint: "https://my-resource.openai.azure.com/openai/v1",
  configured: true,
  pendingCommandID: null,
};

test("connectionLabel, lock state, probing role, and role access status", () => {
  expect(connectionLabel(sample)).toBe("Azure · my-resource · abcdef");
  expect(
    connectionLabel({ connectionID: "1234567890", provider: "anthropic", endpoint: null }),
  ).toBe("anthropic · 123456");
  const editing = startEditingConnection(sample);
  const pendingSave = {
    commandID: "cmd-1",
    connectionID: sample.connectionID,
    version: 3,
    provider: "openai" as const,
    endpoint: null,
    apiKey: "secret",
  };
  expect([
    editing.kind,
    isConnectionFormLocked(editing),
    isConnectionFormLocked({ kind: "viewing", saved: true }),
    isConnectionFormLocked({
      kind: "editing",
      target: sample,
      provider: "openai",
      apiKey: "",
      endpoint: "",
      pendingSave,
    }),
  ]).toEqual(["editing", false, false, true]);
  const probe = { kind: "probing" as const, role: "build" as const, abort: new AbortController() };
  expect([
    isProbingRole(probe, "build"),
    isProbingRole(probe, "planning"),
    isProbingRole({ kind: "idle" }, "build"),
  ]).toEqual([true, false, false]);
  for (const [checking, deploymentConfigured, exp] of [
    [true, false, "Checking access…"],
    [false, false, "Not configured"],
    [false, true, "Access not checked"],
  ] as const)
    expect(
      describeRoleAccessStatus({
        checking,
        active: undefined,
        deploymentConfigured,
        endpoint: null,
      }),
    ).toBe(exp);

  const catalogue: Catalogue = {
    providers: [],
    connections: [sample],
    roles: [],
    deployment: [
      {
        role: "planning",
        provider: "openai",
        modelId: "gpt-6",
        endpoint: null,
        configured: true,
        connectionID: "dep-1",
      },
    ],
  };
  const adopted = nextPendingAdoption(catalogue, "dep-1", undefined);
  expect(nextPendingAdoption(catalogue, "dep-1", adopted)).toBe(adopted);
  expect(() => nextPendingAdoption(catalogue, "missing", undefined)).toThrow();

  const checkReq = {
    settingsVersion: 1,
    connectionID: sample.connectionID,
    version: 3,
    role: "build" as const,
    modelId: "gpt-6",
    confirmInference: true as const,
  };
  const check = nextPendingCheck(undefined, checkReq);
  expect(nextPendingCheck(check, checkReq)).toBe(check);
  expect(nextPendingCheck(check, { ...checkReq, modelId: "gpt-6.1" }).commandID).not.toBe(
    check.commandID,
  );

  const updated = upsertCatalogueConnection(catalogue, { ...sample, version: 4 });
  expect(updated?.connections.map((c) => c.version)).toEqual([4]);
});
