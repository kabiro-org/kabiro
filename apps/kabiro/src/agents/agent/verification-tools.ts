import { and, eq, isNotNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { project, ticket, verification } from "#db/schema";
import {
  type BuildBrowserResult,
  verificationToolCallInput,
  verificationToolCatalogue,
} from "#domain/agent-execution";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { observeCandidateChecks } from "../../coding/delivery/state";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";

export function createVerificationTools(
  database: ReturnType<typeof createDatabase>,
  forge?: ReturnType<typeof createForgejoClient>,
) {
  return {
    async tools(turnID: string) {
      const run = activeRuns.get(turnID);
      if (run?.kind !== "repair" || !run.ticketId) return [];
      const [bound] = await database.db
        .select({ id: verification.id })
        .from(verification)
        .where(and(eq(verification.id, run.commandId), eq(verification.ticketId, run.ticketId)))
        .limit(1);
      return bound ? verificationToolCatalogue : [];
    },
    async call(turnID: string, raw: unknown): Promise<BuildBrowserResult> {
      const { arguments: args } = verificationToolCallInput.parse(raw);
      const run = activeRuns.get(turnID);
      if (
        run?.kind !== "repair" ||
        !run.ticketId ||
        activeRuns.byChange(run.ticketId)?.id !== turnID
      )
        throw new CommandError(
          "forbidden",
          "Verification evidence no longer owns this correction.",
        );
      const [cur] = await database.db
        .select({
          id: verification.id,
          commit: verification.commitSha,
          actionRunID: verification.actionRunId,
          repository: project.repositoryUrl,
        })
        .from(verification)
        .innerJoin(ticket, eq(ticket.id, verification.ticketId))
        .innerJoin(project, eq(project.id, ticket.projectId))
        .where(
          and(
            eq(verification.id, run.commandId),
            eq(verification.ticketId, run.ticketId),
            isNotNull(verification.actionRunId),
          ),
        );
      if (!cur)
        throw new CommandError(
          "not-found",
          "No failed Verification is admitted for this correction.",
        );
      if (!forge) throw new CommandError("unavailable", "Forge client is not configured");
      const diagnosis = (
        await observeCandidateChecks(forge, cur.repository, {
          commitSHA: cur.commit,
          actionRunID: cur.actionRunID,
        })
      ).failure;
      if (
        cur.id !== args.verificationId ||
        !diagnosis?.jobs.some(
          (j) => j.id === args.jobId && j.attempt === args.attempt && j.step === args.step,
        )
      )
        throw new CommandError(
          "forbidden",
          "Read only the exact failed jobs admitted for this correction.",
        );
      const repo = forgeRepositoryFromURL(
        cur.repository,
        () => new CommandError("forbidden", "Verification repository changed."),
      );
      if (!forge) throw new CommandError("unavailable", "Forge client is not configured");
      const result = await forge
        .readVerificationLog(repo, {
          jobID: args.jobId,
          attempt: args.attempt,
          step: args.step,
          offset: args.offset,
        })
        .then((log) => ({ available: true, verificationId: cur.id, commit: cur.commit, ...log }))
        .catch(() => ({
          available: false,
          reason:
            "The exact failed-step log is unavailable or its attempt changed. No action was replayed.",
        }));
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  };
}
