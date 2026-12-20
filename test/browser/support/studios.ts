import { expect, type Page } from "@playwright/test";
import type {
  EnvironmentSettingsView,
  EnvironmentWrite,
  ReleaseSettingsView,
} from "#domain/project";
import { defaultExecutionPolicy, type ExecutionPolicy } from "#domain/usage";
import type { KabiroFunctionContext } from "../../../apps/kabiro/src/platform/server-functions/context";
import { mockKabiroFunctions } from "../../fixtures/server-functions";
import { unavailableWorkspaceMocks } from "./browser-seed";

export async function installDevExSettingsMocks(page: Page, projectID: string) {
  let envVersion = 0;
  let savedEnvVars: EnvironmentSettingsView["variables"] = [];
  const envWrites: EnvironmentWrite[] = [];

  let usageVersion = 0;
  let savedPolicy: ExecutionPolicy = defaultExecutionPolicy();
  const usageWrites: Array<{ policy: ExecutionPolicy }> = [];

  const candidateSHA = "c".repeat(40);
  const releaseWrites: Array<{ version: string; commitSHA: string; notes: string }> = [];
  let releaseView: ReleaseSettingsView = {
    canPublish: true,
    canManageAccess: false,
    configured: true,
    candidateSHA,
    lastVersion: "1.0.0",
    suggestions: { patch: "1.0.1", minor: "1.1.0", major: "2.0.0" },
    repositoryURL: "https://forge.test/org/inline-devex.git",
    registryURL: "https://registry.test",
    packageOwner: "org",
    contract: null,
    configurationError: null,
    releases: [],
    access: [],
  };

  const usageFixture: KabiroFunctionContext["usage"] = {
    async get() {
      return {
        selectedMonth: "2026-12",
        currentMonth: "2026-12",
        availableMonths: ["2026-12", "2026-11"],
        isCurrentMonth: true,
        totalTokens: { input: "0", output: "0", cacheRead: "0", cacheWrite: "0", steps: 0 },
        kabiro: savedPolicy,
        project: savedPolicy,
        effective: savedPolicy,
        version: usageVersion,
        timezone: "UTC",
        canEdit: true,
        detailScope: "project",
        summary: [],
      };
    },
    async set(_actor, _scope, raw) {
      const input = raw as { policy: ExecutionPolicy };
      usageWrites.push({ policy: input.policy });
      savedPolicy = input.policy;
      usageVersion += 1;
      return usageFixture.get(_actor, _scope);
    },
  };

  const envView = (scope: EnvironmentSettingsView["environment"]) => ({
    environment: scope,
    version: envVersion,
    canManage: true,
    storeConfigured: true,
    variables: savedEnvVars,
  });

  await mockKabiroFunctions(page, {
    workspaces: unavailableWorkspaceMocks("Compute is outside this UI fixture."),
    environments: {
      get: async (targetProjectID, _actor, scope) => {
        expect(targetProjectID).toBe(projectID);
        return envView(scope);
      },
      save: async (targetProjectID, _actor, scope, input) => {
        expect(targetProjectID).toBe(projectID);
        envWrites.push(input);
        savedEnvVars = input.variables.map(({ value: _value, ...meta }) => meta);
        envVersion += 1;
        return envView(scope);
      },
    },
    usage: usageFixture,
    releases: {
      view: async (_actor, targetProjectID) => {
        expect(targetProjectID).toBe(projectID);
        return structuredClone(releaseView);
      },
      publish: async (_actor, targetProjectID, input) => {
        expect(targetProjectID).toBe(projectID);
        const releaseID = crypto.randomUUID();
        releaseWrites.push({
          version: input.version,
          commitSHA: input.commitSHA,
          notes: input.notes,
        });
        releaseView = {
          ...releaseView,
          lastVersion: input.version,
          releases: [
            {
              id: releaseID,
              version: input.version,
              commitSHA: input.commitSHA,
              state: "pending",
              notes: input.notes,
              createdAt: new Date().toISOString(),
              publishedAt: null,
              endedAt: null,
              runURL: null,
              releaseURL: null,
              failure: null,
              artifacts: [],
            },
          ],
        };
        return { id: releaseID };
      },
    },
  });

  return { candidateSHA, envWrites, usageWrites, releaseWrites };
}
