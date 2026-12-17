import { createHmac } from "node:crypto";
import { and, eq, sql as expression } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { type ProjectSetupReadinessEntry, project, runtimeAttempt } from "#db/schema";
import type { SetupTask } from "#domain/project";
import type { createEnvironmentController } from "../../coding/environments/api";
import { plainErrorMessage } from "../../shared/command-error";
import { createAccessController } from "../access/api";
import { projectAuthorityIn } from "../access/authority";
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

const readGeneration = (
  state: Record<string, unknown> | undefined,
): GenerationSummary | undefined => {
  const current = state?.["generation"];
  return current && typeof current === "object" && !Array.isArray(current)
    ? (current as GenerationSummary)
    : undefined;
};

const opIdOf = (entry: ProjectSetupReadinessEntry | undefined) =>
  typeof entry?.result?.["operationId"] === "string" ? entry.result["operationId"] : null;

const makeEntry = (
  task: SetupTask,
  userID: string,
  state: ProjectSetupReadinessEntry["state"],
  now = new Date().toISOString(),
): ProjectSetupReadinessEntry => ({
  id: crypto.randomUUID(),
  state,
  payload: { task, commandId: crypto.randomUUID() },
  result: null,
  error: null,
  createdBy: userID,
  createdAt: now,
  updatedAt: now,
  completedAt: state === "ready" || state === "failed" ? now : null,
});

const transitionEntry = (
  entry: ProjectSetupReadinessEntry,
  state: ProjectSetupReadinessEntry["state"],
  opts?: { operationId?: string | null; error?: string | null },
): ProjectSetupReadinessEntry => {
  const now = new Date().toISOString();
  return {
    ...entry,
    state,
    result:
      opts?.operationId === undefined
        ? entry.result
        : opts.operationId
          ? { operationId: opts.operationId }
          : null,
    error: opts?.error ?? null,
    completedAt: state === "ready" || state === "failed" ? now : null,
    updatedAt: now,
  };
};

function observeEntry(
  taskName: SetupTask,
  entry: ProjectSetupReadinessEntry,
  generation: GenerationSummary | undefined,
  previewState: string | undefined,
) {
  const operationID = opIdOf(entry);
  let { state, error: failure = null } = entry;
  if (taskName === "wiki" && entry.state === "running" && operationID) {
    const gen = generation?.id === operationID ? generation : undefined;
    if (gen?.state === "succeeded") [state, failure] = ["ready", null];
    else if (gen?.state === "failed") [state, failure] = ["failed", "Wiki generation needs retry."];
  } else if (taskName === "main-preview" && entry.state === "running" && previewState) {
    if (previewState === "ready") [state, failure] = ["ready", null];
    else if (previewState === "failed" || previewState === "stopped")
      [state, failure] = ["failed", "Main-Preview startup needs retry."];
  }
  return {
    task: taskName,
    state,
    commandID: typeof entry.payload?.["commandId"] === "string" ? entry.payload["commandId"] : "",
    operationID,
    failure,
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
  const active = new Map<string, Promise<void>>();
  let stopping = false;

  const notifyLifecycle = (
    projectID: string,
    runner: Parameters<typeof notifyInvalidation>[0] = db,
  ) => notifyInvalidation(runner, { projectId: projectID, scope: "lifecycle" });

  const readReadiness = async (
    projectID: string,
    runner: Pick<typeof db, "select"> = db,
  ): Promise<ReadinessMap | undefined> => {
    const [row] = await runner
      .select({ setupReadiness: project.setupReadiness })
      .from(project)
      .where(eq(project.id, projectID));
    return row ? { ...(row.setupReadiness ?? {}) } : undefined;
  };

  async function seedTasks(projectID: string, userID: string): Promise<ReadinessMap> {
    return sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const current = await readReadiness(projectID, tx);
      if (!current) return {};
      const now = new Date().toISOString();
      let changed = false;
      for (const taskName of TASK_ORDER) {
        if (!(taskName in current)) {
          current[taskName] = makeEntry(taskName, userID, "pending", now);
          changed = true;
        }
      }
      if (!changed) return current;
      await tx
        .update(project)
        .set({
          setupReadiness: expression`COALESCE(${project.setupReadiness}, '{}'::jsonb) || ${JSON.stringify(current)}::text::jsonb`,
        })
        .where(eq(project.id, projectID));
      await notifyLifecycle(projectID, transaction);
      return current;
    });
  }

  async function mutateKey<T>(
    projectID: string,
    name: SetupTask,
    transform: (
      existing: ProjectSetupReadinessEntry | undefined,
    ) => { next: ProjectSetupReadinessEntry; result: T } | null,
  ): Promise<T | undefined> {
    return sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const current = await readReadiness(projectID, tx);
      if (!current) return undefined;
      const existing = current[name];
      const planned = transform(existing);
      if (!planned) return undefined;
      const stateGuard = existing
        ? expression`(${project.setupReadiness}->${name}->>'state') = ${existing.state}`
        : expression`NOT (COALESCE(${project.setupReadiness}, '{}'::jsonb) ? ${name})`;
      const [saved] = await tx
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(COALESCE(${project.setupReadiness}, '{}'::jsonb), ARRAY[${name}::text], ${JSON.stringify(planned.next)}::text::jsonb, true)`,
        })
        .where(and(eq(project.id, projectID), stateGuard))
        .returning({ id: project.id });
      if (!saved) return undefined;
      await notifyLifecycle(projectID, transaction);
      return planned.result;
    });
  }

  async function status(projectID: string, userID: string) {
    await access.requireProject(userID, projectID);
    const [row] = await db
      .select({ setupReadiness: project.setupReadiness, knowledgeState: project.knowledgeState })
      .from(project)
      .where(eq(project.id, projectID));
    const readiness = row?.setupReadiness ?? {};
    const previewEntry = readiness["main-preview"];
    const previewOpID = previewEntry?.state === "running" ? opIdOf(previewEntry) : null;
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
    const generation = readGeneration(row?.knowledgeState);
    return TASK_ORDER.flatMap((taskName) => {
      const entry = readiness[taskName];
      return entry ? [observeEntry(taskName, entry, generation, attempt?.state)] : [];
    });
  }

  async function runStep(
    projectID: string,
    userID: string,
    name: SetupTask,
    work: (commandID: string) => Promise<unknown>,
    failure = "This step needs attention. Other work stays available.",
  ) {
    const commandID = await mutateKey(projectID, name, (existing) => {
      if (existing?.state !== "pending") return null;
      const claimed =
        typeof existing.payload?.["commandId"] === "string"
          ? existing.payload["commandId"]
          : crypto.randomUUID();
      return { result: claimed, next: transitionEntry(existing, "running", { operationId: null }) };
    });
    if (!commandID) return;

    try {
      const outcome = await work(commandID);
      const opID = typeof outcome === "string" ? outcome : null;
      await mutateKey(projectID, name, (entry) =>
        entry?.state === "running"
          ? {
              result: true,
              next: transitionEntry(entry, opID ? "running" : "ready", { operationId: opID }),
            }
          : null,
      );
    } catch (cause) {
      logFailure("Project readiness step failed", cause, {
        projectId: projectID,
        userId: userID,
        component: "setup.readiness",
        task: name,
      });
      const rawDetail = cause instanceof Error ? plainErrorMessage(cause.message).trim() : "";
      const detail =
        rawDetail && rawDetail !== failure ? `${failure} (${rawDetail.slice(0, 180)})` : failure;
      await mutateKey(projectID, name, (entry) =>
        entry?.state === "running"
          ? { result: true, next: transitionEntry(entry, "failed", { error: detail }) }
          : null,
      );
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
    await runStep(
      projectID,
      userID,
      name,
      async (commandID) => {
        if (!starter) {
          await validateTemplate();
          await input.environments.get(projectID, userID, environment);
          return;
        }
        if ((await input.environments.get(projectID, userID, environment)).version > 0) return;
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
            {
              name: "BETTER_AUTH_SECRET",
              value: derive("auth"),
              runtime: true,
              verification: true,
            },
          ],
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
      await access.requireProject(userID, projectID, true);
      const seeded = await seedTasks(projectID, userID);

      if (starter && seeded["configuration"]?.state === "pending") {
        await runStep(projectID, userID, "configuration", async () => {});
      }

      const configured = (await readReadiness(projectID))?.["configuration"]?.state === "ready";
      let templateValidation: Promise<void> | undefined;
      const validateTemplate = () => {
        if (!input.validateActorTemplate) return Promise.resolve();
        templateValidation ??= input.validateActorTemplate(projectID);
        return templateValidation;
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
            if ((await readReadiness(projectID))?.["preview-secrets"]?.state === "ready") {
              await runStep(projectID, userID, "main-preview", () =>
                input.preview(projectID, userID),
              );
            }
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
    await access.requireProject(userID, projectID, true);
    const observed = (await status(projectID, userID)).find((r) => r.task === name);
    await mutateKey(projectID, name, (entry) => {
      if (!entry) return null;
      const canReset =
        entry.state === "failed" ||
        (observed?.state === "failed" &&
          entry.state === "running" &&
          opIdOf(entry) === observed.operationID);
      return canReset
        ? { result: true, next: transitionEntry(entry, "pending", { operationId: null }) }
        : null;
    });
    await ensureProjectReady(projectID, userID, starter, name === "wiki");
  }

  async function markConfigurationReady(projectID: string, userID: string) {
    await mutateKey(projectID, "configuration", (existing) => ({
      result: true,
      next: existing
        ? transitionEntry(existing, "ready")
        : makeEntry("configuration", userID, "ready"),
    }));
    await ensureProjectReady(projectID, userID, false);
  }

  async function observeWikiRetry(projectID: string, userID: string, generationID: string) {
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      await projectAuthorityIn(transaction, userID, projectID);
      const [row] = await tx
        .select({ setupReadiness: project.setupReadiness, knowledgeState: project.knowledgeState })
        .from(project)
        .where(eq(project.id, projectID));
      const wikiEntry = row?.setupReadiness?.["wiki"];
      const currentGen = readGeneration(row?.knowledgeState);
      const gen = currentGen?.id === generationID ? currentGen : undefined;
      if (!wikiEntry || !gen?.id || wikiEntry.state === "ready") return;
      const state =
        gen.state === "succeeded" ? "ready" : gen.state === "failed" ? "failed" : "running";
      const nextEntry = transitionEntry(wikiEntry, state, {
        operationId: gen.id,
        error: gen.state === "failed" ? "Wiki generation needs retry." : null,
      });
      const [updated] = await tx
        .update(project)
        .set({
          setupReadiness: expression`jsonb_set(COALESCE(${project.setupReadiness}, '{}'::jsonb), ARRAY['wiki'], ${JSON.stringify(nextEntry)}::text::jsonb, true)`,
        })
        .where(
          and(
            eq(project.id, projectID),
            expression`(${project.setupReadiness}->'wiki') = ${JSON.stringify(wikiEntry)}::text::jsonb`,
            expression`${project.knowledgeState}->'generation'->>'id' = ${generationID}`,
            expression`${project.knowledgeState}->'generation'->>'state' = ${gen.state}`,
          ),
        )
        .returning({ id: project.id });
      if (updated) await notifyLifecycle(projectID, transaction);
    });
  }

  async function close() {
    stopping = true;
    await Promise.allSettled([...active.values()]);
  }

  return {
    status,
    ensureProjectReady,
    start: ensureProjectReady,
    retry,
    markConfigurationReady,
    observeWikiRetry,
    close,
  };
}
