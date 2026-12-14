import { sql as expression } from "drizzle-orm";
import { project } from "#db/schema";
import { validateWikiGeneration, type WikiGenerationOutput } from "#domain/knowledge";
import { projectAuthorityIn } from "../../platform/access/authority";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { wikiGenerationFailureMessage } from "./generation-support";
import type { generateWiki, WikiGenerationInput } from "./generation-workflow";
import {
  completedPublications,
  type ModelConnectionsController,
  type ModelSettingsController,
  prepareWikiPublication,
  publishWikiPackage,
  resolveGenerationConnection,
  WikiPublicationConflict,
  wikiPublicationSnapshotsIn,
} from "./publication";
import {
  type KnowledgeDatabase,
  type KnowledgeRepository,
  mutateProjectKnowledgeState,
} from "./repository-source";

export type WikiGenerationDeps = {
  database: KnowledgeDatabase;
  repository: KnowledgeRepository;
  models: ModelSettingsController;
  modelConnections?: ModelConnectionsController;
  generationAgent: (input: WikiGenerationInput) => ReturnType<typeof generateWiki>;
  signal: AbortSignal;
};

type GenerationPatch = Partial<{
  state: "pending" | "running" | "succeeded" | "failed";
  failure: string | null;
  attemptId: string | null;
  progress: Record<string, unknown> | null;
  completedAt: string | null;
}>;

function updateCurrentGeneration<T = undefined>(
  database: KnowledgeDatabase,
  projectID: string,
  generationID: string,
  match: { states: readonly string[]; attemptId?: string },
  patch: (now: string) => GenerationPatch,
  extract?: (entry: {
    sourceCommitSha: string;
    createdBy: string;
    automatic?: boolean;
    modelId: string | null;
  }) => T,
) {
  return mutateProjectKnowledgeState(database, projectID, (state) => {
    const target = state.generation;
    if (
      !target ||
      target.id !== generationID ||
      !match.states.includes(target.state) ||
      (match.attemptId !== undefined && target.attemptId !== match.attemptId)
    )
      return { skip: true, result: undefined as T };
    const now = new Date().toISOString();
    return {
      state: { ...state, generation: { ...target, ...patch(now), updatedAt: now } },
      result: (extract ? extract(target) : undefined) as T,
    };
  });
}

export async function executeWikiGeneration(deps: WikiGenerationDeps, generationID: string) {
  const { database, repository, models, modelConnections, generationAgent, signal } = deps;
  const attemptId = crypto.randomUUID();
  let failureMessage = "Wiki model is unavailable. Check Project settings and retry.";
  let claimedProjectID: string | undefined;
  try {
    const [owner] = await database.db
      .select({ id: project.id })
      .from(project)
      .where(
        expression`${project.knowledgeState}->'generation'->>'id' = ${generationID} AND ${project.knowledgeState}->'generation'->>'state' IN ('pending', 'running')`,
      )
      .limit(1);
    if (!owner) return;
    claimedProjectID = owner.id;
    const generation = await updateCurrentGeneration(
      database,
      owner.id,
      generationID,
      { states: ["pending", "running"] },
      () => ({
        state: "running",
        failure: null,
        attemptId,
        progress: { phase: "planning", topicsTotal: 0, topicsDone: 0, currentTopic: null },
      }),
      (target) => ({
        projectID: owner.id,
        commitSha: target.sourceCommitSha,
        userID: target.createdBy,
        automatic: Boolean(target.automatic),
        modelId: target.modelId,
      }),
    );
    if (!generation) return;
    signal.throwIfAborted();
    await database.client.begin((sql) =>
      projectAuthorityIn(sql, generation.userID, generation.projectID),
    );
    const { modelId, connection } = await resolveGenerationConnection(
      database,
      models,
      generationID,
      attemptId,
      generation,
      modelConnections,
    );
    const decodedBodies = new Map<string, string>();
    const recordProgress = async (progress: unknown) => {
      try {
        await updateCurrentGeneration(
          database,
          generation.projectID,
          generationID,
          { states: ["running"], attemptId },
          () => ({
            progress:
              progress && typeof progress === "object" && !Array.isArray(progress)
                ? (progress as Record<string, unknown>)
                : null,
          }),
        );
      } catch {
        console.error("[kabiro] Wiki progress could not be recorded");
      }
    };
    for (let retry = 0; retry < 3; retry++) {
      signal.throwIfAborted();
      failureMessage =
        "Wiki source could not be read at this revision. Saved pages are retained; retry the update.";
      const pages = await wikiPublicationSnapshotsIn(
        database.db,
        generation.projectID,
        decodedBodies,
      );
      const pageContext = () => pages.map(({ generatedBody: _, ...page }) => page);
      const completedPageIDs = await completedPublications(
        database,
        generationID,
        attemptId,
        generation.projectID,
        generation.commitSha,
      );
      const bundle = await repository.sourceBundle(
        generation.projectID,
        generation.commitSha,
        pageContext(),
      );
      const publishPkg = (out: WikiGenerationOutput, complete: boolean) =>
        publishWikiPackage(database, {
          generationID,
          attemptID: attemptId,
          ...generation,
          pages,
          output: out,
          complete,
          decodedBodies,
        });
      failureMessage =
        "The Wiki model could not finish a supported update. Saved pages are retained; retry the update.";
      try {
        const output = await generationAgent({
          runId: `wiki:${generationID}:${attemptId}`,
          name: bundle.project.name,
          actorTemplatePath: bundle.project.actorTemplatePath,
          commit: generation.commitSha,
          modelId,
          connection,
          pages: pageContext(),
          completedPageIDs,
          inventory: bundle.candidates,
          changedPaths: bundle.changedPaths,
          sources: bundle.sources,
          readFiles: bundle.readFiles,
          signal,
          progress: recordProgress,
          usageSink: (callID) =>
            recordedMastraUsage(database, {
              id: `wiki:${generationID}:${attemptId}:${callID}`,
              projectID: generation.projectID,
              userID: generation.automatic ? null : generation.userID,
              purpose: "wiki",
              provider: connection.provider ?? "openai",
              model: modelId,
            }),
          preparePublication: (out) => prepareWikiPublication(pages, out),
          publish: async (out) => {
            signal.throwIfAborted();
            validateWikiGeneration(out, pages, bundle.readPaths());
            await repository.verifyHead(
              bundle.project.repository,
              generation.commitSha,
              "Source head changed",
            );
            const published = await publishPkg(out, false);
            if (!published)
              throw new WikiPublicationConflict("Wiki changed during checked publication");
            pages.splice(0, pages.length, ...published);
            return pageContext();
          },
        });
        validateWikiGeneration(output, pages, bundle.readPaths());
        failureMessage =
          "Wiki source changed during the update. Saved pages are retained; a fresh update will follow.";
        await repository.verifyHead(
          bundle.project.repository,
          generation.commitSha,
          "Default branch changed during Wiki update. A fresh update will follow.",
        );
        failureMessage =
          "The Wiki update could not be saved. Current pages are retained; retry the update.";
        if (await publishPkg(output, true)) return;
      } catch (cause) {
        if (!(cause instanceof WikiPublicationConflict)) throw cause;
      }
    }
    failureMessage =
      "Wiki changed repeatedly during the update. Saved content is retained; retry when edits settle.";
    throw new Error(failureMessage);
  } catch (cause) {
    failureMessage = wikiGenerationFailureMessage(cause, failureMessage);
    if (!claimedProjectID) return;
    await updateCurrentGeneration(
      database,
      claimedProjectID,
      generationID,
      { states: ["pending", "running"], attemptId },
      (now) => ({ state: "failed", failure: failureMessage, completedAt: now }),
    );
  }
}
