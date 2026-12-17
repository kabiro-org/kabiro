import { describe, expect, test } from "bun:test";
import { type EnvironmentSettingsView, environmentBundle } from "#domain/project";
import { runtimeProjectEntryTokenV2 } from "#domain/runtime";
import { createOpenBaoEnvironmentSecrets } from "./openbao";
import { createRuntimeEnvironmentByActorEndpoint } from "./runtime";
import {
  activeFilterCount,
  defaultVariableFilters,
  filterAndSortVariables,
  isEnvironmentDirty,
  isVariableChanged,
  mergeImportedVariables,
  previewEnvironmentImport,
} from "./settings-state";

describe("environments settings, OpenBao validation, and runtime selection", () => {
  test("settings state machine, anchored sorting, dirty detection, and .env import preview", () => {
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
    const resolveSelected = async (storedBundle: typeof bundle | null, verification: boolean) => {
      const projectID = crypto.randomUUID();
      const actorUID = crypto.randomUUID();
      const commandID = crypto.randomUUID();
      const secret = "s".repeat(40);
      const container = "postgres";
      const secretKey = storedBundle ? `projects/${projectID}/development/${commandID}` : null;
      const endpoint = createRuntimeEnvironmentByActorEndpoint(
        {
          db: {
            transaction: async () => ({
              ok: true as const,
              attemptID: crypto.randomUUID(),
              projectID,
              generation: 1,
              verification,
              environmentPayload: { version: 1, environment: "development", secretKey },
              assignment: {},
            }),
          },
        } as never,
        {
          configured: true,
          read: async () =>
            storedBundle
              ? { commandID, bundle: storedBundle, updatedAt: new Date().toISOString() }
              : undefined,
          create: async () => {},
          renew: async () => {},
        },
        secret,
      );
      const res = await endpoint(
        new Request("https://kabiro.test/internal/runtime/environment", {
          headers: {
            authorization: `Bearer ${runtimeProjectEntryTokenV2(secret, projectID, container)}`,
            "X-Kabiro-Project-ID": projectID,
            "X-Kabiro-Runtime-Actor-UID": actorUID,
            "X-Kabiro-Runtime-Container": container,
          },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { environment: { bundle: typeof bundle } };
      return body.environment.bundle;
    };

    expect(await resolveSelected(bundle, false)).toEqual({
      variables: bundle.variables.slice(0, 2),
    });
    const verification = await resolveSelected(bundle, true);
    expect(verification).toEqual({ variables: bundle.variables.slice(1, 2) });
    expect(verification.variables[0]?.value).toBe("owned-VERIFIED_RUNTIME");
    expect(bundle.variables).toHaveLength(4);
    for (const v of [false, true])
      expect(await resolveSelected(null, v)).toEqual({ variables: [] });
  });

  test("createRuntimeEnvironmentByActorEndpoint overlaps OpenBao read with waitForWorkSource", async () => {
    const projectID = crypto.randomUUID();
    const actorUID = crypto.randomUUID();
    const attemptID = crypto.randomUUID();
    const commandID = crypto.randomUUID();
    const secret = "s".repeat(40);
    const secretKey = `projects/${projectID}/development/${commandID}`;
    const events: string[] = [];
    let connected = false;
    const sourceGate = Promise.withResolvers<void>();
    const secretStarted = Promise.withResolvers<void>();
    const endpoint = createRuntimeEnvironmentByActorEndpoint(
      {
        db: {
          transaction: async () => ({
            ok: true as const,
            attemptID,
            projectID,
            generation: 1,
            verification: false,
            environmentPayload: { version: 1, environment: "development", secretKey },
            assignment: {},
          }),
        },
      } as never,
      {
        configured: true,
        read: async () => {
          events.push("secret-read");
          secretStarted.resolve();
          return {
            commandID,
            bundle: {
              variables: [{ name: "API_KEY", value: "val", runtime: true, verification: false }],
            },
            updatedAt: new Date().toISOString(),
          };
        },
        create: async () => {},
        renew: async () => {},
      },
      secret,
      {
        sourceConnected: () => connected,
        waitForUpdate: async () => {
          events.push("wait-source");
          await sourceGate.promise;
        },
      },
    );
    const req = new Request("https://kabiro.test/internal/runtime/environment", {
      headers: {
        authorization: `Bearer ${runtimeProjectEntryTokenV2(secret, projectID, "work")}`,
        "X-Kabiro-Project-ID": projectID,
        "X-Kabiro-Runtime-Actor-UID": actorUID,
        "X-Kabiro-Runtime-Container": "work",
      },
    });
    const pending = endpoint(req);
    await secretStarted.promise;
    expect(events).toContain("secret-read");
    expect(events).toContain("wait-source");
    connected = true;
    sourceGate.resolve();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      environment: { bundle: { variables: Array<{ name: string }> } };
    };
    expect(body.environment.bundle.variables.map((v) => v.name)).toEqual(["API_KEY"]);
  });
});
