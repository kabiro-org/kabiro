import { sql as expression } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { project } from "#db/schema";
import { validateWikiGeneration } from "#domain/knowledge";
import { projectAuthorityIn } from "../../platform/access/authority";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import type { generateWiki } from "./generation-agent";
import { wikiGenerationFailureMessage } from "./generation-failure";
import type { WikiGenerationInput } from "./generation-prompts";
import {
  completedPublications,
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
  readProjectKnowledgeState,
} from "./repository-source";

export type WikiGenerationDeps = {
  database: KnowledgeDatabase;
  repository: KnowledgeRepository;
  models: ModelSettingsController;
  generationAgent: (input: WikiGenerationInput) => ReturnType<typeof generateWiki>;
  signal: AbortSignal;
};

export async function executeWikiGeneration(deps: WikiGenerationDeps, generationID: string) {
  const { database, repository, models, generationAgent, signal } = deps;
  const attemptId = crypto.randomUUID();
  let failureMessage = "Wiki model is unavailable. Check Project settings and retry.";
  let claimedProjectID: string | undefined;
  try {
    const initialProgress = {
      phase: "planning",
      topicsTotal: 0,
      topicsDone: 0,
      currentTopic: null,
    };
    const [owner] = await database.db
      .select({ id: project.id })
      .from(project)
      .where(
        expression`EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(${project.knowledgeState}->'generations', '[]'::jsonb)) AS gen
          WHERE gen->>'id' = ${generationID} AND gen->>'state' IN ('pending', 'running')
        )`,
      )
      .limit(1);
    if (!owner) return;
    claimedProjectID = owner.id;
    const generation = await mutateProjectKnowledgeState(database, owner.id, (state) => {
      const target = state.generations.find(
        (entry) =>
          entry.id === generationID && (entry.state === "pending" || entry.state === "running"),
      );
      if (!target) return { skip: true, result: undefined };
      const now = new Date().toISOString();
      return {
        state: {
          ...state,
          generations: state.generations.map((entry) =>
            entry.id === generationID
              ? {
                  ...entry,
                  state: "running" as const,
                  failure: null,
                  attemptId,
                  progress: initialProgress,
                  updatedAt: now,
                }
              : entry,
          ),
        },
        result: {
          projectID: owner.id,
          commitSha: target.sourceCommitSha,
          userID: target.createdBy,
          modelId: target.modelId,
        },
      };
    });
    if (!generation) return;
    const { modelId, connection } = await resolveGenerationConnection(
      database,
      models,
      generationID,
      attemptId,
      generation,
    );
    const authorize = async () => {
      signal.throwIfAborted();
      await database.client.begin(async (sql) => {
        await projectAuthorityIn(sql, generation.userID, generation.projectID);
        const state = await readProjectKnowledgeState(
          drizzleTransaction(sql),
          generation.projectID,
        );
        const current = state.generations.find(
          (entry) =>
            entry.id === generationID && entry.attemptId === attemptId && entry.state === "running",
        );
        if (!current) throw new CommandError("conflict", "Wiki execution authority changed.");
      });
    };
    const recordProgress = async (progress: unknown) => {
      // Progress is advisory; a lost write must never fail checked generation.
      try {
        await mutateProjectKnowledgeState(database, generation.projectID, (state) => {
          const matched = state.generations.some(
            (entry) =>
              entry.id === generationID &&
              entry.attemptId === attemptId &&
              entry.state === "running",
          );
          if (!matched) return { skip: true, result: undefined };
          const now = new Date().toISOString();
          return {
            state: {
              ...state,
              generations: state.generations.map((entry) =>
                entry.id === generationID &&
                entry.attemptId === attemptId &&
                entry.state === "running"
                  ? {
                      ...entry,
                      progress:
                        progress && typeof progress === "object" && !Array.isArray(progress)
                          ? (progress as Record<string, unknown>)
                          : null,
                      updatedAt: now,
                    }
                  : entry,
              ),
            },
            result: undefined,
          };
        });
      } catch {
        console.error("[kabiro] Wiki progress could not be recorded");
      }
    };
    for (let retry = 0; retry < 3; retry++) {
      signal.throwIfAborted();
      failureMessage =
        "Wiki source could not be read at this revision. Saved pages are retained; retry the update.";
      const pages = await wikiPublicationSnapshotsIn(database.db, generation.projectID);
      // Generated baselines belong to publication, not model context or its input-size budget.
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
          authorize,
          progress: recordProgress,
          usageSink: (callID) =>
            recordedMastraUsage(database, {
              id: `wiki:${generationID}:${attemptId}:${callID}`,
              projectID: generation.projectID,
              userID: generation.userID,
              purpose: "wiki",
              provider: connection.provider ?? "openai",
              model: modelId,
            }),
          preparePublication: (output) => prepareWikiPublication(pages, output),
          publish: async (output) => {
            await authorize();
            validateWikiGeneration(output, pages, bundle.readPaths());
            await repository.verifyHead(
              bundle.project.repository,
              generation.commitSha,
              "Source head changed",
            );
            // The workflow captures its read snapshot, not a later human draft.
            const published = await publishWikiPackage(database, {
              generationID,
              attemptID: attemptId,
              ...generation,
              pages,
              output,
              complete: false,
            });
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
        const published = await publishWikiPackage(database, {
          generationID,
          attemptID: attemptId,
          ...generation,
          pages,
          output,
          complete: true,
        });
        if (published) return;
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
    await mutateProjectKnowledgeState(database, claimedProjectID, (state) => {
      const matched = state.generations.some(
        (entry) =>
          entry.id === generationID &&
          entry.attemptId === attemptId &&
          (entry.state === "pending" || entry.state === "running"),
      );
      if (!matched) return { skip: true, result: undefined };
      const now = new Date().toISOString();
      return {
        state: {
          ...state,
          generations: state.generations.map((entry) =>
            entry.id === generationID &&
            entry.attemptId === attemptId &&
            (entry.state === "pending" || entry.state === "running")
              ? {
                  ...entry,
                  state: "failed" as const,
                  failure: failureMessage,
                  completedAt: now,
                  updatedAt: now,
                }
              : entry,
          ),
        },
        result: undefined,
      };
    });
  }
}
