import { createHmac } from "node:crypto";
import { and, eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { type ProjectSetupReadinessEntry, project, runtimeAttempt } from "#db/schema";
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

type ReadinessMap = Record<string, ProjectSetupReadinessEntry>;
type GenerationSummary = { id?: string; state?: string };

function observeEntry(
  task: SetupTask,
  entry: ProjectSetupReadinessEntry,
  generation: GenerationSummary | undefined,
  previewState: string | undefined,
): SetupTaskView {
  let [operationID, state, failure] = [
    entry.operationId ?? null,
    entry.state,
    entry.failure ?? null,
  ];
  if (task === "wiki" && generation?.id) {
    operationID = generation.id;
    if (generation.state === "succeeded") [state, failure] = ["ready", null];
    else if (generation.state === "failed")
      [state, failure] = ["failed", "Wiki generation needs retry."];
    else if (generation.state === "pending" || generation.state === "running")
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
  const active = new Map<string, Promise<void>>();
  let stopping = false;

  const readMap = async (
    projectID: string,
    runner: Pick<typeof db, "select"> = db,
  ): Promise<ReadinessMap | undefined> => {
    const [row] = await runner
      .select({ setupReadiness: project.setupReadiness })
      .from(project)
      .where(eq(project.id, projectID));
    return row ? { ...(row.setupReadiness ?? {}) } : undefined;
  };

  const mutateKey = (
    projectID: string,
    name: SetupTask,
    transform: (
      existing: ProjectSetupReadinessEntry | undefined,
    ) => ProjectSetupReadinessEntry | null,
  ) =>
    db.transaction(async (tx) => {
      const current = await readMap(projectID, tx);
      const existing = current?.[name];
      const next = current ? transform(existing) : null;
      if (!next) return false;
      const guard = existing
        ? expression`(${project.setupReadiness}->${name}->>'state') = ${existing.state}`
        : expression`NOT (COALESCE(${project.setupReadiness}, '{}'::jsonb) ? ${name})`;
      const [saved] = await tx
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(COALESCE(${project.setupReadiness}, '{}'::jsonb), ARRAY[${name}::text], ${JSON.stringify(next)}::text::jsonb, true)`,
        })
        .where(and(eq(project.id, projectID), guard))
        .returning({ id: project.id });
      if (!saved) return false;
      await notifyInvalidation(tx, { projectId: projectID, scope: "lifecycle" });
      return true;
    });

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
    const [attempt] = previewOpID
      ? await db
          .select({ state: runtimeAttempt.state })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.projectId, projectID),
              expression`${runtimeAttempt.id}::text = ${previewOpID}`,
            ),
          )
      : [];
    const rawGen = row?.knowledgeState?.["generation"];
    const generation =
      rawGen && typeof rawGen === "object" && !Array.isArray(rawGen)
        ? (rawGen as GenerationSummary)
        : undefined;
    return TASK_ORDER.flatMap((task) =>
      readiness[task] ? [observeEntry(task, readiness[task], generation, attempt?.state)] : [],
    );
  }

  async function runStep(
    projectID: string,
    userID: string,
    name: SetupTask,
    work: () => Promise<unknown>,
    failure = "This step needs attention. Other work stays available.",
  ) {
    if (
      !(await mutateKey(projectID, name, (e) =>
        e?.state === "pending" ? { state: "running" } : null,
      ))
    )
      return;
    try {
      const outcome = await work();
      const opId = typeof outcome === "string" ? outcome : null;
      await mutateKey(projectID, name, (e) =>
        e?.state === "running"
          ? opId
            ? { state: "running", operationId: opId }
            : { state: "ready" }
          : null,
      );
    } catch (cause) {
      logFailure("Project readiness step failed", cause, {
        projectId: projectID,
        userId: userID,
        component: "setup.readiness",
        task: name,
      });
      const raw = cause instanceof Error ? plainErrorMessage(cause.message).trim() : "";
      const detail = raw && raw !== failure ? `${failure} (${raw.slice(0, 180)})` : failure;
      await mutateKey(projectID, name, (e) =>
        e?.state === "running" ? { state: "failed", failure: detail } : null,
      );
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
        const vars: ReadonlyArray<readonly [string, string]> = [
          ["POSTGRES_PASSWORD", pw],
          ["DATABASE_URL", `postgresql://app:${pw}@127.0.0.1:5432/app`],
          ["BETTER_AUTH_SECRET", derive("auth")],
        ];
        await input.environments.save(projectID, userID, environment, {
          commandID,
          version: 0,
          variables: vars.map(([varName, value]) => ({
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
    if (stopping) throw new Error("Project preparation is shutting down");
    const existing = active.get(projectID);
    if (existing) return existing;

    const work = (async () => {
      await requireProject(userID, projectID, true);
      const seeded = await db.transaction(async (tx) => {
        const current = await readMap(projectID, tx);
        if (!current) return {};
        let changed = false;
        for (const task of TASK_ORDER)
          if (!(task in current)) {
            current[task] = { state: "pending" };
            changed = true;
          }
        if (changed) {
          await tx
            .update(project)
            .set({
              setupReadiness: expression`${JSON.stringify(current)}::text::jsonb || COALESCE(${project.setupReadiness}, '{}'::jsonb)`,
            })
            .where(eq(project.id, projectID));
          await notifyInvalidation(tx, { projectId: projectID, scope: "lifecycle" });
        }
        return current;
      });
      if (starter && seeded["configuration"]?.state === "pending")
        await runStep(projectID, userID, "configuration", async () => {});
      const configured = (await readMap(projectID))?.["configuration"]?.state === "ready";
      let tplCheck: Promise<void> | undefined;
      const validateTemplate = () => {
        if (!input.validateActorTemplate) return Promise.resolve();
        tplCheck ??= input.validateActorTemplate(projectID);
        return tplCheck;
      };

      const tasks: Promise<void>[] = [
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
          ).then(async () => {
            if ((await readMap(projectID))?.["preview-secrets"]?.state === "ready")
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
    })().finally(() => {
      if (active.get(projectID) === work) active.delete(projectID);
    });
    active.set(projectID, work);
    return work;
  }

  async function retry(projectID: string, userID: string, name: SetupTask, starter: boolean) {
    if (stopping) throw new Error("Project preparation is shutting down");
    await requireProject(userID, projectID, true);
    const observed = (await status(projectID, userID)).find((r) => r.task === name);
    await mutateKey(projectID, name, (e) => {
      if (!e) return null;
      const canReset =
        e.state === "failed" ||
        (observed?.state === "failed" &&
          e.state === "running" &&
          (name === "wiki" || (e.operationId ?? null) === observed.operationID));
      return canReset ? { state: "pending" } : null;
    });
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
      await mutateKey(projectID, "configuration", () => ({ state: "ready" }));
      const inFlight = active.get(projectID);
      if (inFlight) await inFlight.catch(() => {});
      await ensureProjectReady(projectID, userID, false);
    },
    async close() {
      stopping = true;
      await Promise.allSettled([...active.values()]);
    },
  };
}
