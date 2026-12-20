import { and, desc, eq, sql as expression, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  authUser,
  change,
  developmentWorkspace,
  project,
  runtimeAttempt,
  ticket,
} from "#db/schema";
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
  const appsFromSpec = (spec: typeof runtimeAttempt.$inferSelect.spec) => {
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
    const nonPersonal = and(
      ne(developmentWorkspace.kind, "personal"),
      eq(change.runtimeAttemptId, runtimeAttempt.id),
      isNull(ticket.trashedAt),
    );
    const [[staging], attempts] = await Promise.all([
      db
        .select({
          repositoryURL: project.repositoryUrl,
          defaultBranch: project.defaultBranch,
          revision: runtimeAttempt.revision,
          attemptID: runtimeAttempt.id,
          state: runtimeAttempt.state,
          spec: runtimeAttempt.spec,
        })
        .from(project)
        .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, project.stagingAttemptId))
        .where(
          and(
            eq(project.id, projectID),
            or(
              isNotNull(project.stagingAttemptId),
              expression<boolean>`${project.setupReadiness}->'configuration'->>'state' = 'ready'`,
            ),
          ),
        ),
      db
        .select({
          id: runtimeAttempt.id,
          owner: authUser.name,
          title: ticket.title,
          apps: runtimeAttempt.declaredApps,
          state: runtimeAttempt.state,
          revision: runtimeAttempt.revision,
          spec: runtimeAttempt.spec,
          repositoryURL: project.repositoryUrl,
        })
        .from(runtimeAttempt)
        .innerJoin(project, eq(project.id, runtimeAttempt.projectId))
        .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
        .leftJoin(authUser, eq(authUser.id, developmentWorkspace.ownerUserId))
        .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
        .leftJoin(ticket, eq(ticket.id, change.ticketId))
        .where(
          and(
            eq(runtimeAttempt.projectId, projectID),
            inArray(runtimeAttempt.state, ["starting", "ready", "paused"]),
            canDevelop
              ? or(
                  and(
                    eq(developmentWorkspace.kind, "personal"),
                    eq(developmentWorkspace.ownerUserId, userID),
                  ),
                  nonPersonal,
                )
              : nonPersonal,
          ),
        )
        .orderBy(desc(runtimeAttempt.createdAt))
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
