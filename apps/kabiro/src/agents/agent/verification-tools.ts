import { and, eq, isNotNull, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change, project, verification } from "#db/schema";
import {
  type BuildBrowserResult,
  verificationDiagnosisInput,
  verificationToolCallInput,
  verificationToolCatalogue,
} from "#domain/agent-execution";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { CommandError } from "../../shared/command-error";

export function createVerificationTools(
  database: ReturnType<typeof createDatabase>,
  forge?: ReturnType<typeof createForgejoClient>,
) {
  return {
    async tools(turnID: string) {
      const [bound] = await database.db
        .select({ id: verification.id })
        .from(agentTurn)
        .innerJoin(
          verification,
          and(
            eq(verification.id, agentTurn.commandId),
            eq(verification.changeId, agentTurn.changeId),
          ),
        )
        .where(
          and(
            eq(agentTurn.id, turnID),
            eq(query<string>`${agentTurn.input}->>'kind'`, "change-repair"),
          ),
        );
      return bound ? verificationToolCatalogue : [];
    },
    async call(turnID: string, raw: unknown): Promise<BuildBrowserResult> {
      const { arguments: args } = verificationToolCallInput.parse(raw);
      const [active] = await database.db
        .select({
          commandId: agentTurn.commandId,
          changeId: agentTurn.changeId,
          kind: query<string>`${agentTurn.input}->>'kind'`,
        })
        .from(agentTurn)
        .innerJoin(change, eq(change.id, agentTurn.changeId))
        .where(and(eq(agentTurn.id, turnID), eq(change.sessionActiveTurnId, turnID)));
      if (active?.kind !== "change-repair" || !active.changeId)
        throw new CommandError(
          "forbidden",
          "Verification evidence no longer owns this correction.",
        );
      const [current] = await database.db
        .select({
          id: verification.id,
          commit: verification.commitSha,
          runID: verification.actionRunId,
          diagnosis: query<unknown>`NULLIF(${verification.meta}->'diagnosis', 'null'::jsonb)`,
          repository: project.repositoryUrl,
        })
        .from(verification)
        .innerJoin(change, eq(change.id, verification.changeId))
        .innerJoin(project, eq(project.id, change.projectId))
        .where(
          and(
            eq(verification.id, active.commandId),
            eq(verification.changeId, active.changeId),
            eq(verification.state, "failed"),
            isNotNull(verification.actionRunId),
          ),
        );
      if (!current)
        throw new CommandError(
          "not-found",
          "No failed Verification is admitted for this correction.",
        );
      const diagnosis = verificationDiagnosisInput.parse(current.diagnosis);
      if (
        current.id !== args.verificationId ||
        !diagnosis.jobs.some(
          (j) => j.id === args.jobId && j.attempt === args.attempt && j.step === args.step,
        )
      )
        throw new CommandError(
          "forbidden",
          "Read only the exact failed jobs admitted for this correction.",
        );
      const repository = forgeRepositoryFromURL(
        current.repository,
        () => new CommandError("forbidden", "Verification repository changed."),
      );
      if (!forge) throw new CommandError("unavailable", "Forge client is not configured");
      let result: unknown;
      try {
        result = {
          available: true,
          verificationId: current.id,
          commit: current.commit,
          ...(await forge.readVerificationLog(repository, {
            runID: Number(current.runID),
            commit: current.commit,
            jobID: args.jobId,
            attempt: args.attempt,
            step: args.step,
            offset: args.offset,
          })),
        };
      } catch {
        result = {
          available: false,
          reason:
            "The exact failed-step log is unavailable or its attempt changed. No action was replayed.",
        };
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  };
}
