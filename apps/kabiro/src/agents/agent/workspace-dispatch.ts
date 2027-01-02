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
  hub: Pick<RuntimeHub, "request" | "parentOperation"> &
    Partial<Pick<RuntimeHub, "onConnectivityChange">>,
  sessions: ReturnType<typeof createOpenCodeSessions>,
) {
  const installedSkills = new Map<string, string>();
  const workspaceEpoch = new Map<string, number>();
  const actorState = new Map<
    string,
    {
      workspaceID: string;
      location: { directory: string };
      readyModels: Set<string>;
      subagentModelID?: string | undefined;
      mcpDigest?: string | undefined;
    }
  >();
  hub.onConnectivityChange?.((workspaceID, ev) => {
    if (ev !== "disconnected") return;
    workspaceEpoch.set(workspaceID, (workspaceEpoch.get(workspaceID) ?? 0) + 1);
    for (const [uid, state] of actorState) {
      if (state.workspaceID === workspaceID) actorState.delete(uid);
    }
  });
  const configuration = createKeyedQueue();
  const mcp = createMCPController(database);
  const reconcileSubagentModel = async (
    client: ReturnType<typeof createAttemptOpenCodeClient>,
    workspaceID: string,
    subagentModelID: string | undefined,
    liveActor:
      | {
          subagentModelID?: string | undefined;
        }
      | undefined,
    epochCurrent: () => boolean,
    beforePrompt: (() => Promise<unknown>) | undefined,
    signal: AbortSignal,
  ) => {
    if (!subagentModelID || (liveActor && liveActor.subagentModelID === subagentModelID)) return;
    await configuration.run(workspaceID, async () => {
      await beforePrompt?.();
      const updated = await client.experimental.config
        .update(
          {
            agents: Object.fromEntries(
              ["explore", "general"].map((name) => [name, { model: `kabiro/${subagentModelID}` }]),
            ),
          },
          { signal },
        )
        .then(
          () => true,
          (cause) => {
            reportFailure("Workspace subagent configuration unavailable")(cause);
            return false;
          },
        );
      if (updated && liveActor && epochCurrent()) liveActor.subagentModelID = subagentModelID;
    });
  };

  const reconcileMCPServers = async (
    client: ReturnType<typeof createAttemptOpenCodeClient>,
    workspaceID: string,
    servers: ReadonlyArray<{ server: string; url: string }>,
    bearer: string,
    liveActor: { mcpDigest?: string | undefined } | undefined,
    epochCurrent: () => boolean,
    signal: AbortSignal,
  ) => {
    const mcpDigest = JSON.stringify(servers);
    if (liveActor && liveActor.mcpDigest === mcpDigest) return;
    try {
      const enabled = new Set(servers.map((s) => s.server));
      const current = await client.mcp.list(undefined, { signal }).catch((cause) => {
        reportFailure("Workspace MCP list unavailable", { workspaceId: workspaceID })(cause);
        return null;
      });
      let allOk = current !== null;
      await runBounded(
        (current?.data ?? []).filter(
          (s) => (s.name === "kabiro" || s.name.startsWith("mcp_")) && !enabled.has(s.name),
        ),
        MCP_LIMITS.concurrency,
        async (server) => {
          try {
            await client.mcp.disconnect({ server: server.name }, { signal });
          } catch (cause) {
            allOk = false;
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
          allOk = false;
          reportFailure("Workspace MCP connection unavailable", {
            workspaceId: workspaceID,
            server,
          })(new Error("MCP server could not connect"));
        }
      });
      if (allOk && liveActor && epochCurrent()) liveActor.mcpDigest = mcpDigest;
    } catch {
      reportFailure("Workspace MCP setup unavailable", { workspaceId: workspaceID })(
        new Error("MCP configuration could not be resolved"),
      );
    }
  };

  const ensureActorModelReady = async (
    client: ReturnType<typeof createAttemptOpenCodeClient>,
    workspaceID: string,
    workspaceActorUID: string | null,
    modelID: string,
    epochCurrent: () => boolean,
    signal: AbortSignal,
    authorized: () => boolean,
  ) => {
    const cachedActor = workspaceActorUID ? actorState.get(workspaceActorUID) : undefined;
    if (cachedActor?.readyModels.has(modelID)) return { location: cachedActor.location };
    const ws = await awaitOpenCodeModel(client, modelID, signal, authorized);
    if (workspaceActorUID && epochCurrent()) {
      const entry = actorState.get(workspaceActorUID) ?? {
        workspaceID,
        location: ws.location,
        readyModels: new Set<string>(),
      };
      entry.workspaceID = workspaceID;
      entry.location = ws.location;
      entry.readyModels.add(modelID);
      if (actorState.size >= 256) actorState.clear();
      actorState.set(workspaceActorUID, entry);
    }
    return ws;
  };

  const syncWorkspaceSkills = async (
    workspaceID: string,
    workspaceActorUID: string | null,
    skillManifest:
      | { digest: string; files: Array<{ path: string; body: string }>; replace?: boolean }
      | undefined,
  ) => {
    if (
      !skillManifest ||
      (!skillManifest.replace && skillManifest.files.length === 0) ||
      (workspaceActorUID && installedSkills.get(workspaceActorUID) === skillManifest.digest)
    )
      return;
    await hub.parentOperation(workspaceID, {
      operationId: `${workspaceID}-skills-${skillManifest.digest}`,
      action: "skills-install",
      data: JSON.stringify(skillManifest),
    });
    if (!workspaceActorUID) return;
    if (installedSkills.size >= 256) installedSkills.clear();
    installedSkills.set(workspaceActorUID, skillManifest.digest);
  };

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
    const startEpoch = workspaceEpoch.get(workspaceID) ?? 0;
    const epochCurrent = () => (workspaceEpoch.get(workspaceID) ?? 0) === startEpoch;
    const client = createAttemptOpenCodeClient(hub, workspaceID);
    const bearer = runtimeKabiroMcpToken(kabiroSigningSecret(), workspaceID);
    const native = {
      connectorURL:
        process.env["KABIRO_ACTOR_CONNECTOR_URL"] ||
        process.env["KABIRO_BASE_URL"] ||
        "http://127.0.0.1:3000",
    };
    const [{ location }, , externalMCPs] = await Promise.all([
      ensureActorModelReady(
        client,
        workspaceID,
        workspaceActorUID,
        input.session.modelID,
        epochCurrent,
        signal,
        input.authorized,
      ),
      syncWorkspaceSkills(workspaceID, workspaceActorUID, skillManifest),
      input.isReview || input.mode === "plan" || !input.usage.userID
        ? Promise.resolve([])
        : mcp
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
            }),
    ]);
    await input.beforeEnsure?.();
    try {
      await sessions.ensure(workspaceID, { ...input.session, location, signal });
    } catch (cause) {
      if (workspaceActorUID) actorState.delete(workspaceActorUID);
      throw cause;
    }
    const liveActor =
      workspaceActorUID && epochCurrent() ? actorState.get(workspaceActorUID) : undefined;
    await reconcileSubagentModel(
      client,
      workspaceID,
      input.subagentModelID,
      liveActor,
      epochCurrent,
      input.beforePrompt,
      signal,
    );
    const servers = input.isReview
      ? []
      : [
          {
            server: "kabiro",
            url: substrateKabiroURL(`/internal/kabiro-mcp/${workspaceID}`, native),
          },
          ...externalMCPs.map((e) => ({
            server: `mcp_${e.content.key}`,
            url: substrateKabiroURL(`/internal/mcp-proxy/${workspaceID}/${e.id}`, native),
          })),
        ];
    await reconcileMCPServers(
      client,
      workspaceID,
      servers,
      bearer,
      liveActor,
      epochCurrent,
      signal,
    );
    await Promise.all([
      input.afterEnsure?.(client),
      prepareOpenCodeUsage(database, input.usage).catch(() => {}),
    ]);
    await input.beforePrompt?.();
    signal.throwIfAborted();
    try {
      await sessions.prompt(workspaceID, input.prompt, signal);
    } catch (cause) {
      if (workspaceActorUID) actorState.delete(workspaceActorUID);
      throw cause;
    }
    return client;
  };
}
