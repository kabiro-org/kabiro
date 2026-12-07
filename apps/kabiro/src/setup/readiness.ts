import { createHmac } from "node:crypto";
import { and, eq, exists, sql as expression, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction, withTryAdvisoryLock } from "#db/client";
import { operation, type ProjectSetupReadinessEntry, project, runtimeAttempt } from "#db/schema";
import { type SetupTask, setupTask } from "#domain/project/setup";
import { createAccessController } from "../access/api";
import { projectAuthorityIn } from "../access/authority";
import type { createEnvironmentController } from "../environments/api";
import { reportFailure } from "../failure-log";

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
    // Observe the admitted operation, never an unrelated newer generation.
    const generation = alias(operation, "generation");
    await Promise.all([
      db
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(${project.setupReadiness}, '{wiki}', (${project.setupReadiness}->'wiki') || jsonb_build_object(
            'state', CASE ${generation.state} WHEN 'succeeded' THEN 'ready' WHEN 'failed' THEN 'failed' ELSE 'running' END,
            'error', CASE WHEN ${generation.state} = 'failed' THEN 'Wiki generation needs retry.' ELSE NULL END,
            'completedAt', CASE WHEN ${generation.state} IN ('succeeded','failed') THEN COALESCE(${project.setupReadiness}->'wiki'->>'completedAt', now()::text) ELSE NULL END,
            'updatedAt', now()::text
          ))`,
        })
        .from(generation)
        .where(
          and(
            eq(project.id, projectID),
            expression`${project.setupReadiness}->'wiki'->>'state' = 'running'`,
            eq(generation.kind, "knowledge.generation"),
            eq(generation.scopeType, "project"),
            eq(generation.scopeId, projectID),
            expression`${generation.id}::text = ${project.setupReadiness}->'wiki'->'result'->>'operationId'`,
          ),
        ),
      db
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(${project.setupReadiness}, '{main-preview}', (${project.setupReadiness}->'main-preview') || jsonb_build_object(
            'state', CASE ${runtimeAttempt.state} WHEN 'ready' THEN 'ready' WHEN 'failed' THEN 'failed' WHEN 'cleanup-failed' THEN 'failed' WHEN 'stopped' THEN 'failed' ELSE 'running' END,
            'error', CASE WHEN ${runtimeAttempt.state} IN ('failed','cleanup-failed','stopped') THEN 'Main-Preview startup needs retry.' ELSE NULL END,
            'completedAt', CASE WHEN ${runtimeAttempt.state} IN ('ready','failed','cleanup-failed','stopped') THEN COALESCE(${project.setupReadiness}->'main-preview'->>'completedAt', now()::text) ELSE NULL END,
            'updatedAt', now()::text
          ))`,
        })
        .from(runtimeAttempt)
        .where(
          and(
            eq(project.id, projectID),
            expression`${project.setupReadiness}->'main-preview'->>'state' = 'running'`,
            eq(runtimeAttempt.projectId, projectID),
            expression`${runtimeAttempt.id}::text = ${project.setupReadiness}->'main-preview'->'result'->>'operationId'`,
          ),
        ),
    ]);
    const [row] = await db
      .select({ setupReadiness: project.setupReadiness })
      .from(project)
      .where(eq(project.id, projectID));
    const readiness = row?.setupReadiness ?? {};
    return Object.entries(readiness)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([taskName, entry]) => ({
        task: taskName as SetupTask,
        state: entry.state,
        commandID:
          typeof entry.payload?.["commandId"] === "string" ? entry.payload["commandId"] : "",
        operationID:
          typeof entry.result?.["operationId"] === "string" ? entry.result["operationId"] : null,
        failure: entry.error ?? null,
      }));
  }

  async function observeWikiRetry(projectID: string, userID: string, generationID: string) {
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const generation = alias(operation, "generation");
      const previous = alias(operation, "previous");
      await projectAuthorityIn(transaction, userID, projectID);
      // Only the authenticated retry's returned operation can replace a failed
      // setup observation. Ordinary reads and newer background work cannot.
      await tx
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(${project.setupReadiness}, '{wiki}', (${project.setupReadiness}->'wiki') || jsonb_build_object(
            'result', jsonb_build_object('operationId', ${generation.id}::text),
            'state', CASE ${generation.state} WHEN 'succeeded' THEN 'ready' WHEN 'failed' THEN 'failed' ELSE 'running' END,
            'error', CASE WHEN ${generation.state} = 'failed' THEN 'Wiki generation needs retry.' ELSE NULL END,
            'completedAt', CASE WHEN ${generation.state} IN ('succeeded','failed') THEN now()::text ELSE NULL END,
            'updatedAt', now()::text
          ))`,
        })
        .from(generation)
        .where(
          and(
            eq(project.id, projectID),
            expression`(${project.setupReadiness}->'wiki') IS NOT NULL`,
            eq(generation.kind, "knowledge.generation"),
            eq(generation.scopeType, "project"),
            eq(generation.scopeId, projectID),
            eq(generation.id, generationID),
            or(
              expression`${project.setupReadiness}->'wiki'->>'state' = 'failed'`,
              and(
                expression`${project.setupReadiness}->'wiki'->>'state' = 'running'`,
                exists(
                  tx
                    .select({ id: previous.id })
                    .from(previous)
                    .where(
                      and(
                        eq(previous.kind, "knowledge.generation"),
                        eq(previous.scopeType, "project"),
                        eq(previous.scopeId, projectID),
                        expression`${previous.id}::text = ${project.setupReadiness}->'wiki'->'result'->>'operationId'`,
                        eq(previous.state, "failed"),
                      ),
                    ),
                ),
              ),
            ),
          ),
        );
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

  async function task(
    projectID: string,
    userID: string,
    name: SetupTask,
    work: (commandID: string) => Promise<string | undefined>,
    failure = "This step needs attention. Other work stays available.",
  ) {
    await access.requireProject(userID, projectID, true);
    const [claim] = await db
      .update(project)
      .set({
        setupReadiness: expression`jsonb_set(${project.setupReadiness}, ARRAY[${name}::text], (${project.setupReadiness}->${name}::text) || jsonb_build_object(
          'state', 'running',
          'error', NULL,
          'result', NULL,
          'completedAt', NULL,
          'updatedAt', now()::text
        ))`,
      })
      .where(
        and(
          eq(project.id, projectID),
          expression`${project.setupReadiness}->${name}::text->>'state' = 'pending'`,
        ),
      )
      .returning({
        commandID: expression<string>`${project.setupReadiness}->${name}::text->'payload'->>'commandId'`,
      });
    if (!claim) return;
    try {
      const operationID = await work(claim.commandID);
      await db
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(${project.setupReadiness}, ARRAY[${name}::text], (${project.setupReadiness}->${name}::text) || jsonb_build_object(
            'state', ${operationID ? "running" : "ready"}::text,
            'result', ${operationID ? JSON.stringify({ operationId: operationID }) : null}::jsonb,
            'error', NULL,
            'completedAt', ${operationID ? expression`NULL` : expression`now()::text`},
            'updatedAt', now()::text
          ))`,
        })
        .where(
          and(
            eq(project.id, projectID),
            expression`${project.setupReadiness}->${name}::text->'payload'->>'commandId' = ${claim.commandID}`,
            expression`${project.setupReadiness}->${name}::text->>'state' = 'running'`,
          ),
        );
    } catch {
      await db
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(${project.setupReadiness}, ARRAY[${name}::text], (${project.setupReadiness}->${name}::text) || jsonb_build_object(
            'state', 'failed',
            'error', ${failure}::text,
            'completedAt', now()::text,
            'updatedAt', now()::text
          ))`,
        })
        .where(
          and(
            eq(project.id, projectID),
            expression`${project.setupReadiness}->${name}::text->'payload'->>'commandId' = ${claim.commandID}`,
            expression`${project.setupReadiness}->${name}::text->>'state' = 'running'`,
          ),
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
    // Coordination must not consume the pool used by the tasks it protects.
    await withTryAdvisoryLock(input.database, `project-readiness:${projectID}`, async () => {
      await seed(projectID, userID);
      // Owning this lock proves there is no live coordinator in another process.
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
    });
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
    await status(projectID, userID);
    await db
      .update(project)
      .set({
        setupReadiness: expression`jsonb_set(${project.setupReadiness}, ARRAY[${name}::text], (${project.setupReadiness}->${name}::text) || jsonb_build_object(
          'state', 'pending',
          'error', NULL,
          'result', NULL,
          'completedAt', NULL,
          'updatedAt', now()::text
        ))`,
      })
      .where(
        and(
          eq(project.id, projectID),
          expression`${project.setupReadiness}->${name}::text->>'state' = 'failed'`,
        ),
      );
    await start(projectID, userID, starter, false, name === "wiki");
  }
  async function recover() {
    if (stopping) return;
    const repoIntent = alias(operation, "repo_intent");
    const projects = await db
      .select({
        id: project.id,
        userID: expression<string>`COALESCE(${repoIntent.createdBy},${project.createdBy})`,
        starter: expression<boolean>`COALESCE((${repoIntent.payload}->>'kind')='starter',false)`,
      })
      .from(project)
      .leftJoin(
        repoIntent,
        and(
          eq(repoIntent.kind, "projects.repository_intent"),
          eq(repoIntent.scopeType, "project"),
          eq(
            repoIntent.idempotencyKey,
            expression<string>`'projects.repository_intent:' || ${project.id}::text`,
          ),
        ),
      )
      .where(
        or(
          eq(repoIntent.state, "committed"),
          and(isNull(repoIntent.id), expression`${project.setupReadiness} <> '{}'::jsonb`),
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
