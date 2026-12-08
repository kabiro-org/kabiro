import { expect, test } from "bun:test";
import type { ModelProbeResult } from "#domain/conversation/model-connection";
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
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Owned manager', ${`${manager}@provider.test`}, true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    return await run({ database, manager, stored });
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}

test("role probes are admitted once, replay without inference and fence delayed settings writes", async () => {
  await withModelDb(async ({ database, manager, stored }) => {
    const connectionID = uid();
    let calls = 0;
    const slow = Promise.withResolvers<void>(),
      admitted = Promise.withResolvers<void>();
    const controller = createModelConnections(
      database,
      memSecrets(stored),
      "owned-probe-key",
      [],
      async ({ modelId }) => {
        calls++;
        if (modelId === "slow-model") {
          admitted.resolve();
          await slow.promise;
        }
        return {
          status: "ready",
          modelId,
          toolCall: true,
          structuredOutput: true,
          limits: emptyLimits,
        };
      },
    );
    const select = (input: Parameters<typeof controller.selectRole>[1]) =>
      controller.selectRole(manager, input, new AbortController().signal);
    try {
      await controller.save(manager, {
        commandID: uid(),
        connectionID,
        version: 0,
        provider: "anthropic",
        endpoint: null,
        apiKey: "protected-test-key",
      });
      const first = {
        commandID: uid(),
        settingsVersion: 0,
        connectionID,
        version: 1,
        role: "planning" as const,
        modelId: "slow-model",
        confirmInference: true as const,
      };
      const pending = select(first);
      await admitted.promise;
      await expect(select(first)).rejects.toThrow("already admitted");
      const next = { ...first, commandID: uid(), modelId: "fast-model" };
      expect((await select(next)).status).toBe("ready");
      slow.resolve();
      expect((await pending).status).toBe("superseded");
      expect((await select(next)).status).toBe("ready");
      expect((await select(first)).status).toBe("superseded");
      expect(calls).toBe(2);
      expect(await controller.roles(manager)).toContainEqual(
        expect.objectContaining({
          role: "planning",
          active: { connectionID, version: 1, modelId: "fast-model" },
        }),
      );
      expect(await createModelSettingsController(database).get()).toMatchObject({
        source: "administrator",
        version: 1,
        planningModelId: "fast-model",
      });
      await expect(select({ ...next, commandID: uid() })).rejects.toThrow("changed");
      expect(calls).toBe(2);
      expect(
        JSON.stringify(
          await database.client`SELECT row_to_json(probe) FROM kabiro.operation probe WHERE kind='models.role_probe'`,
        ),
      ).not.toContain("protected-test-key");
    } finally {
      slow.resolve();
    }
  });
}, 60_000);

test("provider saves persist intent before OpenBao, recover response loss, mask reads and retain exact versions", async () => {
  await withModelDb(async ({ database, manager, stored }) => {
    const outsider = uid(),
      connectionID = uid();
    let writes = 0,
      loseResponse = true;
    const secrets: ModelSecrets = {
      configured: true,
      read: async (k) => stored.get(k),
      async create(key, value) {
        const [intent] = await database.client`SELECT id FROM kabiro.operation
          WHERE kind='models.connection_write' AND idempotency_key=${`models.connection_write:${key}`}`;
        expect(intent).toBeDefined();
        expect(stored.has(key)).toBe(false);
        writes++;
        stored.set(key, value);
        if (loseResponse) {
          loseResponse = false;
          throw new Error("Lost OpenBao acknowledgement");
        }
      },
    };
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${outsider}, 'Owned provider test', ${`${outsider}@provider.test`}, true)`;
    const controller = createModelConnections(database, secrets, "owned-provider-fingerprint-key");
    const input = {
      commandID: uid(),
      connectionID,
      version: 0,
      provider: "anthropic" as const,
      endpoint: null,
      apiKey: "owned-secret-first",
    };
    await expect(controller.save(outsider, input)).rejects.toThrow("System Manager");
    expect(writes).toBe(0);
    const result = await controller.save(manager, input);
    expect(result).toMatchObject({
      version: 1,
      configured: true,
      pendingCommandID: null,
      provider: "anthropic",
    });
    expect(JSON.stringify(result)).not.toContain("owned-secret");
    expect((await controller.save(manager, input)).version).toBe(1);
    expect(writes).toBe(1);
    await expect(controller.save(manager, { ...input, apiKey: "changed-replay" })).rejects.toThrow(
      "changed",
    );
    await expect(controller.list(outsider)).rejects.toThrow("System Manager");
    const next = { ...input, version: 1, commandID: uid(), apiKey: "owned-secret-second" };
    const parallel = await Promise.allSettled([
      controller.save(manager, next),
      controller.save(manager, { ...next, commandID: uid() }),
    ]);
    expect(parallel.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    expect(writes).toBe(2);
    expect((await controller.resolve(connectionID, 1)).apiKey).toBe("owned-secret-first");
    expect((await controller.resolve(connectionID, 2)).apiKey).toBe("owned-secret-second");
    expect(
      (
        await createModelConnections(database, secrets, "owned-provider-fingerprint-key").get(
          connectionID,
          manager,
        )
      ).version,
    ).toBe(2);
    expect(
      JSON.stringify(
        await database.client`SELECT row_to_json(row) AS data FROM kabiro.operation row WHERE kind='models.connection_write' AND scope_type='connection' AND scope_id=${connectionID}`,
      ),
    ).not.toContain("owned-secret");
    expect(
      JSON.stringify(
        await database.client`SELECT row_to_json(row) AS data FROM kabiro.model_connection_version row WHERE connection_id=${connectionID}`,
      ),
    ).not.toContain("owned-secret");
    await expect(
      controller.save(manager, {
        ...next,
        commandID: uid(),
        version: 2,
        endpoint: "https://not-allowed.test/v1",
      }),
    ).rejects.toThrow("modelAllowedOrigins");
    expect(writes).toBe(2);
  }, "01994a7d-0000-7000-8000-000000000001");
}, 60_000);

test("restart recovers stored provider write without resubmitting or losing active credentials", async () => {
  await withModelDb(async ({ database, manager, stored }) => {
    const connectionID = uid();
    let inaccessible = false;
    const secrets: ModelSecrets = {
      configured: true,
      async read(key) {
        if (inaccessible) throw new Error("store inaccessible");
        return stored.get(key);
      },
      async create(key, value) {
        stored.set(key, value);
        inaccessible = true;
        throw new Error("lost response");
      },
    };
    const controller = createModelConnections(database, secrets, "owned-provider-key");
    const input = {
      commandID: uid(),
      connectionID,
      version: 0,
      provider: "deepseek" as const,
      endpoint: null,
      apiKey: "owned-pending-value",
    };
    await expect(controller.save(manager, input)).rejects.toThrow();
    expect(await controller.get(connectionID, manager)).toMatchObject({
      configured: false,
      pendingCommandID: input.commandID,
    });
    inaccessible = false;
    await createModelConnections(database, secrets, "owned-provider-key").recover();
    expect((await controller.get(connectionID, manager)).version).toBe(1);
    expect(stored.size).toBe(1);
    expect((await controller.resolve(connectionID, 1)).apiKey).toBe("owned-pending-value");
  }, "01994a7d-0000-7000-8000-000000000001");
}, 60_000);

test("probe recovery retains exact model attribution, settles only expired usage and never infers on replay", async () => {
  await withModelDb(async ({ database, manager, stored }) => {
    const connectionID = uid();
    let calls = 0;
    const controller = createModelConnections(
      database,
      memSecrets(stored),
      "owned-probe-recovery",
      [],
      async () => {
        calls++;
        throw new Error("Recovery and replay must not start inference");
      },
    );
    await controller.save(manager, {
      commandID: uid(),
      connectionID,
      version: 0,
      provider: "anthropic",
      endpoint: null,
      apiKey: "owned-probe-recovery-key",
    });
    const expired = uid(),
      fresh = uid(),
      withoutUsage = uid();
    for (const commandID of [expired, fresh, withoutUsage])
      await database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,state,payload,created_by,created_at)
        VALUES(${commandID},'models.role_probe','connection',${connectionID},${`models.role_probe:${commandID}`},'probing',
          ${JSON.stringify({ role: "planning", connectionID, connectionVersion: 1, modelId: `owned-${commandID}`, settingsVersion: 0, reasoningEffort: null })}::jsonb,
          ${manager},CASE WHEN ${commandID === fresh} THEN now() ELSE now()-interval '31 seconds' END)`;
    for (const commandID of [expired, fresh])
      await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at)
        SELECT ${`probe:${commandID}`},NULL,${manager},'probe','mastra','anthropic',payload->>'modelId',created_at
        FROM kabiro.operation WHERE id=${commandID} AND kind='models.role_probe'`;
    const [before] =
      await database.client`SELECT created_at FROM kabiro.usage_operation WHERE id=${`probe:${expired}`}`;
    await controller.recover();
    const [recovered] =
      await database.client`SELECT state,result FROM kabiro.operation WHERE id=${expired} AND kind='models.role_probe'`;
    expect(recovered).toMatchObject({
      state: "uncertain",
      result: { status: "unavailable", modelId: `owned-${expired}` },
    });
    const [usage] =
      await database.client`SELECT user_id,project_id,provider,model,outcome,settled_at FROM kabiro.usage_operation WHERE id=${`probe:${expired}`}`;
    expect(usage).toMatchObject({
      user_id: manager,
      project_id: null,
      provider: "anthropic",
      model: `owned-${expired}`,
      outcome: "unknown",
    });
    expect(usage?.["settled_at"]).not.toBeNull();
    const [entry] =
      await database.client`SELECT source,outcome,counters,occurred_at FROM kabiro.usage_entry WHERE operation_id=${`probe:${expired}`}`;
    expect(entry).toMatchObject({ source: "unobserved", outcome: "unknown" });
    expect(Date.parse(String(entry?.["occurred_at"]))).toBe(
      Date.parse(String(before?.["created_at"])),
    );
    expect(
      (
        await database.client`SELECT state FROM kabiro.operation WHERE id=${fresh} AND kind='models.role_probe'`
      )[0]?.["state"],
    ).toBe("probing");
    expect(
      (
        await database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`probe:${fresh}`}`
      )[0]?.["settled_at"],
    ).toBeNull();
    expect(
      (
        await controller.selectRole(
          manager,
          {
            commandID: expired,
            connectionID,
            version: 1,
            settingsVersion: 0,
            role: "planning",
            modelId: `owned-${expired}`,
            confirmInference: true,
          },
          new AbortController().signal,
        )
      ).status,
    ).toBe("unavailable");
    await controller.get(connectionID, manager);
    await controller.list(manager);
    await controller.roles(manager);
    await controller.recover();
    expect(calls).toBe(0);
    expect(
      await database.client`SELECT event_id FROM kabiro.usage_entry WHERE operation_id=${`probe:${expired}`}`,
    ).toHaveLength(1);
  });
}, 15_000);

test("Coding model and reasoning adopt atomically after the exact probe and fence changed replays", async () => {
  await withModelDb(async ({ database, manager, stored }) => {
    const observed: unknown[] = [];
    let status: ModelProbeResult["status"] = "ready";
    const controller = createModelConnections(
      database,
      memSecrets(stored),
      "owned-atomic-reasoning",
      [],
      async ({ modelId, reasoningEffort }) => {
        observed.push({ modelId, reasoningEffort });
        return {
          status,
          modelId,
          toolCall: status === "ready",
          structuredOutput: false,
          limits: emptyLimits,
        };
      },
    );
    const select = (input: Parameters<typeof controller.selectRole>[1]) =>
      controller.selectRole(manager, input, new AbortController().signal);
    const connection = await controller.save(manager, {
      commandID: uid(),
      connectionID: uid(),
      version: 0,
      provider: "openai",
      endpoint: null,
      apiKey: "owned-not-a-real-key",
    });
    const input = {
      commandID: uid(),
      connectionID: connection.connectionID,
      version: 1,
      settingsVersion: 0,
      role: "build" as const,
      modelId: "owned-sol",
      reasoningEffort: "high" as const,
      confirmInference: true as const,
    };
    expect((await select(input)).status).toBe("ready");
    expect(observed).toEqual([{ modelId: "owned-sol", reasoningEffort: "high" }]);
    const settings = createModelSettingsController(database);
    const adopted = await settings.get();
    expect(adopted.buildModelId).toBe("owned-sol");
    expect(adopted.rules.build.reasoningEffort).toBe("high");
    expect((await select(input)).status).toBe("ready");
    await expect(select({ ...input, reasoningEffort: "max" })).rejects.toThrow("changed");
    expect(observed).toHaveLength(1);
    status = "unsupported";
    await select({
      ...input,
      commandID: uid(),
      settingsVersion: adopted.version,
      modelId: "unsupported-model",
      reasoningEffort: "max",
    });
    expect(await settings.get()).toEqual(adopted);
    const permitted = await settings.set(
      {
        version: adopted.version,
        planningModelId: adopted.planningModelId,
        buildModelId: adopted.buildModelId,
        rules: {
          ...adopted.rules,
          build: { ...adopted.rules.build, models: ["owned-sol", "gpt-4"], allowOverride: false },
        },
      },
      manager,
    );
    status = "ready";
    await select({
      ...input,
      commandID: uid(),
      settingsVersion: permitted.version,
      reasoningEffort: "max",
    });
    const changed = await settings.get();
    expect(changed.planningModelId).toBe(adopted.planningModelId);
    expect(changed.rules.build).toEqual({
      models: ["owned-sol", "gpt-4"],
      allowOverride: false,
      reasoningEffort: "max",
    });
  });
}, 60_000);
