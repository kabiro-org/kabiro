import { createHmac } from "node:crypto";
import { and, eq, sql as expression, or } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { type ProjectSetupReadinessEntry, project, runtimeAttempt } from "#db/schema";
import { type SetupTask, setupTask } from "#domain/project";
import type { createEnvironmentController } from "../../coding/environments/api";
import { createAccessController } from "../access/api";
import { projectAuthorityIn } from "../access/authority";
import { logFailure, reportFailure } from "../server/failure-log";

const TASK_ORDER: readonly SetupTask[] = [
  "configuration",
  "protection",
  "hook",
  "development-secrets",
  "preview-secrets",
  "wiki",
  "main-preview",
];
const TASK_RANK = new Map<string, number>(TASK_ORDER.map((task, index) => [task, index]));

type GenerationSummary = { id?: string; state?: string };

const extractGenerations = (
  knowledgeState: Record<string, unknown> | undefined,
): GenerationSummary[] =>
  Array.isArray(knowledgeState?.["generations"])
    ? (knowledgeState["generations"] as GenerationSummary[])
    : [];

function observeEntry(
  taskName: string,
  entry: ProjectSetupReadinessEntry,
  generations: readonly GenerationSummary[],
  previewState: string | undefined,
) {
  const operationID =
    typeof entry.result?.["operationId"] === "string" ? entry.result["operationId"] : null;
  let state = entry.state;
  let failure = entry.error ?? null;
  if (taskName === "wiki" && entry.state === "running" && operationID) {
    const gen = generations.find((g) => g.id === operationID);
    if (gen?.state === "succeeded") [state, failure] = ["ready", null];
    else if (gen?.state === "failed") [state, failure] = ["failed", "Wiki generation needs retry."];
  } else if (taskName === "main-preview" && entry.state === "running" && previewState) {
    if (previewState === "ready") [state, failure] = ["ready", null];
    else if (previewState === "failed" || previewState === "stopped")
      [state, failure] = ["failed", "Main-Preview startup needs retry."];
  }
  return {
    task: taskName as SetupTask,
    state,
    commandID: typeof entry.payload?.["commandId"] === "string" ? entry.payload["commandId"] : "",
    operationID,
    failure,
  };
}

function nextWikiRetryEntry(
  wikiEntry: ProjectSetupReadinessEntry | undefined,
  knowledgeState: Record<string, unknown> | undefined,
  generationID: string,
): ProjectSetupReadinessEntry | null {
  const generations = extractGenerations(knowledgeState);
  const generation = generations.find((g) => g.id === generationID);
  if (!wikiEntry || !generation?.id) return null;
  const prevID =
    typeof wikiEntry.result?.["operationId"] === "string" ? wikiEntry.result["operationId"] : null;
  const prevFailed =
    wikiEntry.state === "running" &&
    prevID !== null &&
    generations.some((g) => g.id === prevID && g.state === "failed");
  if (wikiEntry.state !== "failed" && !prevFailed) return null;
  const now = new Date().toISOString();
  const state =
    generation.state === "succeeded"
      ? "ready"
      : generation.state === "failed"
        ? "failed"
        : "running";
  return {
    ...wikiEntry,
    result: { operationId: generation.id },
    state,
    error: generation.state === "failed" ? "Wiki generation needs retry." : null,
    completedAt: generation.state === "succeeded" || generation.state === "failed" ? now : null,
    updatedAt: now,
  };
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
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">;
}) {
  const { client: sql, db } = input.database;
  const access = input.access ?? createAccessController(input.database);
  const running = new Map<string, Promise<void>>();
  const rerun = new Map<
    string,
    { userID: string; starter: boolean; recovering: boolean; retryWiki: boolean }
  >();
  let stopping = false;
  let closing: Promise<void> | undefined;

  function patchTask(
    projectID: string,
    name: SetupTask,
    patch: Record<string, unknown>,
    ...whereExtra: ReturnType<typeof expression>[]
  ) {
    const serialized = JSON.stringify({ ...patch, updatedAt: new Date().toISOString() });
    return db
      .update(project)
      .set({
        setupReadiness: expression`jsonb_set(${project.setupReadiness}, ARRAY[${name}::text], (${project.setupReadiness}->${name}::text) || ${serialized}::jsonb)`,
      })
      .where(and(eq(project.id, projectID), ...whereExtra));
  }

  async function taskState(projectID: string, name: SetupTask) {
    const [row] = await db
      .select({
        state: expression<string | null>`${project.setupReadiness}->${name}::text->>'state'`,
      })
      .from(project)
      .where(eq(project.id, projectID));
    return row?.state ?? null;
  }

  async function status(projectID: string, userID: string) {
    await access.requireProject(userID, projectID);
    const [row] = await db
      .select({ setupReadiness: project.setupReadiness, knowledgeState: project.knowledgeState })
      .from(project)
      .where(eq(project.id, projectID));
    const readiness = row?.setupReadiness ?? {};
    const previewEntry = readiness["main-preview"];
    const previewOpID =
      previewEntry?.state === "running" && typeof previewEntry.result?.["operationId"] === "string"
        ? previewEntry.result["operationId"]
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
    const generations = extractGenerations(row?.knowledgeState);
    const settled: Array<{
      task: SetupTask;
      state: "ready" | "failed";
      failure: string | null;
      operationID: string;
    }> = [];
    const views = Object.entries(readiness)
      .sort(([a], [b]) => {
        const ra = TASK_RANK.get(a) ?? Number.MAX_SAFE_INTEGER;
        const rb = TASK_RANK.get(b) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || (a < b ? -1 : a > b ? 1 : 0);
      })
      .map(([name, entry]) => {
        const observed = observeEntry(name, entry, generations, attempt?.state);
        if (
          entry.state === "running" &&
          observed.operationID &&
          (observed.state === "ready" || observed.state === "failed")
        ) {
          settled.push({
            task: observed.task,
            state: observed.state,
            failure: observed.failure,
            operationID: observed.operationID,
          });
        }
        return observed;
      });
    if (settled.length > 0) {
      const now = new Date().toISOString();
      const updated = await Promise.all(
        settled.map((item) =>
          patchTask(
            projectID,
            item.task,
            { state: item.state, error: item.failure, completedAt: now },
            expression`${project.setupReadiness}->${item.task}::text->>'state' = 'running'`,
            expression`${project.setupReadiness}->${item.task}::text->'result'->>'operationId' = ${item.operationID}`,
          ).returning({ id: project.id }),
        ),
      );
      if (updated.some((rows) => rows.length > 0)) {
        await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
      }
    }
    return views;
  }

  async function observeWikiRetry(projectID: string, userID: string, generationID: string) {
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      await projectAuthorityIn(transaction, userID, projectID);
      const [row] = await tx
        .select({ setupReadiness: project.setupReadiness, knowledgeState: project.knowledgeState })
        .from(project)
        .where(eq(project.id, projectID))
        .for("no key update");
      const updated = nextWikiRetryEntry(
        row?.setupReadiness?.["wiki"],
        row?.knowledgeState,
        generationID,
      );
      if (!updated) return;
      await tx
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(${project.setupReadiness}, '{wiki}', ${JSON.stringify(updated)}::jsonb)`,
        })
        .where(eq(project.id, projectID));
      await notifyInvalidation(transaction, { projectId: projectID, scope: "lifecycle" });
    });
  }

  async function seed(projectID: string, userID: string) {
    await access.requireProject(userID, projectID, true);
    const now = new Date().toISOString();
    const defaults: Record<string, ProjectSetupReadinessEntry> = Object.fromEntries(
      setupTask.options.map((name) => [
        name,
        {
          id: crypto.randomUUID(),
          state: "pending" as const,
          payload: { task: name, commandId: crypto.randomUUID() },
          result: null,
          error: null,
          createdBy: userID,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
      ]),
    );
    const serialized = JSON.stringify(defaults);
    const updated = await db
      .update(project)
      .set({ setupReadiness: expression`${serialized}::jsonb || ${project.setupReadiness}` })
      .where(
        and(
          eq(project.id, projectID),
          expression`(${serialized}::jsonb || ${project.setupReadiness}) IS DISTINCT FROM ${project.setupReadiness}`,
        ),
      )
      .returning({ id: project.id });
    if (updated.length > 0) {
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    }
  }

  async function failInterrupted(projectID: string) {
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const [row] = await tx
        .select({ setupReadiness: project.setupReadiness })
        .from(project)
        .where(eq(project.id, projectID))
        .for("no key update");
      if (!row?.setupReadiness) return;
      const now = new Date().toISOString();
      let changed = false;
      const next: Record<string, ProjectSetupReadinessEntry> = {};
      for (const [key, entry] of Object.entries(row.setupReadiness)) {
        if (entry.state === "running" && !entry.result?.["operationId"]) {
          changed = true;
          next[key] = {
            ...entry,
            state: "failed",
            error: "Setup was interrupted. Check and retry this step.",
            completedAt: now,
            updatedAt: now,
          };
        } else next[key] = entry;
      }
      if (changed) {
        await tx.update(project).set({ setupReadiness: next }).where(eq(project.id, projectID));
        await notifyInvalidation(transaction, { projectId: projectID, scope: "lifecycle" });
      }
    });
  }

  async function task(
    projectID: string,
    userID: string,
    name: SetupTask,
    work: (commandID: string) => Promise<string | undefined>,
    failure = "This step needs attention. Other work stays available.",
  ) {
    await access.requireProject(userID, projectID, true);
    const [claim] = await patchTask(
      projectID,
      name,
      { state: "running", error: null, result: null, completedAt: null },
      expression`${project.setupReadiness}->${name}::text->>'state' = 'pending'`,
    ).returning({
      commandID: expression<string>`${project.setupReadiness}->${name}::text->'payload'->>'commandId'`,
    });
    if (!claim) return;
    await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    const owned = [
      expression`${project.setupReadiness}->${name}::text->'payload'->>'commandId' = ${claim.commandID}`,
      expression`${project.setupReadiness}->${name}::text->>'state' = 'running'`,
    ];
    try {
      const opID = await work(claim.commandID);
      await patchTask(
        projectID,
        name,
        {
          state: opID ? "running" : "ready",
          result: opID ? { operationId: opID } : null,
          error: null,
          completedAt: opID ? null : new Date().toISOString(),
        },
        ...owned,
      );
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    } catch (cause) {
      logFailure("Project readiness step failed", cause, {
        projectId: projectID,
        userId: userID,
        component: "setup.readiness",
        task: name,
      });
      await patchTask(
        projectID,
        name,
        { state: "failed", error: failure, completedAt: new Date().toISOString() },
        ...owned,
      );
      await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    }
  }

  async function provisionEnv(
    projectID: string,
    userID: string,
    name: SetupTask,
    environment: "development" | "main-preview",
    starter: boolean,
    validateTemplate: () => Promise<void>,
  ) {
    if (!starter) {
      await task(
        projectID,
        userID,
        name,
        async () => {
          await validateTemplate();
          await input.environments.get(projectID, userID, environment);
          return undefined;
        },
        "Check required environment values in Settings, then retry this step.",
      );
      return;
    }
    await task(projectID, userID, name, async (commandID) => {
      const current = await input.environments.get(projectID, userID, environment);
      if (current.version > 0) return;
      const derive = (field: string) =>
        createHmac("sha256", input.signingKey)
          .update(`starter:${projectID}:${environment}:${commandID}:${field}`)
          .digest("hex");
      const password = derive("postgres");
      await input.environments.save(projectID, userID, environment, {
        commandID,
        version: 0,
        variables: [
          { name: "POSTGRES_PASSWORD", value: password, runtime: true, verification: true },
          {
            name: "DATABASE_URL",
            value: `postgresql://app:${password}@127.0.0.1:5432/app`,
            runtime: true,
            verification: true,
          },
          { name: "BETTER_AUTH_SECRET", value: derive("auth"), runtime: true, verification: true },
        ],
      });
      return undefined;
    });
  }

  async function run(
    projectID: string,
    userID: string,
    starter: boolean,
    recovering: boolean,
    retryWiki: boolean,
  ) {
    await seed(projectID, userID);
    if (recovering) await failInterrupted(projectID);
    if (starter) await task(projectID, userID, "configuration", async () => undefined);
    const configured = (await taskState(projectID, "configuration")) === "ready";
    let templateValidation: Promise<void> | undefined;
    const validateTemplate = () => {
      if (!input.validateActorTemplate) return Promise.resolve();
      templateValidation ??= input.validateActorTemplate(projectID);
      return templateValidation;
    };
    const branches: Promise<void>[] = [
      task(projectID, userID, "hook", async () => {
        await input.hook(projectID);
        return undefined;
      }),
      task(projectID, userID, "wiki", () => input.wiki(projectID, userID, !retryWiki)),
    ];
    if (configured) {
      branches.push(
        task(projectID, userID, "protection", async () => {
          await input.protection(projectID);
          return undefined;
        }),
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
          if ((await taskState(projectID, "preview-secrets")) === "ready") {
            await task(projectID, userID, "main-preview", () => input.preview(projectID, userID));
          }
        }),
      );
    }
    const results = await Promise.allSettled(branches);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected) throw rejected.reason;
  }

  function start(
    projectID: string,
    userID: string,
    starter: boolean,
    recovering = false,
    retryWiki = false,
  ): Promise<void> {
    if (stopping) return Promise.reject(new Error("Project preparation is shutting down"));
    const active = running.get(projectID);
    if (active) {
      const prev = rerun.get(projectID);
      rerun.set(projectID, {
        userID,
        starter,
        recovering: (prev?.recovering ?? false) || recovering,
        retryWiki: (prev?.retryWiki ?? false) || retryWiki,
      });
      return active.then(
        () => running.get(projectID),
        () => running.get(projectID),
      );
    }
    const work = run(projectID, userID, starter, recovering, retryWiki).finally(() => {
      running.delete(projectID);
      const next = rerun.get(projectID);
      if (next && !stopping) {
        rerun.delete(projectID);
        void start(projectID, next.userID, next.starter, next.recovering, next.retryWiki).catch(
          reportFailure("Project readiness rerun failed"),
        );
      }
    });
    running.set(projectID, work);
    return work;
  }

  async function retry(projectID: string, userID: string, name: SetupTask, starter: boolean) {
    if (stopping) throw new Error("Project preparation is shutting down");
    await access.requireProject(userID, projectID, true);
    const observed = (await status(projectID, userID)).find((r) => r.task === name);
    await patchTask(
      projectID,
      name,
      { state: "pending", error: null, result: null, completedAt: null },
      observed?.state === "failed" && observed.operationID
        ? expression`(${project.setupReadiness}->${name}::text->>'state' = 'failed' OR (${project.setupReadiness}->${name}::text->>'state' = 'running' AND ${project.setupReadiness}->${name}::text->'result'->>'operationId' = ${observed.operationID}))`
        : expression`${project.setupReadiness}->${name}::text->>'state' = 'failed'`,
    );
    await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    await start(projectID, userID, starter, false, name === "wiki");
  }

  async function recover(): Promise<boolean> {
    if (stopping) return false;
    const rows = await db
      .select({
        id: project.id,
        userID: expression<string>`COALESCE((${project.setupState}->'repositoryIntent'->>'userID')::uuid, ${project.createdBy})`,
        starter: expression<boolean>`COALESCE((${project.setupState}->'repositoryIntent'->>'kind') = 'starter', false)`,
      })
      .from(project)
      .where(
        or(
          expression`EXISTS (
            SELECT 1
            FROM jsonb_each(${project.setupReadiness}) AS t(k, v)
            WHERE t.v->>'state' = 'pending'
               OR (t.v->>'state' = 'running' AND (t.v->'result'->>'operationId') IS NULL)
          )`,
          and(
            expression`${project.setupState}->'repositoryIntent'->>'state' = 'committed'`,
            expression`${project.setupReadiness} = '{}'::jsonb`,
          ),
        ),
      );
    for (const row of rows)
      void start(row.id, row.userID, row.starter, true).catch(
        reportFailure("Project readiness recovery failed"),
      );
    return rows.length > 0;
  }

  async function markConfigurationReady(projectID: string, userID: string) {
    const now = new Date().toISOString();
    const freshEntry: ProjectSetupReadinessEntry = {
      id: crypto.randomUUID(),
      state: "ready",
      payload: { task: "configuration", commandId: crypto.randomUUID() },
      result: null,
      error: null,
      createdBy: userID,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };
    await db
      .update(project)
      .set({
        setupReadiness: expression`jsonb_set(
          ${project.setupReadiness},
          '{configuration}',
          CASE
            WHEN (${project.setupReadiness}->'configuration') IS NOT NULL
            THEN (${project.setupReadiness}->'configuration') || jsonb_build_object(
              'state', 'ready',
              'error', NULL,
              'completedAt', COALESCE(${project.setupReadiness}->'configuration'->>'completedAt', now()::text),
              'updatedAt', now()::text
            )
            ELSE ${JSON.stringify(freshEntry)}::jsonb
          END
        )`,
      })
      .where(eq(project.id, projectID));
    await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
    void start(projectID, userID, false).catch(
      reportFailure("Confirmed Project preparation needs attention"),
    );
  }

  function close() {
    stopping = true;
    rerun.clear();
    closing ??= Promise.allSettled([...running.values()]).then(() => {});
    return closing;
  }

  return { status, start, retry, recover, observeWikiRetry, markConfigurationReady, close };
}
