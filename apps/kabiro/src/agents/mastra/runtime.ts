import { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import { InMemoryServerCache } from "@mastra/core/cache";
import { CachingPubSub, EventEmitterPubSub } from "@mastra/core/events";
import { noopLogger } from "@mastra/core/logger";
import type { MastraCompositeStore } from "@mastra/core/storage";
import type { AnyWorkflow } from "@mastra/core/workflows";
import type { PostgresStore } from "@mastra/pg";
import { registerMastraRuntimeLifecycle } from "./lifecycle";
import { createMastraPostgresStore, MASTRA_PG_SCHEMA } from "./storage";

type MastraScorersInput = NonNullable<
  NonNullable<ConstructorParameters<typeof Mastra>[0]>["scorers"]
>;

export interface MastraRuntimeOptions {
  /**
   * PostgreSQL connection string for durable Mastra state (`schema: "mastra"`).
   * Omit to use `process.env.DATABASE_URL`; pass `null` to disable DB storage.
   */
  connectionString?: string | null;
  schemaName?: string;
  cleanupTimeoutMs?: number;
  maxConnections?: number;
}

export type KabiroMastraRuntime = ReturnType<typeof createMastraRuntime>;

/**
 * Process-scoped Kabiro adapter over Mastra's shared infrastructure:
 * one CachingPubSub + InMemoryServerCache for resumable streams, and one
 * lazy-initialized PostgresStore in the isolated `mastra` schema.
 */
export function createMastraRuntime(options: MastraRuntimeOptions = {}) {
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 30_000;
  const cache = new InMemoryServerCache();
  const pubsub = new CachingPubSub(new EventEmitterPubSub(), cache);
  const durableStream = { pubsub, cache, cleanupTimeoutMs } as const;
  let storagePromise: Promise<PostgresStore | undefined> | undefined;
  let closed = false;

  async function getStorage(): Promise<PostgresStore | undefined> {
    if (closed) return undefined;
    const connectionString =
      options.connectionString === undefined
        ? process.env["DATABASE_URL"]?.trim() || undefined
        : (options.connectionString ?? undefined);
    if (!connectionString) return undefined;
    storagePromise ??= createMastraPostgresStore({
      connectionString,
      schemaName: options.schemaName ?? MASTRA_PG_SCHEMA,
      ...(options.maxConnections ? { max: options.maxConnections } : {}),
    }).catch((cause) => {
      storagePromise = undefined;
      throw cause;
    });
    return storagePromise;
  }

  function createHost<
    TAgents extends Record<string, Agent> = Record<string, Agent>,
    TWorkflows extends Record<string, AnyWorkflow> = Record<string, AnyWorkflow>,
    TScorers extends MastraScorersInput = MastraScorersInput,
  >(config: {
    agents?: TAgents;
    workflows?: TWorkflows;
    scorers?: TScorers;
    storage?: MastraCompositeStore;
  }) {
    return new Mastra({
      ...(config.agents ? { agents: config.agents } : {}),
      ...(config.workflows ? { workflows: config.workflows } : {}),
      ...(config.scorers ? { scorers: config.scorers } : {}),
      ...(config.storage ? { storage: config.storage } : {}),
      pubsub,
      cache,
      logger: noopLogger,
    });
  }

  async function prune(signal?: AbortSignal) {
    if (closed || !storagePromise) return [];
    const store = await storagePromise.catch(() => undefined);
    if (!store) return [];
    return store.prune({ maxBatches: 10, ...(signal ? { signal } : {}) });
  }

  async function shutdown() {
    closed = true;
    const pendingStorage = storagePromise;
    storagePromise = undefined;
    if (pendingStorage) {
      const store = await pendingStorage.catch(() => undefined);
      await store?.close().catch(() => {});
    }
    await cache.clear().catch(() => {});
  }

  return {
    pubsub,
    cache,
    durableStream,
    getStorage,
    createHost,
    prune,
    shutdown,
  };
}

let sharedRuntime: KabiroMastraRuntime | undefined;

export function getKabiroMastraRuntime(): KabiroMastraRuntime {
  if (!sharedRuntime) {
    const runtime = createMastraRuntime();
    sharedRuntime = runtime;
    registerMastraRuntimeLifecycle({
      shutdown: async () => {
        if (sharedRuntime === runtime) sharedRuntime = undefined;
        await runtime.shutdown();
      },
      prune: async () => {
        await runtime.prune();
      },
    });
  }
  return sharedRuntime;
}
