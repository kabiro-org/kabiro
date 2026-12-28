import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project, workspace } from "#db/schema";
import type { SetupInspectionView, SetupTask, SetupTaskView } from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import { type createForgejoClient, VERIFICATION_WORKFLOW_PATH } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createEnvironmentController } from "../../coding/environments/controller";
import { CommandError } from "../../shared/command-error";
import { projectAuthorityIn } from "../access/authority";
import { logFailure, reportFailure } from "../server/failure-log";
import {
  requiredConfiguration,
  validateAdoptionFiles,
  validateRepositoryActorTemplate,
} from "./configuration";

const TASK_ORDER: readonly SetupTask[] = [
  "configuration",
  "protection",
  "hook",
  "development-secrets",
  "preview-secrets",
  "wiki",
  "main-preview",
];
const READY_COL = {
  protection: "protectionReady",
  "development-secrets": "devSecretsReady",
  "preview-secrets": "previewSecretsReady",
} as const;

const asyncTaskView = (
  task: SetupTask,
  id: string | null,
  rawState: string | null,
  readyVal: string,
  failedVals: readonly string[],
  failMsg: string,
): SetupTaskView => {
  if (!id || !rawState) return { task, state: "pending", operationID: null, failure: null };
  const state =
    rawState === readyVal ? "ready" : failedVals.includes(rawState) ? "failed" : "running";
  return { task, state, operationID: id, failure: state === "failed" ? failMsg : null };
};

export function createSetupReadiness(input: {
  database: ReturnType<typeof createDatabase>;
  environments: ReturnType<typeof createEnvironmentController>;
  signingKey: string;
  forge: ReturnType<typeof createForgejoClient>;
  forgeURL: string;
  forgePublicURL?: string;
  forgeOwner: string;
  resolveForgeSource: (
    value: string,
    apiURL: string,
    allowedOwner: string,
    publicURL?: string,
  ) => ForgeRepository;
  ensureHook(projectID: string): Promise<void>;
  generateWiki(projectID: string, userID: string, automatic: boolean): Promise<unknown>;
  ensurePreview(projectID: string, userID: string): Promise<unknown>;
}) {
  const { db } = input.database;

  const loadRow = async (projectID: string) =>
    (
      await db
        .select({
          slug: project.slug,
          url: project.repositoryUrl,
          configuration: project.actorTemplatePath,
          branch: project.defaultBranch,
          kind: project.repositoryKind,
          configurationReady: project.configurationReady,
          protectionReady: project.protectionReady,
          devSecretsReady: project.devSecretsReady,
          previewSecretsReady: project.previewSecretsReady,
          wikiHookState: project.wikiHookState,
          wikiGenerationId: project.wikiGenerationId,
          wikiGenerationState: project.wikiGenerationState,
          stagingWorkspaceId: project.stagingWorkspaceId,
          previewState: workspace.state,
          inspectionCommitSha: project.inspectionCommitSha,
          inspectionState: project.inspectionState,
          inspectionFailure: project.inspectionFailure,
        })
        .from(project)
        .leftJoin(workspace, eq(workspace.id, project.stagingWorkspaceId))
        .where(eq(project.id, projectID))
        .limit(1)
    )[0];

  type Row = NonNullable<Awaited<ReturnType<typeof loadRow>>>;

  function observeTask(task: SetupTask, r: Row): SetupTaskView {
    if (task === "wiki")
      return asyncTaskView(
        task,
        r.wikiGenerationId,
        r.wikiGenerationState,
        "succeeded",
        ["failed"],
        "Wiki generation needs retry.",
      );
    if (task === "main-preview")
      return asyncTaskView(
        task,
        r.stagingWorkspaceId,
        r.previewState,
        "ready",
        ["failed", "stopped"],
        "Main-Preview startup needs retry.",
      );
    if (task === "hook") {
      const state = r.wikiHookState ?? "pending";
      return {
        task,
        state,
        operationID: null,
        failure: state === "failed" ? "Repository hook needs retry." : null,
      };
    }
    const ready =
      task === "configuration"
        ? Boolean(r.configurationReady)
        : r[READY_COL[task as keyof typeof READY_COL]];
    return { task, state: ready ? "ready" : "pending", operationID: null, failure: null };
  }

  async function status(projectID: string, userID: string): Promise<SetupTaskView[]> {
    await projectAuthorityIn(db, userID, projectID);
    const row = await loadRow(projectID);
    return !row || row.configurationReady === null
      ? []
      : TASK_ORDER.map((t) => observeTask(t, row));
  }

  async function runStep(
    projectID: string,
    userID: string,
    name: SetupTask,
    currentState: SetupTaskView["state"],
    work: () => Promise<unknown>,
  ) {
    if (currentState !== "pending") return currentState === "ready";
    try {
      await work();
      if (name in READY_COL)
        await db
          .update(project)
          .set({ [READY_COL[name as keyof typeof READY_COL]]: true })
          .where(eq(project.id, projectID));
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
      return true;
    } catch (cause) {
      logFailure("Project readiness step failed", cause, {
        projectId: projectID,
        userId: userID,
        component: "setup.readiness",
        task: name,
      });
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
      return false;
    }
  }

  async function provisionEnv(
    projectID: string,
    userID: string,
    environment: "development" | "main-preview",
    starter: boolean,
    validateTemplate: () => Promise<void>,
  ) {
    if (!starter) {
      await validateTemplate();
      await input.environments.get(projectID, userID, environment);
      return;
    }
    if ((await input.environments.get(projectID, userID, environment)).version > 0) return;
    const seed = crypto.randomUUID();
    const derive = (f: string) =>
      createHmac("sha256", input.signingKey)
        .update(`starter:${projectID}:${environment}:${seed}:${f}`)
        .digest("hex");
    const pw = derive("postgres");
    await input.environments.save(projectID, userID, environment, {
      version: 0,
      variables: (
        [
          ["POSTGRES_PASSWORD", pw],
          ["DATABASE_URL", `postgresql://app:${pw}@127.0.0.1:5432/app`],
          ["BETTER_AUTH_SECRET", derive("auth")],
        ] as const
      ).map(([name, value]) => ({ name, value, runtime: true, verification: true })),
    });
  }

  async function ensureProjectReady(
    projectID: string,
    userID: string,
    starter: boolean,
    retryTask?: SetupTask,
  ): Promise<void> {
    await projectAuthorityIn(db, userID, projectID, true);
    const before = await loadRow(projectID);
    if (!before) return;
    if (before.configurationReady === null || (starter && !before.configurationReady)) {
      await db
        .update(project)
        .set({ configurationReady: starter })
        .where(eq(project.id, projectID));
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    }
    const row = (await loadRow(projectID)) ?? before;
    const stateOf = (t: SetupTask) => (retryTask === t ? "pending" : observeTask(t, row).state);
    const repo = { owner: input.forgeOwner, name: row.slug };
    let tplCheck: Promise<void> | undefined;
    const validateTemplate = () =>
      (tplCheck ??= input.forge
        .getDefaultBranch(repo)
        .then((head) =>
          validateRepositoryActorTemplate(row.configuration, (path) =>
            input.forge.getFile(repo, path, head.headSha),
          ),
        ));

    const tasks: Promise<unknown>[] = [
      runStep(projectID, userID, "hook", stateOf("hook"), async () => {
        await input.ensureHook(projectID);
        if ((await loadRow(projectID))?.wikiHookState !== "ready")
          throw new Error("Repository hook needs retry");
      }),
      runStep(projectID, userID, "wiki", stateOf("wiki"), async () => {
        if (!(await input.generateWiki(projectID, userID, retryTask !== "wiki")))
          throw new Error("Wiki generation was not admitted");
      }),
    ];
    if (starter || row.configurationReady === true) {
      tasks.push(
        runStep(projectID, userID, "protection", stateOf("protection"), () =>
          input.forge.protectBranch({
            repository: repo,
            branch: row.branch,
            protectedFiles: VERIFICATION_WORKFLOW_PATH,
          }),
        ),
        runStep(projectID, userID, "development-secrets", stateOf("development-secrets"), () =>
          provisionEnv(projectID, userID, "development", starter, validateTemplate),
        ),
        runStep(projectID, userID, "preview-secrets", stateOf("preview-secrets"), () =>
          provisionEnv(projectID, userID, "main-preview", starter, validateTemplate),
        ).then(async (ok) => {
          if (ok || row.previewSecretsReady)
            await runStep(projectID, userID, "main-preview", stateOf("main-preview"), () =>
              input.ensurePreview(projectID, userID),
            );
        }),
      );
    }
    const rejected = (await Promise.allSettled(tasks)).find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (rejected) throw rejected.reason;
  }

  async function inspect(projectID: string, userID: string): Promise<SetupInspectionView> {
    await projectAuthorityIn(db, userID, projectID, true);
    const row = await loadRow(projectID);
    if (!row) throw new CommandError("not-found", "Project not found");
    const repository = input.resolveForgeSource(
      row.url,
      input.forgeURL,
      input.forgeOwner,
      input.forgePublicURL,
    );
    const branch = await input.forge.getBranch(repository, row.branch);
    if (!branch) throw new CommandError("conflict", "Project default branch is not available");

    const paths = new Set(
      (await input.forge.listFiles(repository, branch.headSha)).map((f) => f.path),
    );
    const missing = requiredConfiguration.filter((p) => !paths.has(p));
    let failure: string | null = null;
    if (missing.length > 0) {
      failure = `Missing required configuration files: ${missing.join(", ")}. Open Kabiro's Orchestrator to author them.`;
    } else {
      const checked = validateAdoptionFiles(
        await Promise.all(
          requiredConfiguration.map(async (path) => ({
            path,
            content: await input.forge.getFile(repository, path, branch.headSha),
          })),
        ),
      );
      if (!checked.valid)
        failure = `Invalid project configuration (${checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}). Open Kabiro's Orchestrator to update them.`;
    }
    const state = failure ? "failed" : "complete";
    await db
      .update(project)
      .set({
        inspectionCommitSha: branch.headSha,
        inspectionState: state,
        inspectionFailure: failure,
        ...(!failure ? { configurationReady: true } : {}),
      })
      .where(eq(project.id, projectID));
    await notifyInvalidation(db, [
      { projectId: projectID, scope: "lifecycle" },
      ...(!failure ? [{ projectId: projectID, scope: "system" as const }] : []),
    ]);
    if (!failure) await ensureProjectReady(projectID, userID, false);
    return { id: projectID, projectID, sourceCommit: branch.headSha, state, failure };
  }

  return {
    status,
    ensureProjectReady,
    async retryTask(userID: string, projectID: string, task: SetupTask) {
      await projectAuthorityIn(db, userID, projectID);
      await ensureProjectReady(
        projectID,
        userID,
        (await loadRow(projectID))?.kind === "starter",
        task,
      );
      return status(projectID, userID);
    },
    inspection: {
      start: inspect,
      async view(projectID: string, userID: string): Promise<SetupInspectionView | null> {
        await projectAuthorityIn(db, userID, projectID);
        const row = await loadRow(projectID);
        return row?.inspectionState
          ? {
              id: projectID,
              projectID,
              sourceCommit: row.inspectionCommitSha ?? "",
              state: row.inspectionState,
              failure: row.inspectionFailure ?? null,
            }
          : null;
      },
    },
    async onCreated(projectID: string, userID: string) {
      const kind = (await loadRow(projectID))?.kind;
      void ensureProjectReady(projectID, userID, kind === "starter").catch(
        reportFailure("Project preparation needs attention"),
      );
      if (kind === "import")
        void inspect(projectID, userID).catch(
          reportFailure("Project configuration inspection needs attention"),
        );
    },
    async listRepoPaths(uid: string, projectID: string): Promise<string[]> {
      await projectAuthorityIn(db, uid, projectID);
      const url = (await loadRow(projectID))?.url;
      const repository = url ? forgeRepositoryFromURL(url) : null;
      if (!repository) return [];
      const branch = await input.forge.getDefaultBranch(repository);
      return (await input.forge.listFiles(repository, branch.headSha)).map((e) => e.path);
    },
  };
}
