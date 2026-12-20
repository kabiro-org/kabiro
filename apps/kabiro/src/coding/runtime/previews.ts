import { and, desc, eq, sql as expression, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { authUser, project, ticket, workspace } from "#db/schema";
import { parseSystemContract } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";

export type PreviewProcess = { state: string; exitCode?: number };
const declaredApps = z.array(z.string().regex(/^app(?:-[a-z][a-z0-9-]{0,26})?$/)).max(64);
type PreviewForge = Pick<
  ReturnType<typeof createForgejoClient>,
  "getFile" | "getDefaultBranchCached" | "getBranch"
>;

export function createProjectAppPreviews(
  database: ReturnType<typeof createDatabase>,
  forge: PreviewForge,
  channels: (attemptID: string) => readonly string[],
  processes: (attemptID: string, channel: string) => PreviewProcess | undefined = () => undefined,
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
  const appsFromContract = (c: ReturnType<typeof parseSystemContract>) =>
    c.apps.map((app) => ({
      channel: app.id === c.primaryApp ? "app" : `app-${app.id}`,
      label: app.label,
      port: app.port,
    }));
  const appsFromSpec = (spec: typeof workspace.$inferSelect.spec) => {
    const raw = spec?.systemContract;
    if (!raw || typeof raw !== "object") return undefined;
    try {
      return appsFromContract(parseSystemContract(JSON.stringify(raw)));
    } catch {
      return undefined;
    }
  };
  const contractApps = async (url: string, rev: string) =>
    appsFromContract(
      parseSystemContract(await forge.getFile(repositoryFor(url), ".kabiro/system.json", rev)),
    );

  return async (projectID: string, userID: string) => {
    const { develop: canDevelop } = await projectAccessIn(database.db, userID, projectID);
    const db = database.db;
    const ticketPreview = and(eq(workspace.kind, "ticket"), isNull(ticket.trashedAt));
    const [[staging], attempts] = await Promise.all([
      db
        .select({
          repositoryURL: project.repositoryUrl,
          defaultBranch: project.defaultBranch,
          revision: workspace.revision,
          attemptID: workspace.id,
          state: workspace.state,
          spec: workspace.spec,
        })
        .from(project)
        .leftJoin(workspace, eq(workspace.id, project.stagingWorkspaceId))
        .where(
          and(
            eq(project.id, projectID),
            or(
              isNotNull(project.stagingWorkspaceId),
              expression<boolean>`${project.setupReadiness}->'configuration'->>'state' = 'ready'`,
            ),
          ),
        ),
      db
        .select({
          id: workspace.id,
          owner: authUser.name,
          title: ticket.title,
          apps: workspace.declaredApps,
          state: workspace.state,
          revision: workspace.revision,
          spec: workspace.spec,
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
          const fromSpec = appsFromSpec(staging.spec);
          if (fromSpec) return fromSpec;
          let rev = staging.revision;
          if (!rev) {
            const repo = repositoryFor(staging.repositoryURL);
            const def = await forge.getDefaultBranchCached(repo);
            const branch =
              def.name === staging.defaultBranch
                ? def
                : await forge.getBranch(repo, staging.defaultBranch);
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
    > = Array.from({ length: attempts.length }, () => []);
    await runBounded(attempts, 4, async (attempt, index) => {
      const retained = declaredApps.parse(attempt.apps);
      const visible = retained.length ? retained : channels(attempt.id);
      if (!visible.length) return;
      const fromSpec = appsFromSpec(attempt.spec);
      let labels = fromSpec;
      if (!labels) {
        const key = `${attempt.repositoryURL}:${attempt.revision}`;
        const names =
          nameReads.get(key) ??
          contractApps(attempt.repositoryURL, attempt.revision).catch(() => []);
        nameReads.set(key, names);
        labels = await names;
      }
      grouped[index] = visible.map((channel) => {
        const declared = labels.find((app) => app.channel === channel);
        const proc = processes(attempt.id, channel);
        return {
          attemptID: attempt.id,
          projectID,
          channel,
          label: `${declared?.label ?? (channel === "app" ? "App" : channel.slice(4))} · ${attempt.title ?? attempt.owner ?? "Development"}`,
          state: attempt.state,
          ...(declared ? { port: declared.port } : {}),
          ...(proc ? { process: proc } : {}),
        };
      });
    });
    const development = grouped.flat();
    if (!staging || !stagingRead) return development;
    const usable = ["starting", "ready", "paused"].includes(staging.state ?? "");
    return [
      ...(await stagingRead).map(({ channel, label, port }) => {
        const proc =
          usable && staging.attemptID ? processes(staging.attemptID, channel) : undefined;
        return {
          ...(usable && staging.attemptID ? { attemptID: staging.attemptID } : {}),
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
