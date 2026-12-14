import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { project as projectTable } from "#db/schema";
import { createKnowledgeController } from "../../planning/knowledge/controller";
import { kabiroForgeSource } from "../../planning/knowledge/forge-source";
import { createWikiSourceUpdates } from "../../planning/knowledge/source-updates";
import { createProjectIn } from "../../planning/projects/creation";
import { createProjectService } from "../../planning/projects/service";
import { validateRepositoryActorTemplate } from "../setup/configuration";
import { createProjectSetupController } from "../setup/controller";
import { createSetupInspection } from "../setup/inspection";
import { createSetupReadiness } from "../setup/readiness";
import type { ServerConfig } from "./config";
import { reportFailure } from "./failure-log";
import type { WiringHooks } from "./wiring-hooks";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

type Database = ReturnType<typeof createDatabase>;

export const wireKnowledge = ({
  config,
  database,
  platform,
}: {
  config: ServerConfig;
  database: Database;
  platform: PlatformSubsystem;
}) =>
  createKnowledgeController(database, platform.forgeClient, undefined, {
    access: platform.accessController,
    forgeOrigin: {
      apiURL: config.forge.apiURL,
      publicURL: config.forge.publicOrigin,
      owner: config.forge.owner,
    },
  });

export async function wireProjectLifecycle({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  knowledgeController,
  hookEvents,
  onRepositoryEvent,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  hooks?: WiringHooks;
  knowledgeController: ReturnType<typeof createKnowledgeController>;
  hookEvents: NonNullable<Parameters<typeof createWikiSourceUpdates>[0]["hookEvents"]>;
  onRepositoryEvent: NonNullable<
    Parameters<typeof createWikiSourceUpdates>[0]["onRepositoryEvent"]
  >;
}) {
  const {
    apiURL: forgeAPIURL,
    owner: forgeOwner,
    transportOrigin: forgeTransportOrigin,
    publicOrigin: forgePublicOrigin,
  } = config.forge;
  const { accessController, forgeClient, environmentController } = platform;

  const wikiSourceUpdates = createWikiSourceUpdates({
    database,
    forge: forgeClient,
    apiURL: forgeAPIURL,
    publicURL: forgePublicOrigin,
    owner: forgeOwner,
    receiverURL: config.wiki.receiverURL,
    signingKey: config.wiki.webhookSecret ?? runtimeSecret,
    reconcile: (id) => knowledgeController.reconcile(id),
    hookEvents,
    onRepositoryEvent,
  });

  async function loadProject(projectID: string) {
    const [row] = await database.db
      .select({
        slug: projectTable.slug,
        configuration: projectTable.actorTemplatePath,
        branch: projectTable.defaultBranch,
        knowledgeState: projectTable.knowledgeState,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new Error("Project not found");
    return row;
  }

  const setupReadiness = createSetupReadiness({
    database,
    environments: environmentController,
    signingKey: runtimeSecret,
    access: accessController,
    validateActorTemplate: async (projectID) => {
      const p = await loadProject(projectID);
      const repo = { owner: forgeOwner, name: p.slug };
      const head = await forgeClient.getDefaultBranch(repo);
      await validateRepositoryActorTemplate(p.configuration, (path) =>
        forgeClient.getFile(repo, path, head.headSha),
      );
    },
    protection: async (projectID) => {
      const p = await loadProject(projectID);
      const repo = { owner: forgeOwner, name: p.slug };
      await forgeClient.ensureDefaultBranchProtection(repo, p.branch);
      await forgeClient.protectSetupWorkflow(repo, p.branch);
    },
    hook: async (projectID) => {
      await wikiSourceUpdates.ensure(projectID);
      const row = await loadProject(projectID);
      const current = row.knowledgeState?.["sourceUpdate"];
      const latest =
        current && typeof current === "object" && !Array.isArray(current)
          ? (current as { state?: string })
          : Array.isArray(row.knowledgeState?.["sourceUpdates"])
            ? (row.knowledgeState["sourceUpdates"] as Array<{ state?: string }>).at(-1)
            : undefined;
      if (latest?.state !== "ready") throw new Error("Repository hook needs retry");
    },
    wiki: async (projectID, userID, automatic) => {
      const gen = await knowledgeController.generate(projectID, userID, automatic);
      if (!gen) throw new Error("Wiki generation was not admitted");
      return z.uuid().parse(gen["id"]);
    },
    preview: async (projectID, userID) => {
      const attempt = await runtime.runtimeController.ensureStaging(projectID, userID);
      if (!attempt) throw new Error("Main-Preview was not admitted");
      return attempt.id;
    },
  });

  const setupInspection = createSetupInspection({
    database,
    forge: forgeClient,
    forgeURL: forgeAPIURL,
    forgePublicURL: forgePublicOrigin,
    forgeOwner,
    resolveForgeSource: kabiroForgeSource,
    access: accessController,
    ready: (pid, uid) => setupReadiness.markConfigurationReady(pid, uid),
  });

  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner,
    forgeOrigin: forgeTransportOrigin,
    importOrigins: config.gitImportOrigins,
    access: accessController,
    createProjectIn,
    onCreated: async (projectID, userID) => {
      const [intent] = await database.db
        .select({
          kind: sql<string | null>`${projectTable.setupState}->'repositoryIntent'->>'kind'`,
        })
        .from(projectTable)
        .where(eq(projectTable.id, projectID));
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
    readDefaultBranch: async (repo) => (await forgeClient.getDefaultBranch(repo)).name,
    onRegistered: async (projectID, userID, recovering) => {
      await setupReadiness.start(projectID, userID, false, recovering);
      await setupInspection.start(projectID, userID, projectID);
    },
    forgeOwner,
  });

  await projectService.recover().catch(reportFailure("Registered Project recovery is unavailable"));

  return { wikiSourceUpdates, setupReadiness, setupInspection, projectSetup, projectService };
}
