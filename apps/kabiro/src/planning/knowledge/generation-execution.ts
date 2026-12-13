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

type GenerationPatch = Partial<{
  state: "pending" | "running" | "succeeded" | "failed";
  failure: string | null;
  attemptId: string | null;
  progress: Record<string, unknown> | null;
  completedAt: string | null;
}>;

function updateGenerationEntry<T = undefined>(
  database: KnowledgeDatabase,
  projectID: string,
  generationID: string,
  match: { states: readonly string[]; attemptId?: string },
  patch: (now: string) => GenerationPatch,
  extract?: (entry: { sourceCommitSha: string; createdBy: string; modelId: string | null }) => T,
) {
  return mutateProjectKnowledgeState(database, projectID, (state) => {
    const matches = (entry: (typeof state.generations)[number]) =>
      entry.id === generationID &&
      match.states.includes(entry.state) &&
      (match.attemptId === undefined || entry.attemptId === match.attemptId);
    const target = state.generations.find(matches);
    if (!target) return { skip: true, result: undefined as T };
    const now = new Date().toISOString();
    return {
      state: {
        ...state,
        generations: state.generations.map((entry) =>
          matches(entry) ? { ...entry, ...patch(now), updatedAt: now } : entry,
        ),
      },
      result: (extract ? extract(target) : undefined) as T,
    };
  });
}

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
    const generation = await updateGenerationEntry(
      database,
      owner.id,
      generationID,
      { states: ["pending", "running"] },
      () => ({ state: "running", failure: null, attemptId, progress: initialProgress }),
      (target) => ({
        projectID: owner.id,
        commitSha: target.sourceCommitSha,
        userID: target.createdBy,
        modelId: target.modelId,
      }),
    );
    if (!generation) return;
    const { modelId, connection } = await resolveGenerationConnection(
      database,
      models,
      generationID,
      attemptId,
      generation,
    );
    const AUTHORIZE_CACHE_MS = 2_500;
    const verifyAuthority = async () => {
      signal.throwIfAborted();
      await database.client.begin(async (sql) => {
        await projectAuthorityIn(sql, generation.userID, generation.projectID);
        const state = await readProjectKnowledgeState(
          drizzleTransaction(sql),
          generation.projectID,
        );
        const current = state.generations.find(
          (e) => e.id === generationID && e.attemptId === attemptId && e.state === "running",
        );
        if (!current) throw new CommandError("conflict", "Wiki execution authority changed.");
      });
    };
    let authorizedUntil = 0;
    let pendingAuth: Promise<void> | undefined;
    const authorize = async () => {
      signal.throwIfAborted();
      if (Date.now() < authorizedUntil) return;
      if (!pendingAuth) {
        pendingAuth = verifyAuthority()
          .then(() => {
            authorizedUntil = Date.now() + AUTHORIZE_CACHE_MS;
          })
          .catch((cause) => {
            authorizedUntil = 0;
            throw cause;
          })
          .finally(() => {
            pendingAuth = undefined;
          });
      }
      await pendingAuth;
      signal.throwIfAborted();
    };
    const recordProgress = async (progress: unknown) => {
      try {
        await updateGenerationEntry(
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
      const pages = await wikiPublicationSnapshotsIn(database.db, generation.projectID);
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
          preparePublication: (out) => prepareWikiPublication(pages, out),
          publish: async (out) => {
            await verifyAuthority();
            validateWikiGeneration(out, pages, bundle.readPaths());
            await repository.verifyHead(
              bundle.project.repository,
              generation.commitSha,
              "Source head changed",
            );
            const published = await publishWikiPackage(database, {
              generationID,
              attemptID: attemptId,
              ...generation,
              pages,
              output: out,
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
    await updateGenerationEntry(
      database,
      claimedProjectID,
      generationID,
      { states: ["pending", "running"], attemptId },
      (now) => ({ state: "failed", failure: failureMessage, completedAt: now }),
    );
  }
}
