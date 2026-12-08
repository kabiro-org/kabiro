import { z } from "zod";
import type { ForgeRepository } from "./contracts";
import {
  collectPages,
  ForgeAmbiguousWriteError,
  type ForgeTransport,
  isAmbiguousError,
  posInt,
  repositoryPath,
} from "./forge-http";

const hookResponse = z.looseObject({
  id: posInt,
  active: z.boolean(),
  events: z.array(z.string()),
  config: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  branch_filter: z.string().optional(),
});

export type RepositoryPushHook = {
  id: number;
  active: boolean;
  events: string[];
  targetURL: string;
  branchFilter: string;
};

const pushHookConfig = (
  targetURL: string,
  secret: string,
  branch: string,
  events: string[] = ["push"],
) => ({
  active: true,
  events,
  branch_filter: branch,
  config: { url: targetURL, content_type: "json", secret },
});

export function createForgeHooks(transport: ForgeTransport) {
  return {
    listPushHooks: (repository: ForgeRepository): Promise<RepositoryPushHook[]> =>
      collectPages({
        maxPages: 20,
        overflowMessage: "Repository hook inventory exceeds the supported limit",
        async fetchPage(page) {
          const values = await transport.parse(
            `${repositoryPath(repository)}/hooks?limit=50&page=${page}`,
            z.array(hookResponse),
          );
          return values.map((v) => ({
            id: v.id,
            active: v.active,
            events: v.events,
            targetURL: v.config?.["url"] ?? v.url ?? "",
            branchFilter: v.branch_filter ?? "",
          }));
        },
      }),
    async createPushHook(
      repository: ForgeRepository,
      targetURL: string,
      secret: string,
      branch: string,
      events: string[] = ["push"],
    ) {
      try {
        return (
          await transport.parseBody(
            `${repositoryPath(repository)}/hooks`,
            "POST",
            { type: "forgejo", ...pushHookConfig(targetURL, secret, branch, events) },
            hookResponse,
          )
        ).id;
      } catch (cause) {
        if (isAmbiguousError(cause))
          throw new ForgeAmbiguousWriteError("Push hook create outcome is unknown");
        throw cause;
      }
    },
    async configurePushHook(
      repository: ForgeRepository,
      id: number,
      targetURL: string,
      secret: string,
      branch: string,
      events: string[] = ["push"],
    ) {
      return (
        await transport.parseBody(
          `${repositoryPath(repository)}/hooks/${id}`,
          "PATCH",
          pushHookConfig(targetURL, secret, branch, events),
          hookResponse,
        )
      ).id;
    },
  };
}
