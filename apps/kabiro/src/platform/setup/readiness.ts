import { createHmac } from "node:crypto";
import { and, eq, sql as expression, or } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { type ProjectSetupReadinessEntry, project, runtimeAttempt } from "#db/schema";
import { type SetupTask, setupTask } from "#domain/project";
import type { createEnvironmentController } from "../../coding/environments/api";
import { createAccessController } from "../access/api";
import { projectAuthorityIn } from "../access/authority";
import { reportFailure } from "../server/failure-log";

const activeProjectReadiness = new Set<string>();

function observeWikiEntry(
  entry: ProjectSetupReadinessEntry,
  operationID: string,
  generations: ReadonlyArray<{ id?: string; state?: string }>,
): { state: ProjectSetupReadinessEntry["state"]; failure: string | null } {
  const generation = generations.find((gen) => gen.id === operationID);
  if (!generation) return { state: entry.state, failure: entry.error ?? null };
  if (generation.state === "succeeded") return { state: "ready", failure: null };
  if (generation.state === "failed")
    return { state: "failed", failure: "Wiki generation needs retry." };
  return { state: "running", failure: null };
}

function observePreviewEntry(previewState: string): {
  state: ProjectSetupReadinessEntry["state"];
  failure: string | null;
} {
  if (previewState === "ready") return { state: "ready", failure: null };
  if (previewState === "failed" || previewState === "cleanup-failed" || previewState === "stopped")
    return { state: "failed", failure: "Main-Preview startup needs retry." };
  return { state: "running", failure: null };
}

function observeReadinessEntry(
  taskName: string,
  entry: ProjectSetupReadinessEntry,
  generations: ReadonlyArray<{ id?: string; state?: string }>,
  previewState: string | undefined,
) {
  const operationID =
    typeof entry.result?.["operationId"] === "string" ? entry.result["operationId"] : null;
  let observed = { state: entry.state, failure: entry.error ?? null };
  // Observe the admitted operation in memory without mutating the database on reads.
  if (taskName === "wiki" && entry.state === "running" && operationID)
    observed = observeWikiEntry(entry, operationID, generations);
  else if (taskName === "main-preview" && entry.state === "running" && previewState)
    observed = observePreviewEntry(previewState);
  return {
    task: taskName as SetupTask,
    state: observed.state,
    commandID: typeof entry.payload?.["commandId"] === "string" ? entry.payload["commandId"] : "",
    operationID,
    failure: observed.failure,
  };
}

function resolveWikiRetryUpdate(
  wikiEntry: ProjectSetupReadinessEntry | undefined,
  knowledgeState: Record<string, unknown> | undefined,
  generationID: string,
): ProjectSetupReadinessEntry | null {
  if (!wikiEntry) return null;
  const generations = Array.isArray(knowledgeState?.["generations"])
    ? (knowledgeState["generations"] as Array<{ id?: string; state?: string }>)
    : [];
  const generation = generations.find((entry) => entry.id === generationID);
  if (!generation?.id) return null;
  const previousID =
    typeof wikiEntry.result?.["operationId"] === "string" ? wikiEntry.result["operationId"] : null;
  const previousFailed =
    wikiEntry.state === "running" &&
    previousID !== null &&
    generations.some((entry) => entry.id === previousID && entry.state === "failed");
  if (wikiEntry.state !== "failed" && !previousFailed) return null;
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
  requiredVariables?(projectID: string): Promise<readonly string[]>;
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">;
}) {
  const sql = input.database.client;
  const db = input.database.db;
  const access = input.access ?? createAccessController(input.database);
  const running = new Map<string, Promise<void>>();
  const rerun = new Map<
    string,
    { userID: string; starter: boolean; recovering: boolean; retryWiki: boolean }
  >();
  let stopping = false;
  let closing: Promise<void> | undefined;

  async function status(projectID: string, userID: string) {
    await access.requireProject(userID, projectID);
    const [row] = await db
      .select({
        setupReadiness: project.setupReadiness,
        knowledgeState: project.knowledgeState,
      })
      .from(project)
      .where(eq(project.id, projectID));
    const readiness = row?.setupReadiness ?? {};
    const previewEntry = readiness["main-preview"];
    const previewOperationID =
      previewEntry?.state === "running" && typeof previewEntry.result?.["operationId"] === "string"
        ? previewEntry.result["operationId"]
        : null;
    const [previewAttempt] = previewOperationID
      ? await db
          .select({ state: runtimeAttempt.state })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.projectId, projectID),
              expression`${runtimeAttempt.id}::text = ${previewOperationID}`,
            ),
          )
      : [];
    const generations = Array.isArray(row?.knowledgeState?.["generations"])
      ? (row.knowledgeState["generations"] as Array<{ id?: string; state?: string }>)
      : [];
    return Object.entries(readiness)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([taskName, entry]) =>
        observeReadinessEntry(taskName, entry, generations, previewAttempt?.state),
      );
  }

  async function observeWikiRetry(projectID: string, userID: string, generationID: string) {
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      await projectAuthorityIn(transaction, userID, projectID);
      const [row] = await tx
        .select({
          setupReadiness: project.setupReadiness,
          knowledgeState: project.knowledgeState,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .for("no key update");
      // Only the authenticated retry's returned operation can replace a failed
      // setup observation. Ordinary reads and newer background work cannot.
      const updatedEntry = resolveWikiRetryUpdate(
        row?.setupReadiness?.["wiki"],
        row?.knowledgeState,
        generationID,
      );
      if (!updatedEntry) return;
      await tx
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(${project.setupReadiness}, '{wiki}', ${JSON.stringify(updatedEntry)}::jsonb)`,
        })
        .where(eq(project.id, projectID));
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
    await db
      .update(project)
      .set({
        setupReadiness: expression`${serialized}::jsonb || ${project.setupReadiness}`,
      })
      .where(
        and(
          eq(project.id, projectID),
          expression`(${serialized}::jsonb || ${project.setupReadiness}) IS DISTINCT FROM ${project.setupReadiness}`,
        ),
      );
  }

  function patchTaskEntry(
    projectID: string,
    name: SetupTask,
    patch: ReturnType<typeof expression>,
    ...whereExtra: ReturnType<typeof expression>[]
  ) {
    return db
      .update(project)
      .set({
        setupReadiness: expression`jsonb_set(${project.setupReadiness}, ARRAY[${name}::text], (${project.setupReadiness}->${name}::text) || ${patch})`,
      })
      .where(and(eq(project.id, projectID), ...whereExtra));
  }

  async function task(
    projectID: string,
    userID: string,
    name: SetupTask,
    work: (commandID: string) => Promise<string | undefined>,
    failure = "This step needs attention. Other work stays available.",
  ) {
    await access.requireProject(userID, projectID, true);
    const [claim] = await patchTaskEntry(
      projectID,
      name,
      expression`jsonb_build_object(
        'state', 'running',
        'error', NULL,
        'result', NULL,
        'completedAt', NULL,
        'updatedAt', now()::text
      )`,
      expression`${project.setupReadiness}->${name}::text->>'state' = 'pending'`,
    ).returning({
      commandID: expression<string>`${project.setupReadiness}->${name}::text->'payload'->>'commandId'`,
    });
    if (!claim) return;
    const ownedRunning = [
      expression`${project.setupReadiness}->${name}::text->'payload'->>'commandId' = ${claim.commandID}`,
      expression`${project.setupReadiness}->${name}::text->>'state' = 'running'`,
    ];
    try {
      const operationID = await work(claim.commandID);
      await patchTaskEntry(
        projectID,
        name,
        expression`jsonb_build_object(
          'state', ${operationID ? "running" : "ready"}::text,
          'result', ${operationID ? JSON.stringify({ operationId: operationID }) : null}::jsonb,
          'error', NULL,
          'completedAt', ${operationID ? expression`NULL` : expression`now()::text`},
          'updatedAt', now()::text
        )`,
        ...ownedRunning,
      );
    } catch {
      await patchTaskEntry(
        projectID,
        name,
        expression`jsonb_build_object(
          'state', 'failed',
          'error', ${failure}::text,
          'completedAt', now()::text,
          'updatedAt', now()::text
        )`,
        ...ownedRunning,
      );
    }
  }

  async function importedSettings(
    projectID: string,
    userID: string,
    name: SetupTask,
    environment: "development" | "main-preview",
  ) {
    await task(
      projectID,
      userID,
      name,
      async () => {
        const required = (await input.requiredVariables?.(projectID)) ?? [];
        const settings = await input.environments.get(projectID, userID, environment);
        if (
          settings.pending ||
          required.some(
            (name) =>
              !settings.variables.some((variable) => variable.name === name && variable.runtime),
          )
        )
          throw new Error("Required environment settings are missing");
        return undefined;
      },
      "Check required environment values in Settings, then retry this step.",
    );
  }

  async function secrets(
    projectID: string,
    userID: string,
    name: SetupTask,
    environment: "development" | "main-preview",
  ) {
    await task(projectID, userID, name, async (commandID) => {
      const current = await input.environments.get(projectID, userID, environment);
      if (current.version > 0 && current.pendingCommandID !== commandID) return;
      const value = (field: string) =>
        createHmac("sha256", input.signingKey)
          .update(`starter:${projectID}:${environment}:${commandID}:${field}`)
          .digest("hex");
      const password = value("postgres");
      await input.environments.save(projectID, userID, environment, {
        commandID,
        version: 0,
        variables: [
          {
            name: "POSTGRES_PASSWORD",
            value: password,
            runtime: true,
            verification: true,
          },
          {
            name: "DATABASE_URL",
            value: `postgresql://app:${password}@127.0.0.1:5432/app`,
            runtime: true,
            verification: true,
          },
          {
            name: "BETTER_AUTH_SECRET",
            value: value("auth"),
            runtime: true,
            verification: true,
          },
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
    if (activeProjectReadiness.has(projectID)) return;
    activeProjectReadiness.add(projectID);
    try {
      await seed(projectID, userID);
      // Missing acknowledgements never authorize another paid generation.
      if (recovering)
        await db
          .update(project)
          .set({
            setupReadiness: expression`COALESCE((
              SELECT jsonb_object_agg(
                entry.key,
                CASE
                  WHEN entry.value->>'state' = 'running' AND entry.value->'result'->>'operationId' IS NULL
                  THEN entry.value || jsonb_build_object(
                    'state', 'failed',
                    'error', 'Setup was interrupted. Check and retry this step.',
                    'completedAt', now()::text,
                    'updatedAt', now()::text
                  )
                  ELSE entry.value
                END
              )
              FROM jsonb_each(${project.setupReadiness}) AS entry(key, value)
            ), '{}'::jsonb)`,
          })
          .where(
            and(
              eq(project.id, projectID),
              expression`EXISTS (
                SELECT 1 FROM jsonb_each(${project.setupReadiness}) AS entry(key, value)
                WHERE entry.value->>'state' = 'running' AND entry.value->'result'->>'operationId' IS NULL
              )`,
            ),
          );
      if (starter) await task(projectID, userID, "configuration", async () => undefined);
      await Promise.all([
        task(projectID, userID, "hook", async () => {
          await input.hook(projectID);
          return undefined;
        }),
        task(projectID, userID, "wiki", () => input.wiki(projectID, userID, !retryWiki)),
      ]);
      // Imported code never starts before its configuration is confirmed.
      const configured = (await status(projectID, userID)).some(
        (row) => row.task === "configuration" && row.state === "ready",
      );
      if (!configured) return;
      await Promise.all([
        ...(starter
          ? [
              secrets(projectID, userID, "development-secrets", "development"),
              secrets(projectID, userID, "preview-secrets", "main-preview"),
            ]
          : [
              importedSettings(projectID, userID, "development-secrets", "development"),
              importedSettings(projectID, userID, "preview-secrets", "main-preview"),
            ]),
        task(projectID, userID, "protection", async () => {
          await input.protection(projectID);
          return undefined;
        }),
      ]);
      const ready = await status(projectID, userID);
      const isReady = (name: SetupTask) =>
        ready.some((row) => row.task === name && row.state === "ready");
      if (isReady("preview-secrets")) {
        await task(projectID, userID, "main-preview", () => input.preview(projectID, userID));
      }
    } finally {
      activeProjectReadiness.delete(projectID);
    }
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
      const existing = rerun.get(projectID);
      rerun.set(projectID, {
        userID,
        starter,
        recovering: (existing?.recovering ?? false) || recovering,
        retryWiki: (existing?.retryWiki ?? false) || retryWiki,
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
    const observed = (await status(projectID, userID)).find((row) => row.task === name);
    await patchTaskEntry(
      projectID,
      name,
      expression`jsonb_build_object(
        'state', 'pending',
        'error', NULL,
        'result', NULL,
        'completedAt', NULL,
        'updatedAt', now()::text
      )`,
      observed?.state === "failed" && observed.operationID
        ? expression`(${project.setupReadiness}->${name}::text->>'state' = 'failed' OR (${project.setupReadiness}->${name}::text->>'state' = 'running' AND ${project.setupReadiness}->${name}::text->'result'->>'operationId' = ${observed.operationID}))`
        : expression`${project.setupReadiness}->${name}::text->>'state' = 'failed'`,
    );
    await start(projectID, userID, starter, false, name === "wiki");
  }
  async function recover() {
    if (stopping) return;
    const projects = await db
      .select({
        id: project.id,
        userID: expression<string>`COALESCE((${project.setupState}->'repositoryIntent'->>'userID')::uuid, ${project.createdBy})`,
        starter: expression<boolean>`COALESCE((${project.setupState}->'repositoryIntent'->>'kind') = 'starter', false)`,
      })
      .from(project)
      .where(
        or(
          expression`${project.setupState}->'repositoryIntent'->>'state' = 'committed'`,
          and(
            expression`(${project.setupState}->'repositoryIntent') IS NULL`,
            expression`${project.setupReadiness} <> '{}'::jsonb`,
          ),
        ),
      );
    for (const project of projects)
      void start(project.id, project.userID, project.starter, true).catch(
        reportFailure("Project readiness recovery failed"),
      );
  }
  function close() {
    stopping = true;
    rerun.clear();
    closing ??= Promise.allSettled([...running.values()]).then(() => {});
    return closing;
  }
  return { status, start, retry, recover, observeWikiRetry, close };
}
