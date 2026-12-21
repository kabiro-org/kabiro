import { describe, expect, test } from "bun:test";
import type { EnvironmentSettingsView } from "#domain/project";
import { createOpenBaoEnvironmentSecrets } from "./openbao";
import {
  filterVariables,
  isEnvironmentDirty,
  isVariableChanged,
  mergeImportedVariables,
} from "./settings-state";

describe("environments settings, OpenBao validation, and runtime selection", () => {
  test("variable filtering keeps edited row visible, tracks dirty state, and merges imports", () => {
    const savedView: EnvironmentSettingsView = {
      environment: "development",
      version: 2,
      canManage: true,
      storeConfigured: true,
      variables: [
        { name: "ALPHA", runtime: true, verification: false },
        { name: "BETA", runtime: false, verification: true },
      ],
    };

    expect(
      filterVariables(
        [
          { name: "ZZZ_RENAMED", runtime: true, verification: false },
          { name: "BETA", runtime: false, verification: true },
        ],
        "beta",
        0,
      ).map((e) => e.index),
    ).toEqual([1, 0]);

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
  });

  test("OpenBao rejects non-HTTPS/credential/path URLs and fails closed when unconfigured", async () => {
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
  });
});
