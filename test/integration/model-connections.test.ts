import { expect, test } from "bun:test";
import type { ModelProbeResult } from "#domain/models";
import { createModelConnections } from "../../apps/kabiro/src/agents/models/connections";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import type {
  ModelSecrets,
  StoredModelConnection,
} from "../../apps/kabiro/src/agents/models/secrets";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();
const emptyLimits = {
  requests: null,
  tokens: null,
  remainingRequests: null,
  remainingTokens: null,
};
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const memSecrets = (stored: Map<string, StoredModelConnection>): ModelSecrets => ({
  configured: true,
  read: async (k) => stored.get(k),
  create: async (k, v) => {
    stored.set(k, v);
  },
});

async function withModelDb<T>(
  run: (ctx: {
    database: Db;
    manager: string;
    stored: Map<string, StoredModelConnection>;
  }) => Promise<T>,
  manager = uid(),
) {
  const host = await kabiroProcess();
  const database = host.connect();
  const stored = new Map<string, StoredModelConnection>();
  try {
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Model manager', ${`${manager}@provider.test`}, true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    return await run({ database, manager, stored });
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}

test("provider connections enforce System Manager authority, mask secrets, validate origins and version atomically", async () => {
  await withModelDb(async ({ database, manager, stored }) => {
    const outsider = uid();
    const connectionID = uid();
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${outsider}, 'Outsider', ${`${outsider}@provider.test`}, true)`;
    const controller = createModelConnections(database, memSecrets(stored), "provider-hmac-key");
    const input = {
      commandID: uid(),
      connectionID,
      version: 0,
      provider: "anthropic" as const,
      endpoint: null,
      apiKey: "secret-first-key",
    };

    await expect(controller.save(outsider, input)).rejects.toThrow("System Manager");
    await expect(controller.list(outsider)).rejects.toThrow("System Manager");
    const saved = await controller.save(manager, input);
    expect(saved).toMatchObject({ version: 1, configured: true, provider: "anthropic" });
    expect(JSON.stringify(saved)).not.toContain("secret-first-key");
    const persisted =
      await database.client`SELECT row_to_json(row) AS data FROM kabiro.model_settings row WHERE scope_type='connection' AND connection_id=${connectionID}`;
    expect(persisted).toHaveLength(1);
    expect(JSON.stringify(persisted)).not.toContain("secret-first-key");

    // Concurrent updates at version 1 admit exactly one; both historical versions resolve with HMAC check.
    const next = { ...input, version: 1, commandID: uid(), apiKey: "secret-second-key" };
    const parallel = await Promise.allSettled([
      controller.save(manager, next),
      controller.save(manager, { ...next, commandID: uid() }),
    ]);
    expect(parallel.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    expect(parallel.filter((v) => v.status === "rejected")).toHaveLength(1);
    expect((await controller.resolve(connectionID, 1)).apiKey).toBe("secret-first-key");
    expect((await controller.resolve(connectionID, 2)).apiKey).toBe("secret-second-key");
    expect((await controller.get(connectionID, manager)).version).toBe(2);

    await expect(
      controller.save(manager, {
        ...next,
        commandID: uid(),
        version: 2,
        endpoint: "https://not-allowed.test/v1",
      }),
    ).rejects.toThrow("modelAllowedOrigins");
  });
}, 60_000);

test("role selection probes models, adopts settings atomically, fences superseded probes and settles abandoned usage", async () => {
  await withModelDb(async ({ database, manager, stored }) => {
    const slow = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let status: ModelProbeResult["status"] = "ready";
    const observed: unknown[] = [];
    const controller = createModelConnections(
      database,
      memSecrets(stored),
      "role-probe-hmac-key",
      [],
      async ({ modelId, reasoningEffort }) => {
        observed.push({ modelId, reasoningEffort });
        if (modelId === "slow-model") {
          entered.resolve();
          await slow.promise;
        }
        return {
          status,
          modelId,
          toolCall: status === "ready",
          structuredOutput: status === "ready",
          limits: emptyLimits,
        };
      },
    );
    const select = (input: Parameters<typeof controller.selectRole>[1]) =>
      controller.selectRole(manager, input, new AbortController().signal);
    const settings = createModelSettingsController(database);

    try {
      const connection = await controller.save(manager, {
        commandID: uid(),
        connectionID: uid(),
        version: 0,
        provider: "openai",
        endpoint: null,
        apiKey: "test-openai-key",
      });

      // Concurrent probes on version 0: fast wins, delayed slow probe settles as superseded.
      const pending = select({
        commandID: uid(),
        settingsVersion: 0,
        connectionID: connection.connectionID,
        version: 1,
        role: "planning",
        modelId: "slow-model",
        confirmInference: true,
      });
      await entered.promise;
      const fastCommandID = uid();
      expect(
        (
          await select({
            commandID: fastCommandID,
            settingsVersion: 0,
            connectionID: connection.connectionID,
            version: 1,
            role: "planning",
            modelId: "fast-model",
            confirmInference: true,
          })
        ).status,
      ).toBe("ready");
      slow.resolve();
      expect((await pending).status).toBe("superseded");
      expect(await controller.roles(manager)).toContainEqual(
        expect.objectContaining({
          role: "planning",
          active: { connectionID: connection.connectionID, version: 1, modelId: "fast-model" },
          check: {
            commandID: fastCommandID,
            state: "finished",
            result: {
              status: "ready",
              modelId: "fast-model",
              toolCall: true,
              structuredOutput: true,
              limits: emptyLimits,
            },
          },
        }),
      );

      // Build role adopts model + OpenAI reasoning effort; unsupported probes leave settings unchanged.
      const buildCommandID = uid();
      const adoptedBuild = await select({
        commandID: buildCommandID,
        settingsVersion: 1,
        connectionID: connection.connectionID,
        version: 1,
        role: "build",
        modelId: "owned-sol",
        reasoningEffort: "high",
        confirmInference: true,
      });
      expect(adoptedBuild.status).toBe("ready");
      const current = await settings.get();
      expect(current).toMatchObject({ planningModelId: "fast-model", buildModelId: "owned-sol" });
      expect(current.rules.build.reasoningEffort).toBe("high");

      status = "unsupported";
      await select({
        commandID: uid(),
        settingsVersion: current.version,
        connectionID: connection.connectionID,
        version: 1,
        role: "build",
        modelId: "unsupported-model",
        reasoningEffort: "max",
        confirmInference: true,
      });
      expect(await settings.get()).toEqual(current);
      expect(await controller.roles(manager)).toContainEqual(
        expect.objectContaining({
          role: "build",
          active: { connectionID: connection.connectionID, version: 1, modelId: "owned-sol" },
          check: {
            commandID: buildCommandID,
            state: "finished",
            result: {
              status: "ready",
              modelId: "owned-sol",
              toolCall: true,
              structuredOutput: true,
              limits: emptyLimits,
            },
          },
        }),
      );

      // Stale settingsVersion is rejected before probing.
      const callsBefore = observed.length;
      await expect(
        select({
          commandID: uid(),
          settingsVersion: 0,
          connectionID: connection.connectionID,
          version: 1,
          role: "planning",
          modelId: "stale-model",
          confirmInference: true,
        }),
      ).rejects.toThrow("changed");
      expect(observed).toHaveLength(callsBefore);

      // recover() settles expired unsettled probe usage operations without touching fresh ones.
      const expired = uid();
      const fresh = uid();
      for (const id of [expired, fresh])
        await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at)
          VALUES(${`probe:${id}`},NULL,${manager},'probe','mastra','openai',${`model-${id}`},
            CASE WHEN ${id === fresh} THEN now() ELSE now()-interval '31 seconds' END)`;
      await controller.recover();
      const [expRow] =
        await database.client`SELECT outcome,settled_at FROM kabiro.usage_operation WHERE id=${`probe:${expired}`}`;
      const [freshRow] =
        await database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`probe:${fresh}`}`;
      expect(expRow?.["outcome"]).toBe("unknown");
      expect(expRow?.["settled_at"]).not.toBeNull();
      expect(freshRow?.["settled_at"]).toBeNull();
    } finally {
      slow.resolve();
    }
  });
}, 60_000);
