import { kabiroSigningSecret } from "#auth/signing-secret";
import type { createDatabase } from "#db/client";
import { runtimeKabiroMcpToken, substrateKabiroURL } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createMCPController, MCP_LIMITS } from "../../integrations/mcp/controller";
import { reportFailure } from "../../platform/server/failure-log";
import { prepareOpenCodeUsage } from "../../platform/usage/api";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import {
  awaitOpenCodeModel,
  createAttemptOpenCodeClient,
  type createOpenCodeSessions,
} from "./opencode-adapter";

/** One native turn boundary; callers retain admission and outcome ownership. */
export function createWorkspaceDispatch(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "request" | "parentOperation">,
  sessions: ReturnType<typeof createOpenCodeSessions>,
) {
  const installedSkills = new Map<string, string>();
  const configuration = createKeyedQueue();
  const mcp = createMCPController(database);
  return async (input: {
    workspaceID: string;
    workspaceActorUID: string | null;
    signal: AbortSignal;
    authorized: () => boolean;
    personal?: boolean;
    isReview?: boolean;
    mode?: "plan" | "build";
    subagentModelID?: string;
    session: Parameters<typeof sessions.ensure>[1];
    prompt: Parameters<typeof sessions.prompt>[1];
    skillManifest?: {
      digest: string;
      files: Array<{ path: string; body: string }>;
      replace?: boolean;
    };
    usage: Parameters<typeof prepareOpenCodeUsage>[1];
    beforeEnsure?: () => Promise<unknown>;
    afterEnsure?: (client: ReturnType<typeof createAttemptOpenCodeClient>) => Promise<unknown>;
    beforePrompt?: () => Promise<unknown>;
  }) => {
    const { workspaceID, workspaceActorUID, signal, skillManifest } = input;
    const client = createAttemptOpenCodeClient(hub, workspaceID);
    const [{ location }] = await Promise.all([
      awaitOpenCodeModel(client, input.session.modelID, signal, input.authorized),
      skillManifest &&
      (skillManifest.replace || skillManifest.files.length > 0) &&
      (!workspaceActorUID || installedSkills.get(workspaceActorUID) !== skillManifest.digest)
        ? hub
            .parentOperation(workspaceID, {
              operationId: `${workspaceID}-skills-${skillManifest.digest}`,
              action: "skills-install",
              data: JSON.stringify(skillManifest),
            })
            .then(() => {
              if (!workspaceActorUID) return;
              if (installedSkills.size >= 256) installedSkills.clear();
              installedSkills.set(workspaceActorUID, skillManifest.digest);
            })
        : Promise.resolve(),
    ]);
    await input.beforeEnsure?.();
    await sessions.ensure(workspaceID, { ...input.session, location, signal });
    await configuration.run(workspaceID, async () => {
      await input.beforePrompt?.();
      if (input.subagentModelID)
        await client.experimental.config
          .update(
            {
              agents: Object.fromEntries(
                ["explore", "general"].map((name) => [
                  name,
                  { model: `kabiro/${input.subagentModelID}` },
                ]),
              ),
            },
            { signal },
          )
          .catch(reportFailure("Workspace subagent configuration unavailable"));
    });
    await (async () => {
      const bearer = runtimeKabiroMcpToken(kabiroSigningSecret(), workspaceID);
      const native = {
        connectorURL:
          process.env["KABIRO_ACTOR_CONNECTOR_URL"] ||
          process.env["KABIRO_BASE_URL"] ||
          "http://127.0.0.1:3000",
      };
      const external =
        input.isReview || input.mode === "plan" || !input.usage.userID
          ? []
          : await mcp
              .resolveAssignment("build", database.db, {
                projectID: input.usage.projectID,
                userID: input.usage.userID,
                personal: input.personal === true,
              })
              .catch(() => {
                reportFailure("Workspace MCP assignments unavailable", {
                  workspaceId: workspaceID,
                })(new Error("Connection choices could not be resolved"));
                return [];
              });
      const servers = input.isReview
        ? []
        : [
            {
              server: "kabiro",
              url: substrateKabiroURL(`/internal/kabiro-mcp/${workspaceID}`, native),
            },
            ...external.map((e) => ({
              server: `mcp_${e.content.key}`,
              url: substrateKabiroURL(`/internal/mcp-proxy/${workspaceID}/${e.id}`, native),
            })),
          ];
      const enabled = new Set(servers.map((s) => s.server));
      const current = await client.mcp.list(undefined, { signal }).catch((cause) => {
        reportFailure("Workspace MCP list unavailable", { workspaceId: workspaceID })(cause);
        return null;
      });
      await runBounded(
        (current?.data ?? []).filter(
          (s) => (s.name === "kabiro" || s.name.startsWith("mcp_")) && !enabled.has(s.name),
        ),
        MCP_LIMITS.concurrency,
        async (server) => {
          try {
            await client.mcp.disconnect({ server: server.name }, { signal });
          } catch (cause) {
            reportFailure("Workspace MCP disconnect failed", {
              workspaceId: workspaceID,
              server: server.name,
            })(cause);
          }
        },
      );
      await runBounded(servers, MCP_LIMITS.concurrency, async ({ server, url }) => {
        try {
          await client.experimental.mcp.add(
            {
              server,
              config: {
                type: "remote",
                url,
                headers: { Authorization: `Bearer ${bearer}` },
                oauth: false,
                codemode: false,
                protocol: "legacy",
                timeout: { startup: 8000, catalog: 8000, execution: 120000 },
              },
            },
            { signal },
          );
        } catch {
          reportFailure("Workspace MCP connection unavailable", {
            workspaceId: workspaceID,
            server,
          })(new Error("MCP server could not connect"));
        }
      });
    })().catch(() =>
      reportFailure("Workspace MCP setup unavailable", { workspaceId: workspaceID })(
        new Error("MCP configuration could not be resolved"),
      ),
    );
    await Promise.all([
      input.afterEnsure?.(client),
      prepareOpenCodeUsage(database, input.usage).catch(() => {}),
    ]);
    await input.beforePrompt?.();
    signal.throwIfAborted();
    await sessions.prompt(workspaceID, input.prompt, signal);
    return client;
  };
}
