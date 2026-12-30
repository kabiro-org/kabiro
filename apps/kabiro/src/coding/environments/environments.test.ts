import { describe, expect, test } from "bun:test";
import {
  createMemo,
  createRoot,
  createSignal,
  createStore,
  flush,
  snapshot,
  untrack,
} from "solid-js";
import type { EnvironmentSettingsView } from "#domain/project";
import { createChangeEffect, shallowEqual } from "../../shared/change-effect";
import { createOpenBaoEnvironmentSecrets } from "./openbao";
import {
  consumeEnvironmentSecretPrefill,
  filterVariables,
  isEnvironmentDirty,
  isVariableChanged,
  mergeImportedVariables,
  stageEnvironmentSecretPrefill,
} from "./settings-state";

describe("environments settings, OpenBao validation, and runtime selection", () => {
  test.each(["replace secret", "rename", "delete", "grants"])(
    "dirty v1 draft saves its baseline after SSE v2: %s",
    async (edit) => {
      // Evaluate the actual non-rendering component setup and shared draft store.
      const source = await Bun.file(`${import.meta.dir}/settings.tsx`).text();
      const controls = await Bun.file(
        `${import.meta.dir}/../../app/ui/settings-controls.tsx`,
      ).text();
      const transpile = (text: string) => new Bun.Transpiler({ loader: "ts" }).transformSync(text);
      const makeDraftStore = new Function(
        "createStore",
        "untrack",
        "createChangeEffect",
        "shallowEqual",
        "snapshot",
        `${transpile(controls.slice(controls.indexOf("export function createSettingsDraftStore"), controls.indexOf("export type SettingsScopeOption")).replace("export function", "function"))}\nreturn createSettingsDraftStore;`,
      )(createStore, untrack, createChangeEffect, shallowEqual, snapshot);
      const setup = `${source.slice(
        source.indexOf("export function EnvironmentSettings"),
        source.indexOf("  return (\n    <section"),
      )}return { form, save };\n}`;
      const mount = new Function(
        "deps",
        `const { children, createMemo, createSignal, untrack, t, createAsyncRead, createChangeEffect, createSettingsAction, createSettingsDraftStore, consumeEnvironmentSecretPrefill, isEnvironmentDirty, filterVariables, mergeImportedVariables, plainErrorMessage, rpc } = deps;\n${transpile(setup.replace("export function", "function"))}\nreturn EnvironmentSettings;`,
      );
      await createRoot(async (dispose) => {
        try {
          const baseline: EnvironmentSettingsView = {
            environment: "development",
            version: 1,
            canManage: true,
            storeConfigured: true,
            variables: [{ name: "KEY", runtime: true, verification: false }],
          };
          const [view, setView] = createSignal(baseline);
          let submitted:
            | {
                version: number;
                variables: Array<{
                  name: string;
                  value?: string;
                  runtime: boolean;
                  verification: boolean;
                }>;
              }
            | undefined;
          const { form, save } = mount({
            children: () => () => undefined,
            createMemo,
            createSignal,
            untrack,
            t: (key: string) => key,
            createAsyncRead: () => ({
              data: view,
              loading: () => false,
              error: () => "",
              mutate: setView,
              reload: async () => {},
            }),
            createChangeEffect,
            createSettingsAction: () => ({
              busy: () => false,
              disposed: () => false,
              error: () => "",
              setError: () => {},
              reset: () => {},
              setNotice: () => {},
              run: (fn: () => Promise<unknown>) => fn(),
            }),
            createSettingsDraftStore: makeDraftStore,
            consumeEnvironmentSecretPrefill,
            isEnvironmentDirty,
            filterVariables,
            mergeImportedVariables,
            plainErrorMessage: (message: string) => message,
            rpc: {
              saveEnvironment: async ({ input }: { input: typeof submitted }) => {
                submitted = input;
                return { ...baseline, version: 3 };
              },
            },
          })({ projectID: "p" });
          form.update(
            (draft: { variables: Array<{ name: string; value?: string; runtime: boolean }> }) => {
              const variable = draft.variables[0];
              if (!variable) throw new Error("missing variable");
              if (edit === "replace secret") variable.value = "new-secret";
              if (edit === "rename") variable.name = "RENAMED";
              if (edit === "delete") draft.variables = [];
              if (edit === "grants") variable.runtime = false;
            },
          );
          flush();
          setView({
            ...baseline,
            version: 2,
            variables: [
              ...baseline.variables,
              { name: "CONCURRENT", runtime: true, verification: true },
            ],
          });
          flush();
          await save({ preventDefault() {} });
          expect(submitted?.version).toBe(1);
          expect(submitted?.variables.some((v) => v.name === "CONCURRENT")).toBe(false);
          if (edit === "delete") expect(submitted?.variables).toEqual([]);
          else {
            const variable = submitted?.variables[0];
            expect(variable?.name).toBe(edit === "rename" ? "RENAMED" : "KEY");
            expect(variable?.runtime).toBe(edit !== "grants");
            expect(variable?.value).toBe(edit === "replace secret" ? "new-secret" : undefined);
            expect(variable).not.toHaveProperty("id");
          }
        } finally {
          dispose();
        }
      });
    },
  );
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
          { id: "v1", name: "ZZZ_RENAMED", runtime: true, verification: false },
          { id: "v2", name: "BETA", runtime: false, verification: true },
        ],
        "beta",
        "v1",
      ).map((e) => e.id),
    ).toEqual(["v2", "v1"]);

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
        [{ id: "v1", name: "ALPHA", runtime: false, verification: true }],
        [
          { name: "ALPHA", value: "updated" },
          { name: "NEW_VAR", value: "hello" },
        ],
      ).map(({ id: _id, ...rest }) => rest),
    ).toEqual([
      { name: "ALPHA", value: "updated", runtime: false, verification: true },
      { name: "NEW_VAR", value: "hello", runtime: true, verification: false },
    ]);
    stageEnvironmentSecretPrefill("proj-1", ["DATABASE_URL", "STRIPE_KEY", "DATABASE_URL"]);
    expect(consumeEnvironmentSecretPrefill("proj-1")).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
    expect(consumeEnvironmentSecretPrefill("proj-1")).toEqual([]);
  });

  test.each([128, 129, 140])("secret prefills evict oldest entries at capacity (%s)", (count) => {
    for (let i = 0; i < count; i++) stageEnvironmentSecretPrefill(`bounded-${i}`, ["TOKEN"]);
    for (let i = 0; i < count; i++) {
      expect(consumeEnvironmentSecretPrefill(`bounded-${i}`)).toEqual(
        i < count - 128 ? [] : ["TOKEN"],
      );
    }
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
    await expect(adapter.read(`projects/${crypto.randomUUID()}/development/v1`)).rejects.toThrow(
      "unavailable",
    );
  });
});
