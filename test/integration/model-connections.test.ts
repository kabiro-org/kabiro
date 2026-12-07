import { expect, test } from "bun:test";
import type { ModelProbeResult } from "#domain/conversation/model-connection";
import { createModelConnections } from "../../apps/kabiro/src/models/connections";
import { createModelSettingsController } from "../../apps/kabiro/src/models/controller";
import type { ModelSecrets, StoredModelConnection } from "../../apps/kabiro/src/models/secrets";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("role probes are admitted once, replay without inference and fence delayed settings writes", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const manager = crypto.randomUUID();
  const connectionID = crypto.randomUUID();
  const stored = new Map<string, StoredModelConnection>();
  let calls = 0;
  const slow = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const ready = (id: string): ModelProbeResult => ({
    status: "ready",
    modelId: id,
    toolCall: true,
    structuredOutput: true,
    limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
  });
  const controller = createModelConnections(
    database,
    {
      configured: true,
      read: async (key) => stored.get(key),
      create: async (key, value) => {
        stored.set(key, value);
      },
    },
    "owned-probe-key",
    [],
    async ({ modelId }) => {
      calls++;
      if (modelId === "slow-model") {
        admitted.resolve();
        await slow.promise;
      }
      return ready(modelId);
    },
  );
  try {
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Owned manager', ${`${manager}@provider.test`}, true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    await controller.save(manager, {
      commandID: crypto.randomUUID(),
      connectionID,
      version: 0,
      provider: "anthropic",
      endpoint: null,
      apiKey: "protected-test-key",
    });
    const first = {
      commandID: crypto.randomUUID(),
      settingsVersion: 0,
      connectionID,
      version: 1,
      role: "planning" as const,
      modelId: "slow-model",
      confirmInference: true as const,
    };
    const pending = controller.selectRole(manager, first, new AbortController().signal);
    await admitted.promise;
    await expect(
      controller.selectRole(manager, first, new AbortController().signal),
    ).rejects.toThrow("already admitted");
    const next = { ...first, commandID: crypto.randomUUID(), modelId: "fast-model" };
    expect((await controller.selectRole(manager, next, new AbortController().signal)).status).toBe(
      "ready",
    );
    slow.resolve();
    expect((await pending).status).toBe("superseded");
    expect((await controller.selectRole(manager, next, new AbortController().signal)).status).toBe(
      "ready",
    );
    expect((await controller.selectRole(manager, first, new AbortController().signal)).status).toBe(
      "superseded",
    );
    expect(calls).toBe(2);
    expect(await controller.roles(manager)).toContainEqual(
      expect.objectContaining({
        role: "planning",
        active: { connectionID, version: 1, modelId: "fast-model" },
      }),
    );
    const settings = await createModelSettingsController(database).get();
    expect(settings.source).toBe("administrator");
    expect(settings.version).toBe(1);
    expect(settings.planningModelId).toBe("fast-model");
    await expect(
      controller.selectRole(
        manager,
        { ...next, commandID: crypto.randomUUID() },
        new AbortController().signal,
      ),
    ).rejects.toThrow("changed");
    expect(calls).toBe(2);
    expect(
      JSON.stringify(
        await database.client`SELECT row_to_json(probe) FROM kabiro.operation probe
          WHERE kind='models.role_probe'`,
      ),
    ).not.toContain("protected-test-key");
  } finally {
    slow.resolve();
    await database.client.end({ timeout: 2 });
    await process.dispose();
  }
}, 60_000);

test("provider saves persist intent before OpenBao, recover response loss, mask reads and retain exact versions", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const manager = "01994a7d-0000-7000-8000-000000000001";
  const outsider = crypto.randomUUID();
  const connectionID = crypto.randomUUID();
  const stored = new Map<string, StoredModelConnection>();
  let writes = 0;
  let loseResponse = true;
  const secrets: ModelSecrets = {
    configured: true,
    read: async (key) => stored.get(key),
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
  try {
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Owned manager', 'manager@provider.test', true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${outsider}, 'Owned provider test', ${`${outsider}@provider.test`}, true)`;
    const controller = createModelConnections(database, secrets, "owned-provider-fingerprint-key");
    const input = {
      commandID: crypto.randomUUID(),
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
    const next = {
      ...input,
      version: 1,
      commandID: crypto.randomUUID(),
      apiKey: "owned-secret-second",
    };
    const parallel = await Promise.allSettled([
      controller.save(manager, next),
      controller.save(manager, { ...next, commandID: crypto.randomUUID() }),
    ]);
    expect(parallel.filter((value) => value.status === "fulfilled")).toHaveLength(1);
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
    const rows = await database.client`SELECT row_to_json(row) AS data FROM kabiro.operation row
        WHERE kind='models.connection_write' AND scope_type='connection' AND scope_id=${connectionID}`;
    expect(JSON.stringify(rows)).not.toContain("owned-secret");
    const versions =
      await database.client`SELECT row_to_json(row) AS data FROM kabiro.model_connection_version row WHERE connection_id=${connectionID}`;
    expect(JSON.stringify(versions)).not.toContain("owned-secret");
    await expect(
      (async () => {
        await database.client`UPDATE kabiro.model_connection_version SET endpoint='https://unsafe.test' WHERE connection_id=${connectionID}`;
      })(),
    ).rejects.toThrow("immutable");
    await expect(
      controller.save(manager, {
        ...next,
        commandID: crypto.randomUUID(),
        version: 2,
        endpoint: "https://not-allowed.test/v1",
      }),
    ).rejects.toThrow("modelAllowedOrigins");
    expect(writes).toBe(2);
  } finally {
    await database.client.end({ timeout: 2 });
    await process.dispose();
  }
}, 60_000);

test("restart recovers stored provider write without resubmitting or losing active credentials", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const manager = "01994a7d-0000-7000-8000-000000000001";
  const connectionID = crypto.randomUUID();
  const stored = new Map<string, StoredModelConnection>();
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
  try {
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Owned manager', 'manager@provider.test', true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    const controller = createModelConnections(database, secrets, "owned-provider-key");
    const input = {
      commandID: crypto.randomUUID(),
      connectionID,
      version: 0,
      provider: "deepseek" as const,
      endpoint: null,
      apiKey: "owned-pending-value",
    };
    await expect(controller.save(manager, input)).rejects.toThrow();
    const pending = await controller.get(connectionID, manager);
    expect(pending.configured).toBe(false);
    expect(pending.pendingCommandID).toBe(input.commandID);
    inaccessible = false;
    await createModelConnections(database, secrets, "owned-provider-key").recover();
    expect((await controller.get(connectionID, manager)).version).toBe(1);
    expect(stored.size).toBe(1);
    expect((await controller.resolve(connectionID, 1)).apiKey).toBe("owned-pending-value");
  } finally {
    await database.client.end();
    await process.dispose();
  }
}, 60_000);

test("probe recovery retains exact model attribution, settles only expired usage and never infers on replay", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  const manager = crypto.randomUUID();
  const connectionID = crypto.randomUUID();
  const stored = new Map<string, StoredModelConnection>();
  let calls = 0;
  const controller = createModelConnections(
    database,
    {
      configured: true,
      read: async (key) => stored.get(key),
      create: async (key, value) => {
        stored.set(key, value);
      },
    },
    "owned-probe-recovery",
    [],
    async () => {
      calls++;
      throw new Error("Recovery and replay must not start inference");
    },
  );
  try {
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${manager},'Owned recovery',${`${manager}@model.test`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    await controller.save(manager, {
      commandID: crypto.randomUUID(),
      connectionID,
      version: 0,
      provider: "anthropic",
      endpoint: null,
      apiKey: "owned-probe-recovery-key",
    });
    const expired = crypto.randomUUID();
    const fresh = crypto.randomUUID();
    const withoutUsage = crypto.randomUUID();
    for (const commandID of [expired, fresh, withoutUsage])
      await database.client`INSERT INTO kabiro.operation
        (id,kind,scope_type,scope_id,idempotency_key,state,payload,created_by,created_at)
        VALUES(${commandID},'models.role_probe','connection',${connectionID},${`models.role_probe:${commandID}`},'probing',
          ${JSON.stringify({
            role: "planning",
            connectionID,
            connectionVersion: 1,
            modelId: `owned-${commandID}`,
            settingsVersion: 0,
            reasoningEffort: null,
          })}::jsonb,${manager},
          CASE WHEN ${commandID === fresh} THEN now() ELSE now()-interval '31 seconds' END)`;
    for (const commandID of [expired, fresh])
      await database.client`INSERT INTO kabiro.usage_operation
        (id,project_id,user_id,purpose,engine,provider,model,created_at)
        SELECT ${`probe:${commandID}`},NULL,${manager},'probe','mastra','anthropic',payload->>'modelId',created_at
        FROM kabiro.operation WHERE id=${commandID} AND kind='models.role_probe'`;
    const [before] = await database.client`SELECT created_at FROM kabiro.usage_operation
      WHERE id=${`probe:${expired}`}`;
    await controller.recover();
    const [recovered] = await database.client`SELECT state,result FROM kabiro.operation
      WHERE id=${expired} AND kind='models.role_probe'`;
    expect(recovered?.["state"]).toBe("uncertain");
    expect(recovered?.["result"]).toMatchObject({
      status: "unavailable",
      modelId: `owned-${expired}`,
    });
    const [usage] =
      await database.client`SELECT user_id,project_id,provider,model,outcome,settled_at
      FROM kabiro.usage_operation WHERE id=${`probe:${expired}`}`;
    expect(usage).toMatchObject({
      user_id: manager,
      project_id: null,
      provider: "anthropic",
      model: `owned-${expired}`,
      outcome: "unknown",
    });
    expect(usage?.["settled_at"]).not.toBeNull();
    const [entry] = await database.client`SELECT source,outcome,counters,occurred_at
      FROM kabiro.usage_entry WHERE operation_id=${`probe:${expired}`}`;
    expect(entry).toMatchObject({ source: "unobserved", outcome: "unknown" });
    expect(Date.parse(String(entry?.["occurred_at"]))).toBe(
      Date.parse(String(before?.["created_at"])),
    );
    expect(
      (
        await database.client`SELECT state FROM kabiro.operation
          WHERE id=${fresh} AND kind='models.role_probe'`
      )[0]?.["state"],
    ).toBe("probing");
    expect(
      (
        await database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`probe:${fresh}`}`
      )[0]?.["settled_at"],
    ).toBeNull();
    const replay = {
      commandID: expired,
      connectionID,
      version: 1,
      settingsVersion: 0,
      role: "planning" as const,
      modelId: `owned-${expired}`,
      confirmInference: true as const,
    };
    expect(
      (await controller.selectRole(manager, replay, new AbortController().signal)).status,
    ).toBe("unavailable");
    await controller.get(connectionID, manager);
    await controller.list(manager);
    await controller.roles(manager);
    await controller.recover();
    expect(calls).toBe(0);
    expect(
      await database.client`SELECT event_id FROM kabiro.usage_entry WHERE operation_id=${`probe:${expired}`}`,
    ).toHaveLength(1);
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 15_000);

test("Coding model and reasoning adopt atomically after the exact probe and fence changed replays", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const manager = crypto.randomUUID();
  const stored = new Map<string, StoredModelConnection>();
  const observed: unknown[] = [];
  let status: ModelProbeResult["status"] = "ready";
  const controller = createModelConnections(
    database,
    {
      configured: true,
      read: async (key) => stored.get(key),
      create: async (key, value) => {
        stored.set(key, value);
      },
    },
    "owned-atomic-reasoning",
    [],
    async ({ modelId, reasoningEffort }) => {
      observed.push({ modelId, reasoningEffort });
      return {
        status,
        modelId,
        toolCall: status === "ready",
        structuredOutput: false,
        limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
      };
    },
  );
  try {
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
      VALUES (${manager},'Owned manager',${`${manager}@reasoning.test`},true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    const connection = await controller.save(manager, {
      commandID: crypto.randomUUID(),
      connectionID: crypto.randomUUID(),
      version: 0,
      provider: "openai",
      endpoint: null,
      apiKey: "owned-not-a-real-key",
    });
    const input = {
      commandID: crypto.randomUUID(),
      connectionID: connection.connectionID,
      version: 1,
      settingsVersion: 0,
      role: "build" as const,
      modelId: "owned-sol",
      reasoningEffort: "high" as const,
      confirmInference: true as const,
    };
    expect((await controller.selectRole(manager, input, new AbortController().signal)).status).toBe(
      "ready",
    );
    expect(observed).toEqual([{ modelId: "owned-sol", reasoningEffort: "high" }]);
    const settings = createModelSettingsController(database);
    const adopted = await settings.get();
    expect(adopted.buildModelId).toBe("owned-sol");
    expect(adopted.rules.build.reasoningEffort).toBe("high");
    expect((await controller.selectRole(manager, input, new AbortController().signal)).status).toBe(
      "ready",
    );
    await expect(
      controller.selectRole(
        manager,
        { ...input, reasoningEffort: "max" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("changed");
    expect(observed).toHaveLength(1);
    status = "unsupported";
    await controller.selectRole(
      manager,
      {
        ...input,
        commandID: crypto.randomUUID(),
        settingsVersion: adopted.version,
        modelId: "unsupported-model",
        reasoningEffort: "max",
      },
      new AbortController().signal,
    );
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
    await controller.selectRole(
      manager,
      {
        ...input,
        commandID: crypto.randomUUID(),
        settingsVersion: permitted.version,
        reasoningEffort: "max",
      },
      new AbortController().signal,
    );
    const changed = await settings.get();
    expect(changed.planningModelId).toBe(adopted.planningModelId);
    expect(changed.rules.build).toEqual({
      models: ["owned-sol", "gpt-4"],
      allowOverride: false,
      reasoningEffort: "max",
    });
  } finally {
    await database.client.end();
    await process.dispose();
  }
}, 60_000);
