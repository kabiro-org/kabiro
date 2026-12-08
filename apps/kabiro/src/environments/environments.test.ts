import { describe, expect, test } from "bun:test";
import {
  type EnvironmentSettingsView,
  type EnvironmentWrite,
  environmentBundle,
} from "#domain/project/environment";
import { createOpenBaoEnvironmentSecrets } from "./openbao";
import { selectRuntimeEnvironment } from "./runtime";
import {
  activeFilterCount,
  defaultVariableFilters,
  environmentError,
  environmentNotice,
  filterAndSortVariables,
  isEnvironmentBusy,
  isEnvironmentDirty,
  isVariableChanged,
  mergeImportedVariables,
  pendingEnvironmentRetry,
  previewEnvironmentImport,
} from "./settings-state";

describe("environments settings, OpenBao validation, and runtime selection", () => {
  test("settings state machine, anchored sorting, dirty detection, and .env import preview", () => {
    const savedView: EnvironmentSettingsView = {
      environment: "development",
      version: 2,
      canManage: true,
      storeConfigured: true,
      pending: false,
      pendingCommandID: null,
      variables: [
        { name: "ALPHA", runtime: true, verification: false },
        { name: "BETA", runtime: false, verification: true },
      ],
    };
    const retry: EnvironmentWrite = {
      commandID: "cmd-1",
      version: 2,
      variables: [{ name: "ALPHA", runtime: true, verification: false }],
    };
    expect(isEnvironmentBusy({ kind: "loading" })).toBe(true);
    expect(isEnvironmentBusy({ kind: "saving", retry })).toBe(true);
    expect(isEnvironmentBusy({ kind: "discarding", pendingRetry: retry })).toBe(true);
    expect(isEnvironmentBusy({ kind: "ready" })).toBe(false);
    expect(pendingEnvironmentRetry({ kind: "saving", retry })).toEqual(retry);
    expect(pendingEnvironmentRetry({ kind: "ready", pendingRetry: retry })).toEqual(retry);
    expect(environmentError({ kind: "load-error", message: "boom" })).toBe("boom");
    expect(environmentError({ kind: "ready", error: "save failed" })).toBe("save failed");
    expect(environmentNotice({ kind: "ready", notice: "Saved." })).toBe("Saved.");
    expect(environmentNotice({ kind: "loading" })).toBe("");

    expect(
      filterAndSortVariables(
        [
          { name: "ZZZ_RENAMED", runtime: true, verification: false },
          { name: "BETA", runtime: false, verification: true },
        ],
        savedView,
        { ...defaultVariableFilters(), search: "beta" },
        "name-asc",
        { kind: "editing", index: 0, sortAnchor: { name: "ALPHA", changed: false } },
      ).map((e) => e.index),
    ).toEqual([0, 1]);

    expect(
      isVariableChanged({ name: "ALPHA", runtime: true, verification: false }, savedView),
    ).toBe(false);
    expect(
      isVariableChanged(
        { name: "ALPHA", value: "new-secret", runtime: true, verification: false },
        savedView,
      ),
    ).toBe(true);
    expect(isEnvironmentDirty(savedView.variables, savedView)).toBe(false);
    expect(activeFilterCount({ ...defaultVariableFilters(), usage: "runtime" }, "name-desc")).toBe(
      2,
    );
    expect(
      mergeImportedVariables(
        [{ name: "ALPHA", runtime: false, verification: true }],
        [
          { name: "ALPHA", value: "updated" },
          { name: "NEW_VAR", value: "hello" },
        ],
      ),
    ).toEqual([
      { name: "ALPHA", value: "updated", runtime: false, verification: true },
      { name: "NEW_VAR", value: "hello", runtime: true, verification: false },
    ]);

    const ok = previewEnvironmentImport({
      kind: "open",
      text: "FOO=bar\nBAZ=qux",
      shown: false,
      result: { kind: "idle" },
    });
    expect(ok.kind === "open" && ok.result.kind).toBe("preview");
    const bad = previewEnvironmentImport({
      kind: "open",
      text: "NOT A VALID LINE",
      shown: false,
      result: { kind: "idle" },
    });
    expect(bad.kind === "open" && bad.result.kind).toBe("error");
  });

  test("OpenBao rejects non-HTTPS/credential/path URLs and fails closed when unconfigured; runtime selects boundaries", async () => {
    for (const address of [
      "http://localhost:8200",
      "https://token@store.test",
      "https://store.test/path",
    ])
      expect(() => createOpenBaoEnvironmentSecrets({ address, tokenFile: "/test" })).toThrow(
        "HTTPS",
      );
    const adapter = createOpenBaoEnvironmentSecrets({
      fetch: async () => {
        throw new Error("network called");
      },
    });
    expect(adapter.configured).toBe(false);
    await expect(
      adapter.read(`projects/${crypto.randomUUID()}/development/${crypto.randomUUID()}`),
    ).rejects.toThrow("unavailable");

    const bundle = environmentBundle.parse({
      variables: [
        { name: "NPM_TOKEN", runtime: true, verification: false },
        { name: "VERIFIED_RUNTIME", runtime: true, verification: true },
        { name: "VERIFICATION_ONLY", runtime: false, verification: true },
        { name: "DISABLED", runtime: false, verification: false },
      ].map((v) => ({ ...v, value: `owned-${v.name}` })),
    });
    expect(selectRuntimeEnvironment(bundle, false)).toEqual({
      variables: bundle.variables.slice(0, 2),
    });
    const verification = selectRuntimeEnvironment(bundle, true);
    expect(verification).toEqual({ variables: bundle.variables.slice(1, 2) });
    expect(verification.variables[0]?.value).toBe("owned-VERIFIED_RUNTIME");
    expect(bundle.variables).toHaveLength(4);
    for (const v of [false, true])
      expect(selectRuntimeEnvironment({ variables: [] }, v)).toEqual({ variables: [] });
  });
});
