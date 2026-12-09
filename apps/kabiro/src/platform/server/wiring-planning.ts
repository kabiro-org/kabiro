import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { operation, project as projectTable } from "#db/schema";
import { getKabiroMastraRuntime } from "../../agents/mastra/api";
import { nativeAgentPolicy, nativeStepGuard } from "../../agents/models/execution-policy";
import { modelProviderOptions, nativeModel } from "../../agents/models/native";
import { readableCodePath } from "../../planning/knowledge/code-read";
import { createKnowledgeController } from "../../planning/knowledge/controller";
import { kabiroForgeSource } from "../../planning/knowledge/forge-source";
import { createWikiSourceUpdates } from "../../planning/knowledge/source-updates";
import { createProjectIn } from "../../planning/projects/creation";
import { createProjectService } from "../../planning/projects/service";
import { createImportSecrets, createProjectSetupController } from "../setup/controller";
import { createSetupInspection } from "../setup/inspection";
import { inspectConfiguration, type SetupInspectionModelRuntime } from "../setup/inspection-agent";
import { createSetupReadiness } from "../setup/readiness";
import type { ServerConfig } from "./config";
import { reportFailure } from "./failure-log";
import type { WiringHooks } from "./wiring-hooks";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

type Database = ReturnType<typeof createDatabase>;

/**
 * Wires the project knowledge / wiki controller.
 */
export function wireKnowledge({
  config,
  database,
  platform,
}: {
  config: ServerConfig;
  database: Database;
  platform: PlatformSubsystem;
}) {
  return createKnowledgeController(database, platform.forgeClient, undefined, {
    access: platform.accessController,
    forgeOrigin: {
      apiURL: config.forge.apiURL,
      publicURL: config.forge.publicOrigin,
      owner: config.forge.owner,
    },
  });
}

/**
 * Wires wiki source updates, project setup readiness/inspection/creation,
 * project registration hooks, and startup recovery for project lifecycle flows.
 */
export async function wireProjectLifecycle({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  hooks,
  knowledgeController,
  hookEvents,
  onRepositoryEvent,
  resolvePlanningModelRefIn,
  resolvePlanningConnection,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  hooks: WiringHooks;
  knowledgeController: ReturnType<typeof createKnowledgeController>;
  hookEvents: NonNullable<Parameters<typeof createWikiSourceUpdates>[0]["hookEvents"]>;
  onRepositoryEvent: NonNullable<
    Parameters<typeof createWikiSourceUpdates>[0]["onRepositoryEvent"]
  >;
  resolvePlanningModelRefIn: Parameters<typeof createSetupInspection>[0]["model"];
  resolvePlanningConnection: (
    reference: Parameters<Parameters<typeof createSetupInspection>[0]["connection"]>[0],
  ) =>
    | Awaited<ReturnType<Parameters<typeof createSetupInspection>[0]["connection"]>>
    | ReturnType<Parameters<typeof createSetupInspection>[0]["connection"]>;
}) {
  const {
    apiURL: forgeAPIURL,
    owner: forgeOwner,
    transportOrigin: forgeTransportOrigin,
    publicOrigin: forgePublicOrigin,
  } = config.forge;
  const { accessController, forgeClient, environmentController } = platform;
  const { runtimeController } = runtime;

  const wikiSourceUpdates = createWikiSourceUpdates({
    database,
    forge: forgeClient,
    apiURL: forgeAPIURL,
    publicURL: forgePublicOrigin,
    owner: forgeOwner,
    receiverURL: config.wiki.receiverURL,
    signingKey: config.wiki.webhookSecret ?? runtimeSecret,
    reconcile: (projectID) => knowledgeController.reconcile(projectID),
    hookEvents,
    onRepositoryEvent,
  });

  const setupReadiness = createSetupReadiness({
    database,
    environments: environmentController,
    signingKey: runtimeSecret,
    access: accessController,
    requiredVariables: async (projectID) => {
      const [project] = await database.db
        .select({ slug: projectTable.slug, configuration: projectTable.actorTemplatePath })
        .from(projectTable)
        .where(eq(projectTable.id, projectID));
      if (!project) throw new Error("Project not found");
      const repository = { owner: forgeOwner, name: project.slug };
      const head = await forgeClient.getDefaultBranch(repository);
      const { readRequiredEnvironmentVariables } = await import("../setup/configuration");
      return readRequiredEnvironmentVariables(project.configuration, (path) =>
        forgeClient.getFile(repository, path, head.headSha),
      );
    },
    protection: async (projectID) => {
      const [project] = await database.db
        .select({ slug: projectTable.slug, branch: projectTable.defaultBranch })
        .from(projectTable)
        .where(eq(projectTable.id, projectID));
      if (!project) throw new Error("Project not found");
      await forgeClient.ensureDefaultBranchProtection(
        { owner: forgeOwner, name: project.slug },
        project.branch,
      );
      await forgeClient.protectSetupWorkflow(
        { owner: forgeOwner, name: project.slug },
        project.branch,
      );
    },
    hook: async (projectID) => {
      await wikiSourceUpdates.ensure(projectID);
      const [hook] = await database.db
        .select({ state: operation.state })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "knowledge.source_update"),
            eq(operation.scopeType, "project"),
            eq(operation.idempotencyKey, `knowledge.source_update:${projectID}`),
          ),
        );
      if (hook?.state !== "ready") throw new Error("Repository hook needs retry");
    },
    wiki: async (projectID, userID, automatic) => {
      const generation = await knowledgeController.generate(projectID, userID, automatic);
      if (!generation) throw new Error("Wiki generation was not admitted");
      return z.uuid().parse(generation["id"]);
    },
    preview: async (projectID, userID) => {
      const attempt = await runtimeController.ensureStaging(projectID, userID);
      if (!attempt) throw new Error("Main-Preview was not admitted");
      return attempt.id;
    },
  });

  const setupInspectionRuntime: SetupInspectionModelRuntime = {
    createHost: (agents) => getKabiroMastraRuntime().createHost(agents),
    nativeModel,
    modelProviderOptions,
    nativeAgentPolicy,
    nativeStepGuard,
  };

  const setupInspection = createSetupInspection({
    database,
    forge: forgeClient,
    forgeURL: forgeAPIURL,
    forgePublicURL: forgePublicOrigin,
    forgeOwner,
    isReadableCodePath: readableCodePath,
    resolveForgeSource: kabiroForgeSource,
    access: accessController,
    model: resolvePlanningModelRefIn,
    connection: async (reference) => resolvePlanningConnection(reference),
    generate: (input) => inspectConfiguration({ ...input, runtime: setupInspectionRuntime }),
    ready: async (projectID, userID) => {
      const now = new Date().toISOString();
      const freshEntry = {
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
      await database.db
        .update(projectTable)
        .set({
          setupReadiness: sql`jsonb_set(
            ${projectTable.setupReadiness},
            '{configuration}',
            CASE
              WHEN (${projectTable.setupReadiness}->'configuration') IS NOT NULL
              THEN (${projectTable.setupReadiness}->'configuration') || jsonb_build_object(
                'state', 'ready',
                'error', NULL,
                'completedAt', COALESCE(${projectTable.setupReadiness}->'configuration'->>'completedAt', now()::text),
                'updatedAt', now()::text
              )
              ELSE ${JSON.stringify(freshEntry)}::jsonb
            END
          )`,
        })
        .where(eq(projectTable.id, projectID));
      void setupReadiness
        .start(projectID, userID, false)
        .catch(reportFailure("Confirmed Project preparation needs attention"));
    },
  });

  hooks.registerProjectRegistered(async (projectID, userID, recovering) => {
    await setupReadiness.start(projectID, userID, false, recovering);
    await setupInspection.start(projectID, userID, projectID);
  });

  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner,
    forgeOrigin: forgeTransportOrigin,
    secrets: createImportSecrets(),
    signingKey: runtimeSecret,
    importOrigins: config.gitImportOrigins,
    access: accessController,
    createProjectIn,
    onCreated: async (projectID, userID) => {
      // Configuration confirmation owns runtime readiness. Creation itself keeps
      // planning available without starting arbitrary imported Project code.
      const [intent] = await database.db
        .select({ kind: sql<string>`${operation.payload}->>'kind'` })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "projects.repository_intent"),
            eq(operation.scopeType, "project"),
            eq(operation.idempotencyKey, `projects.repository_intent:${projectID}`),
          ),
        );
      void setupReadiness
        .start(projectID, userID, intent?.kind === "starter")
        .catch(reportFailure("Project preparation needs attention"));
      if (intent?.kind === "import")
        void setupInspection
          .start(projectID, userID, projectID)
          .catch(reportFailure("Project configuration inspection needs attention"));
    },
  });

  const projectService = createProjectService({
    database,
    localRepositoryOrigin: forgeTransportOrigin,
    publicRepositoryOrigin: forgePublicOrigin,
    readDefaultBranch: async (repository) => (await forgeClient.getDefaultBranch(repository)).name,
    onRegistered: (projectID, userID, recovering) =>
      hooks.onProjectRegistered(projectID, userID, recovering),
    forgeOwner,
  });

  await Promise.all([
    setupInspection.recover().catch(reportFailure("Project inspection recovery is unavailable")),
    projectSetup.recover().catch(reportFailure("Project setup recovery is unavailable")),
    setupReadiness.recover().catch(reportFailure("Project preparation recovery is unavailable")),
    projectService.recover().catch(reportFailure("Registered Project recovery is unavailable")),
  ]);

  return {
    wikiSourceUpdates,
    setupReadiness,
    setupInspection,
    projectSetup,
    projectService,
  };
}
