import { expect, test } from "bun:test";
import type { ModelConnectionView } from "#domain/conversation/model-connection";
import {
  connectionLabel,
  describeRoleAccessStatus,
  isConnectionFormLocked,
  isProbingRole,
  startEditingConnection,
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
});
