import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project, workspace } from "#db/schema";
import type { SetupTask, SetupTaskView } from "#domain/project";
import type { createEnvironmentController } from "../../coding/environments/controller";
import { plainErrorMessage } from "../../shared/command-error";
import { projectAuthorityIn } from "../access/authority";
import { logFailure } from "../server/failure-log";

type StepState = "pending" | "running" | "ready" | "failed";
type LiveStep = { state: StepState; operationId?: string | null; failure?: string | null };

const TASK_ORDER: readonly SetupTask[] = [
  "configuration",
  "protection",
  "hook",
  "development-secrets",
  "preview-secrets",
  "wiki",
  "main-preview",
];

type ProjectReadinessRow = {
  configurationReady: boolean | null;
  protectionReady: boolean;
  devSecretsReady: boolean;
  previewSecretsReady: boolean;
  wikiHookState: "ready" | "failed" | null;
  wikiGenerationId: string | null;
  wikiGenerationState: "pending" | "running" | "succeeded" | "failed" | null;
  stagingWorkspaceId: string | null;
  previewState: string | null;
};

const READY_COLUMN: Partial<Record<SetupTask, keyof ProjectReadinessRow>> = {
  protection: "protectionReady",
  "development-secrets": "devSecretsReady",
  "preview-secrets": "previewSecretsReady",
};

function observeAsyncTask(
  task: "wiki" | "main-preview",
  row: ProjectReadinessRow,
): { state: StepState; failure: string | null; operationID: string } | undefined {
  if (task === "wiki" && row.wikiGenerationId && row.wikiGenerationState) {
    const s = row.wikiGenerationState;
    const state: StepState = s === "succeeded" ? "ready" : s === "failed" ? "failed" : "running";
    return {
      state,
      failure: state === "failed" ? "Wiki generation needs retry." : null,
      operationID: row.wikiGenerationId,
    };
  }
  if (task === "main-preview" && row.stagingWorkspaceId && row.previewState) {
    const s = row.previewState;
    const state: StepState =
      s === "ready" ? "ready" : s === "failed" || s === "stopped" ? "failed" : "running";
    return {
      state,
      failure: state === "failed" ? "Main-Preview startup needs retry." : null,
      operationID: row.stagingWorkspaceId,
    };
  }
  return undefined;
}

function observeTask(
  task: SetupTask,
  row: ProjectReadinessRow,
  live: LiveStep | undefined,
): SetupTaskView {
  const mk = (
    state: StepState,
    failure: string | null = null,
    operationID: string | null = live?.operationId ?? null,
  ): SetupTaskView => ({ task, state, commandID: "", operationID, failure });

  if (task === "configuration") return mk(row.configurationReady ? "ready" : "pending");
  const flag = READY_COLUMN[task];
  if (flag && row[flag]) return mk("ready");
  if (task === "hook") {
    if (row.wikiHookState === "ready") return mk("ready");
    if (!live && row.wikiHookState === "failed")
      return mk("failed", "Repository hook needs retry.");
  }
  if (task === "wiki" || task === "main-preview") {
    const observed = observeAsyncTask(task, row);
    if (observed) return mk(observed.state, observed.failure, observed.operationID);
  }
  return mk(live?.state ?? "pending", live?.failure ?? null);
}

export function createSetupReadiness(input: {
  database: ReturnType<typeof createDatabase>;
  environments: ReturnType<typeof createEnvironmentController>;
  signingKey: string;
  protection(projectID: string): Promise<void>;
  hook(projectID: string): Promise<void>;
  wiki(projectID: string, userID: string, automatic: boolean): Promise<string>;
  preview(projectID: string, userID: string): Promise<string>;
  validateActorTemplate?(projectID: string): Promise<void>;
  requireProject?(userID: string, projectID: string, manage?: boolean): Promise<unknown>;
}) {
  const { db } = input.database;
  const liveSteps = new Map<string, Partial<Record<SetupTask, LiveStep>>>();
  const requireProject = (userID: string, projectID: string, manage = false) =>
    input.requireProject
      ? input.requireProject(userID, projectID, manage)
      : projectAuthorityIn(db, userID, projectID, manage);

  const setLive = (projectID: string, name: SetupTask, step: LiveStep | undefined) => {
    const map = liveSteps.get(projectID) ?? {};
    if (step) map[name] = step;
    else delete map[name];
    if (Object.keys(map).length) liveSteps.set(projectID, map);
    else liveSteps.delete(projectID);
  };

  async function loadRow(projectID: string): Promise<ProjectReadinessRow | undefined> {
    const [row] = await db
      .select({
        configurationReady: project.configurationReady,
        protectionReady: project.protectionReady,
        devSecretsReady: project.devSecretsReady,
        previewSecretsReady: project.previewSecretsReady,
        wikiHookState: project.wikiHookState,
        wikiGenerationId: project.wikiGenerationId,
        wikiGenerationState: project.wikiGenerationState,
        stagingWorkspaceId: project.stagingWorkspaceId,
        previewState: workspace.state,
      })
      .from(project)
      .leftJoin(workspace, eq(workspace.id, project.stagingWorkspaceId))
      .where(eq(project.id, projectID));
    return row;
  }

  async function status(projectID: string, userID: string): Promise<SetupTaskView[]> {
    await requireProject(userID, projectID);
    const row = await loadRow(projectID);
    if (!row || row.configurationReady === null) return [];
    const live = liveSteps.get(projectID);
    return TASK_ORDER.map((task) => observeTask(task, row, live?.[task]));
  }

  async function runStep(
    projectID: string,
    userID: string,
    name: SetupTask,
    currentState: StepState,
    work: () => Promise<unknown>,
    failure = "This step needs attention. Other work stays available.",
  ) {
    if (currentState !== "pending" || liveSteps.get(projectID)?.[name]?.state === "running")
      return currentState === "ready";
    setLive(projectID, name, { state: "running" });
    await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    try {
      const outcome = await work();
      if (name === "protection")
        await db.update(project).set({ protectionReady: true }).where(eq(project.id, projectID));
      else if (name === "development-secrets")
        await db.update(project).set({ devSecretsReady: true }).where(eq(project.id, projectID));
      else if (name === "preview-secrets")
        await db
          .update(project)
          .set({ previewSecretsReady: true })
          .where(eq(project.id, projectID));
      setLive(
        projectID,
        name,
        typeof outcome === "string"
          ? { state: "running", operationId: outcome }
          : { state: "ready" },
      );
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
      return true;
    } catch (cause) {
      logFailure("Project readiness step failed", cause, {
        projectId: projectID,
        userId: userID,
        component: "setup.readiness",
        task: name,
      });
      const raw = cause instanceof Error ? plainErrorMessage(cause.message).trim() : "";
      const detail = raw && raw !== failure ? `${failure} (${raw.slice(0, 180)})` : failure;
      setLive(projectID, name, { state: "failed", failure: detail });
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
      return false;
    }
  }

  function provisionEnv(
    projectID: string,
    userID: string,
    name: SetupTask,
    currentState: StepState,
    environment: "development" | "main-preview",
    starter: boolean,
    validateTemplate: () => Promise<void>,
  ) {
    return runStep(
      projectID,
      userID,
      name,
      currentState,
      async () => {
        if (!starter) {
          await validateTemplate();
          await input.environments.get(projectID, userID, environment);
          return;
        }
        if ((await input.environments.get(projectID, userID, environment)).version > 0) return;
        const commandID = crypto.randomUUID();
        const derive = (field: string) =>
          createHmac("sha256", input.signingKey)
            .update(`starter:${projectID}:${environment}:${commandID}:${field}`)
            .digest("hex");
        const pw = derive("postgres");
        await input.environments.save(projectID, userID, environment, {
          commandID,
          version: 0,
          variables: (
            [
              ["POSTGRES_PASSWORD", pw],
              ["DATABASE_URL", `postgresql://app:${pw}@127.0.0.1:5432/app`],
              ["BETTER_AUTH_SECRET", derive("auth")],
            ] as const
          ).map(([varName, value]) => ({
            name: varName,
            value,
            runtime: true,
            verification: true,
          })),
        });
      },
      starter ? undefined : "Check required environment values in Settings, then retry this step.",
    );
  }

  async function ensureProjectReady(
    projectID: string,
    userID: string,
    starter: boolean,
    retryTask?: SetupTask,
  ): Promise<void> {
    await requireProject(userID, projectID, true);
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
    const live = liveSteps.get(projectID);
    const stateOf = (t: SetupTask) => observeTask(t, row, live?.[t]).state;
    const configured = starter || row.configurationReady === true;
    let tplCheck: Promise<void> | undefined;
    const validateTemplate = () => {
      if (!input.validateActorTemplate) return Promise.resolve();
      tplCheck ??= input.validateActorTemplate(projectID);
      return tplCheck;
    };
    const tasks: Promise<unknown>[] = [
      runStep(projectID, userID, "hook", stateOf("hook"), () => input.hook(projectID)),
      runStep(projectID, userID, "wiki", retryTask === "wiki" ? "pending" : stateOf("wiki"), () =>
        input.wiki(projectID, userID, retryTask !== "wiki"),
      ),
    ];
    if (configured) {
      tasks.push(
        runStep(projectID, userID, "protection", stateOf("protection"), () =>
          input.protection(projectID),
        ),
        provisionEnv(
          projectID,
          userID,
          "development-secrets",
          stateOf("development-secrets"),
          "development",
          starter,
          validateTemplate,
        ),
        provisionEnv(
          projectID,
          userID,
          "preview-secrets",
          stateOf("preview-secrets"),
          "main-preview",
          starter,
          validateTemplate,
        ).then(async (ok) => {
          if (ok || row.previewSecretsReady)
            await runStep(
              projectID,
              userID,
              "main-preview",
              retryTask === "main-preview" ? "pending" : stateOf("main-preview"),
              () => input.preview(projectID, userID),
            );
        }),
      );
    }
    const rejected = (await Promise.allSettled(tasks)).find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (rejected) throw rejected.reason;
  }

  async function retry(projectID: string, userID: string, name: SetupTask, starter: boolean) {
    await requireProject(userID, projectID, true);
    const observed = (await status(projectID, userID)).find((r) => r.task === name);
    if (observed?.state === "failed") setLive(projectID, name, { state: "pending" });
    await ensureProjectReady(projectID, userID, starter, name);
  }

  return {
    status,
    ensureProjectReady,
    start: ensureProjectReady,
    retry,
    async retryTask(userID: string, projectID: string, task: SetupTask) {
      await requireProject(userID, projectID);
      const [intent] = await db
        .select({ kind: project.repositoryKind })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      await retry(projectID, userID, task, intent?.kind === "starter");
      return status(projectID, userID);
    },
    async markConfigurationReady(projectID: string, userID: string) {
      await db.update(project).set({ configurationReady: true }).where(eq(project.id, projectID));
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
      await ensureProjectReady(projectID, userID, false);
    },
    close: () => {
      liveSteps.clear();
      return Promise.resolve();
    },
  };
}
