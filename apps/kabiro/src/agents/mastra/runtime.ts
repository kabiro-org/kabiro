import { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import { InMemoryServerCache } from "@mastra/core/cache";
import { noopLogger } from "@mastra/core/logger";
import type { AnyWorkflow } from "@mastra/core/workflows";

type MastraScorersInput = NonNullable<
  NonNullable<ConstructorParameters<typeof Mastra>[0]>["scorers"]
>;

export type KabiroMastraRuntime = ReturnType<typeof createMastraRuntime>;

/**
 * Process-scoped Kabiro adapter over Mastra's in-memory runtime infrastructure.
 */
export function createMastraRuntime() {
  const cache = new InMemoryServerCache();

  function createHost<
    TAgents extends Record<string, Agent> = Record<string, Agent>,
    TWorkflows extends Record<string, AnyWorkflow> = Record<string, AnyWorkflow>,
    TScorers extends MastraScorersInput = MastraScorersInput,
  >(config: { agents?: TAgents; workflows?: TWorkflows; scorers?: TScorers }) {
    return new Mastra({
      ...(config.agents ? { agents: config.agents } : {}),
      ...(config.workflows ? { workflows: config.workflows } : {}),
      ...(config.scorers ? { scorers: config.scorers } : {}),
      cache,
      logger: noopLogger,
    });
  }

  async function shutdown() {
    await cache.clear().catch(() => {});
  }

  return {
    cache,
    createHost,
    shutdown,
  };
}

let sharedRuntime: KabiroMastraRuntime | undefined;

export function getKabiroMastraRuntime(): KabiroMastraRuntime {
  sharedRuntime ??= createMastraRuntime();
  return sharedRuntime;
}

export async function shutdownMastraRuntime() {
  const current = sharedRuntime;
  sharedRuntime = undefined;
  await current?.shutdown();
}
