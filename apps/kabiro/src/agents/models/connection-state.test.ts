import { expect, test } from "bun:test";
import type { ModelConnectionView } from "#domain/models";
import { t } from "../../app/i18n/client";
import {
  type Catalogue,
  connectionLabel,
  describeRoleAccessStatus,
  formatConnectionSaveError,
  isConnectionFormLocked,
  isFreshAuthRequiredError,
  isProbingRole,
  nextPendingAdoption,
  nextPendingCheck,
  patchConnectionForm,
  startEditingConnection,
  upsertCatalogueConnection,
} from "./connection-state";

const sample: ModelConnectionView = {
  connectionID: "abcdef123456",
  version: 3,
  provider: "openai",
  endpoint: "https://my-resource.openai.azure.com/openai/v1",
  configured: true,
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
  const editingWithPending = {
    kind: "editing" as const,
    target: sample,
    provider: "openai" as const,
    apiKey: "",
    endpoint: "",
    pendingSave,
  };
  expect([
    editing.kind,
    isConnectionFormLocked(editing),
    isConnectionFormLocked({ kind: "viewing", saved: true }),
    isConnectionFormLocked(editingWithPending),
    isConnectionFormLocked({ ...editingWithPending, kind: "saving" }),
  ]).toEqual(["editing", false, false, false, true]);
  const patched = patchConnectionForm(editingWithPending, { apiKey: "new-key" });
  expect(patched).toMatchObject({ kind: "editing", apiKey: "new-key", pendingSave: undefined });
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

  const readyRole: Catalogue["roles"][number] = {
    role: "planning",
    active: { connectionID: sample.connectionID, version: 3, modelId: "gpt-6" },
    check: {
      commandID: "00000000-0000-4000-8000-000000000001",
      state: "finished",
      result: {
        status: "ready",
        modelId: "gpt-6",
        toolCall: true,
        structuredOutput: true,
        limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
      },
    },
  };
  expect(
    describeRoleAccessStatus({
      checking: false,
      active: readyRole,
      deploymentConfigured: false,
      endpoint: null,
    }),
  ).toBe(t("settingsCore.modelsStatusChecked"));
});

test.each([
  {
    name: "maps backend fresh-auth error to localized reauthDescription",
    cause: new Error("Sign in again before changing protected settings"),
    freshRequired: true,
    expected: t("settingsCore.reauthDescription"),
  },
  {
    name: "preserves ordinary Error messages via plainErrorMessage",
    cause: new Error("Model endpoint must use HTTPS"),
    freshRequired: false,
    expected: "Model endpoint must use HTTPS",
  },
  {
    name: "falls back to localized generic connection save error for non-Error causes",
    cause: "unexpected",
    freshRequired: false,
    expected: t("settingsCore.modelsSaveConnectionFailed"),
  },
])("connection save error formatting: $name", ({ cause, freshRequired, expected }) => {
  expect(isFreshAuthRequiredError(cause)).toBe(freshRequired);
  expect(formatConnectionSaveError(cause)).toBe(expected);
});
