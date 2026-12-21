import { createHmac } from "node:crypto";
import { and, eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { type ProjectSetupReadinessEntry, project, workspace } from "#db/schema";
import type { SetupTask, SetupTaskView } from "#domain/project";
import type { createEnvironmentController } from "../../coding/environments/api";
import { plainErrorMessage } from "../../shared/command-error";
import { projectAuthorityIn } from "../access/api";
import { logFailure } from "../server/failure-log";

const TASK_ORDER: readonly SetupTask[] = [
  "configuration",
  "protection",
  "hook",
  "development-secrets",
  "preview-secrets",
  "wiki",
  "main-preview",
];
const PENDING_SEED = JSON.stringify(
  Object.fromEntries(TASK_ORDER.map((task) => [task, { state: "pending" }])),
);
type ReadinessMap = Record<string, ProjectSetupReadinessEntry>;
type GenerationSummary = { id?: string; state?: string };

function observeEntry(
  task: SetupTask,
  entry: ProjectSetupReadinessEntry,
  gen: GenerationSummary | undefined,
  previewState: string | undefined,
): SetupTaskView {
  let [operationID, state, failure] = [
    entry.operationId ?? null,
    entry.state,
    entry.failure ?? null,
  ];
  if (task === "wiki" && gen?.id) {
    operationID = gen.id;
    if (gen.state === "succeeded") [state, failure] = ["ready", null];
    else if (gen.state === "failed") [state, failure] = ["failed", "Wiki generation needs retry."];
    else if (gen.state === "pending" || gen.state === "running")
      [state, failure] = ["running", null];
  } else if (task === "main-preview" && entry.state === "running" && previewState) {
    if (previewState === "ready") [state, failure] = ["ready", null];
    else if (previewState === "failed" || previewState === "stopped")
      [state, failure] = ["failed", "Main-Preview startup needs retry."];
  }
  return { task, state, commandID: "", operationID, failure };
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
  const requireProject = (userID: string, projectID: string, manage = false) =>
    input.requireProject
      ? input.requireProject(userID, projectID, manage)
      : projectAuthorityIn(db, userID, projectID, manage);

  const setTask = async (
    projectID: string,
    name: SetupTask,
    entry: ProjectSetupReadinessEntry,
    expectedState?: ProjectSetupReadinessEntry["state"],
  ) => {
    const [saved] = await db
      .update(project)
      .set({
        setupReadiness: expression`jsonb_set(COALESCE(${project.setupReadiness}, '{}'::jsonb), ARRAY[${name}::text], ${JSON.stringify(entry)}::text::jsonb, true)`,
      })
      .where(
        expectedState
          ? and(
              eq(project.id, projectID),
              expression`(${project.setupReadiness}->${name}->>'state') = ${expectedState}`,
            )
          : eq(project.id, projectID),
      )
      .returning({ id: project.id });
    if (saved) await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    return Boolean(saved);
  };

  async function status(projectID: string, userID: string): Promise<SetupTaskView[]> {
    await requireProject(userID, projectID);
    const [row] = await db
      .select({ setupReadiness: project.setupReadiness, knowledgeState: project.knowledgeState })
      .from(project)
      .where(eq(project.id, projectID));
    const readiness = row?.setupReadiness ?? {};
    const previewOpID =
      readiness["main-preview"]?.state === "running"
        ? (readiness["main-preview"].operationId ?? null)
        : null;
    const [previewWs] = previewOpID
      ? await db
          .select({ state: workspace.state })
          .from(workspace)
          .where(
            and(
              eq(workspace.projectId, projectID),
              expression`${workspace.id}::text = ${previewOpID}`,
            ),
          )
      : [];
    const rawGen = row?.knowledgeState?.["generation"];
    const gen =
      rawGen && typeof rawGen === "object" && !Array.isArray(rawGen)
        ? (rawGen as GenerationSummary)
        : undefined;
    return TASK_ORDER.flatMap((task) =>
      readiness[task] ? [observeEntry(task, readiness[task], gen, previewWs?.state)] : [],
    );
  }

  async function runStep(
    projectID: string,
    userID: string,
    name: SetupTask,
    work: () => Promise<unknown>,
    failure = "This step needs attention. Other work stays available.",
  ) {
    if (!(await setTask(projectID, name, { state: "running" }, "pending"))) return false;
    try {
      const outcome = await work();
      await setTask(
        projectID,
        name,
        typeof outcome === "string"
          ? { state: "running", operationId: outcome }
          : { state: "ready" },
      );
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
      await setTask(projectID, name, { state: "failed", failure: detail });
      return false;
    }
  }

  function provisionEnv(
    projectID: string,
    userID: string,
    name: SetupTask,
    environment: "development" | "main-preview",
    starter: boolean,
    validateTemplate: () => Promise<void>,
  ) {
    return runStep(
      projectID,
      userID,
      name,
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
    retryWiki = false,
  ): Promise<void> {
    await requireProject(userID, projectID, true);
    const [row] = await db
      .update(project)
      .set({
        setupReadiness: expression`${PENDING_SEED}::text::jsonb || COALESCE(${project.setupReadiness}, '{}'::jsonb)`,
      })
      .where(eq(project.id, projectID))
      .returning({ setupReadiness: project.setupReadiness });
    if (!row) return;
    await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    const seeded: ReadinessMap = row.setupReadiness ?? {};
    if (starter && seeded["configuration"]?.state === "pending")
      await setTask(projectID, "configuration", { state: "ready" }, "pending");
    const configured = starter || seeded["configuration"]?.state === "ready";
    let tplCheck: Promise<void> | undefined;
    const validateTemplate = () => {
      if (!input.validateActorTemplate) return Promise.resolve();
      tplCheck ??= input.validateActorTemplate(projectID);
      return tplCheck;
    };
    const tasks: Promise<unknown>[] = [
      runStep(projectID, userID, "hook", () => input.hook(projectID)),
      runStep(projectID, userID, "wiki", () => input.wiki(projectID, userID, !retryWiki)),
    ];
    if (configured) {
      tasks.push(
        runStep(projectID, userID, "protection", () => input.protection(projectID)),
        provisionEnv(
          projectID,
          userID,
          "development-secrets",
          "development",
          starter,
          validateTemplate,
        ),
        provisionEnv(
          projectID,
          userID,
          "preview-secrets",
          "main-preview",
          starter,
          validateTemplate,
        ).then(async (ok) => {
          if (ok || seeded["preview-secrets"]?.state === "ready")
            await runStep(projectID, userID, "main-preview", () =>
              input.preview(projectID, userID),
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
    if (observed?.state === "failed") await setTask(projectID, name, { state: "pending" });
    await ensureProjectReady(projectID, userID, starter, name === "wiki");
  }

  return {
    status,
    ensureProjectReady,
    start: ensureProjectReady,
    retry,
    async retryTask(userID: string, projectID: string, task: SetupTask) {
      await requireProject(userID, projectID);
      const [intent] = await db
        .select({
          kind: expression<string | null>`${project.setupState}->'repositoryIntent'->>'kind'`,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      await retry(projectID, userID, task, intent?.kind === "starter");
      return status(projectID, userID);
    },
    async markConfigurationReady(projectID: string, userID: string) {
      await setTask(projectID, "configuration", { state: "ready" });
      await ensureProjectReady(projectID, userID, false);
    },
    close: () => Promise.resolve(),
  };
}
