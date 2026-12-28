import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { authUser, project, ticket, workspace } from "#db/schema";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { declaredAppName, parseSpecSystemContract } from "./substrate-template";

export type PreviewProcess = { state: string; exitCode?: number };
type PreviewForge = Pick<
  ReturnType<typeof createForgejoClient>,
  "getFile" | "getDefaultBranch" | "getBranch"
>;

const appsFromContract = (c: SystemContract) =>
  c.apps.map((app) => ({
    channel: declaredAppName(app.id, c.primaryApp),
    label: app.label,
    port: app.port,
  }));

export function createProjectAppPreviews(
  database: ReturnType<typeof createDatabase>,
  forge: PreviewForge,
  channels: (workspaceID: string) => readonly string[],
  processes: (workspaceID: string, channel: string) => PreviewProcess | undefined = () => undefined,
) {
  const repositoryFor = (url: string) =>
    forgeRepositoryFromURL(
      url,
      () =>
        new CommandError(
          "forbidden",
          "Project source must belong to the configured Kabiro Forgejo.",
        ),
    );
  const contractAppsCache = new Map<string, ReturnType<typeof appsFromContract>>();
  const appsFromContractJson = (raw: Record<string, unknown> | null | undefined) => {
    const parsed = parseSpecSystemContract(raw);
    return parsed ? appsFromContract(parsed) : undefined;
  };
  const contractApps = async (url: string, rev: string) => {
    const key = `${url}@${rev}`;
    const hit = contractAppsCache.get(key);
    if (hit) return hit;
    const apps = appsFromContract(
      parseSystemContract(await forge.getFile(repositoryFor(url), ".kabiro/system.json", rev)),
    );
    if (contractAppsCache.size >= 64) contractAppsCache.clear();
    contractAppsCache.set(key, apps);
    return apps;
  };

  return async (projectID: string, userID: string) => {
    const { develop: canDevelop } = await projectAccessIn(database.db, userID, projectID);
    const db = database.db;
    const ticketPreview = and(eq(workspace.kind, "ticket"), isNull(ticket.trashedAt));
    const [[staging], workspaces] = await Promise.all([
      db
        .select({
          repositoryURL: project.repositoryUrl,
          defaultBranch: project.defaultBranch,
          revision: workspace.revision,
          workspaceID: workspace.id,
          state: workspace.state,
          systemContract: sql<Record<string, unknown> | null>`${workspace.spec}->'systemContract'`,
        })
        .from(project)
        .leftJoin(workspace, eq(workspace.id, project.stagingWorkspaceId))
        .where(eq(project.id, projectID)),
      db
        .select({
          id: workspace.id,
          owner: authUser.name,
          title: ticket.title,
          apps: workspace.declaredApps,
          state: workspace.state,
          revision: workspace.revision,
          systemContract: sql<Record<string, unknown> | null>`${workspace.spec}->'systemContract'`,
          repositoryURL: project.repositoryUrl,
        })
        .from(workspace)
        .innerJoin(project, eq(project.id, workspace.projectId))
        .leftJoin(authUser, eq(authUser.id, workspace.ownerUserId))
        .leftJoin(ticket, eq(ticket.id, workspace.ticketId))
        .where(
          and(
            eq(workspace.projectId, projectID),
            inArray(workspace.state, ["starting", "ready", "paused"]),
            canDevelop
              ? or(
                  and(eq(workspace.kind, "personal"), eq(workspace.ownerUserId, userID)),
                  ticketPreview,
                )
              : ticketPreview,
          ),
        )
        .orderBy(desc(workspace.createdAt))
        .limit(100),
    ]);

    const stagingRead = staging
      ? (async () => {
          const fromSpec = appsFromContractJson(staging.systemContract);
          if (fromSpec) return fromSpec;
          let rev = staging.revision;
          if (!rev) {
            const repo = repositoryFor(staging.repositoryURL);
            const branch =
              (await forge.getBranch(repo, staging.defaultBranch)) ??
              (await forge.getDefaultBranch(repo));
            if (!branch) throw new Error("Project Preview source branch is unavailable");
            rev = branch.headSha;
          }
          return contractApps(staging.repositoryURL, rev);
        })()
      : null;
    stagingRead?.catch(() => {});

    const nameReads = new Map<string, ReturnType<typeof contractApps>>();
    const grouped: Array<
      Array<{
        attemptID: string;
        projectID: string;
        channel: string;
        label: string;
        state: string;
        port?: number;
        process?: PreviewProcess;
      }>
    > = Array.from({ length: workspaces.length }, () => []);
    await runBounded(workspaces, 4, async (ws, index) => {
      const retained = Array.isArray(ws.apps) ? (ws.apps as string[]) : [];
      const visible = retained.length ? retained : channels(ws.id);
      if (!visible.length) return;
      let labels = appsFromContractJson(ws.systemContract);
      if (!labels) {
        const key = `${ws.repositoryURL}:${ws.revision}`;
        const names =
          nameReads.get(key) ?? contractApps(ws.repositoryURL, ws.revision).catch(() => []);
        nameReads.set(key, names);
        labels = await names;
      }
      grouped[index] = visible.map((channel) => {
        const declared = labels.find((app) => app.channel === channel);
        const proc = processes(ws.id, channel);
        return {
          attemptID: ws.id,
          projectID,
          channel,
          label: `${declared?.label ?? (channel === "app" ? "App" : channel.slice(4))} · ${ws.title ?? ws.owner ?? "Development"}`,
          state: ws.state,
          ...(declared ? { port: declared.port } : {}),
          ...(proc ? { process: proc } : {}),
        };
      });
    });
    const development = grouped.flat();
    if (!staging || !stagingRead) return development;
    const usable = ["starting", "ready", "paused"].includes(staging.state ?? "");
    const stagingApps = staging.workspaceID
      ? await stagingRead
      : await stagingRead.catch((cause) => {
          if (cause instanceof CommandError) throw cause;
          return [];
        });
    return [
      ...stagingApps.map(({ channel, label, port }) => {
        const proc =
          usable && staging.workspaceID ? processes(staging.workspaceID, channel) : undefined;
        return {
          ...(usable && staging.workspaceID ? { attemptID: staging.workspaceID } : {}),
          projectID,
          channel,
          label: `Staging · ${label}`,
          state: staging.state ?? "not-started",
          port,
          ...(proc ? { process: proc } : {}),
        };
      }),
      ...development,
    ];
  };
}
