import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { authUser, project, ticket, workspace } from "#db/schema";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  observeWorkspaceComputes,
  type RequestActorLister,
  WORKSPACE_SUMMARY_COLUMNS,
} from "./actor-lifecycle";
import { declaredAppName, parseSpecSystemContract } from "./substrate-template";

export type PreviewProcess = { state: string; exitCode?: number };
type PreviewForge = Pick<
  ReturnType<typeof createForgejoClient>,
  "getFile" | "getDefaultBranch" | "getBranch"
>;

const appsFromContract = (c: SystemContract) =>
  !c.apps.length || !c.primaryApp
    ? []
    : c.apps.map((app) => ({
        channel: declaredAppName(app.id, c.primaryApp),
        label: app.label,
        port: app.port,
      }));

export function createProjectAppPreviews(
  database: ReturnType<typeof createDatabase>,
  forge: PreviewForge,
  processes: (workspaceID: string, channel: string) => PreviewProcess | undefined = () => undefined,
  adHocPorts: (workspaceID: string) => readonly number[] = () => [],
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
  const contractAppsCache = new Map<string, Promise<ReturnType<typeof appsFromContract>>>();
  const appsFromContractJson = (raw: Record<string, unknown> | null | undefined) => {
    const parsed = parseSpecSystemContract(raw);
    return parsed ? appsFromContract(parsed) : undefined;
  };
  const contractApps = (url: string, rev: string) => {
    const key = `${url}@${rev}`;
    const hit = contractAppsCache.get(key);
    if (hit) return hit;
    const p = forge
      .getFile(repositoryFor(url), ".kabiro/system.json", rev)
      .then((raw) => appsFromContract(parseSystemContract(raw)))
      .catch((err) => {
        if (contractAppsCache.get(key) === p) contractAppsCache.delete(key);
        throw err;
      });
    if (contractAppsCache.size >= 64) {
      const oldest = contractAppsCache.keys().next().value;
      if (oldest !== undefined) contractAppsCache.delete(oldest);
    }
    contractAppsCache.set(key, p);
    return p;
  };

  return async (
    projectID: string,
    userID: string,
    actorControl?: RequestActorLister,
    options?: { trustedProjectAccess?: boolean; canDevelop?: boolean },
  ) => {
    // Project access alone is not Developer authority. Only reuse the role when supplied.
    const canDevelop =
      options?.trustedProjectAccess && options.canDevelop !== undefined
        ? options.canDevelop
        : (await projectAccessIn(database.db, userID, projectID)).develop;
    const db = database.db;
    const ticketPreview = and(eq(workspace.kind, "ticket"), isNull(ticket.trashedAt));
    const [[staging], workspaces] = await Promise.all([
      db
        .select({
          repositoryURL: project.repositoryUrl,
          defaultBranch: project.defaultBranch,
          workspaceID: workspace.id,
          actor: WORKSPACE_SUMMARY_COLUMNS,
          systemContract: sql<Record<string, unknown> | null>`${workspace.spec}->'systemContract'`,
        })
        .from(project)
        .leftJoin(workspace, eq(workspace.id, project.stagingWorkspaceId))
        .where(eq(project.id, projectID)),
      db
        .select({
          ...WORKSPACE_SUMMARY_COLUMNS,
          owner: authUser.name,
          title: ticket.title,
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
    const compute = await observeWorkspaceComputes(
      [...workspaces, ...(staging?.actor ? [staging.actor] : [])],
      actorControl,
    );

    const stagingRead = staging
      ? (async () => {
          const fromSpec = appsFromContractJson(staging.systemContract);
          if (fromSpec) return fromSpec;
          let rev = staging.actor?.revision;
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

    const development = workspaces.flatMap((ws) => {
      const status = compute.get(ws.id);
      const declared = appsFromContractJson(ws.systemContract) ?? [];
      const discovered = adHocPorts(ws.id)
        .filter((port) => !declared.some((app) => app.port === port))
        .map((port) => ({ channel: `app-port-${port}`, label: `Port ${port}`, port }));
      return [...declared, ...discovered].map(({ channel, label, port }) => {
        const adHoc = discovered.some((app) => app.channel === channel);
        const proc = processes(ws.id, channel);
        return {
          attemptID: ws.id,
          projectID,
          channel,
          label: `${label} · ${ws.title ?? ws.owner ?? "Development"}`,
          state: status?.state ?? (adHoc ? "ready" : "unknown"),
          port,
          ...(adHoc ? { process: { state: "running" } } : proc ? { process: proc } : {}),
        };
      });
    });
    if (!staging || !stagingRead) return development;
    const status = staging.workspaceID ? compute.get(staging.workspaceID) : null;
    const usable = Boolean(staging.workspaceID);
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
          state: status?.state ?? "not-started",
          port,
          ...(proc ? { process: proc } : {}),
        };
      }),
      ...development,
    ];
  };
}
