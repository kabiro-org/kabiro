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
import { CommandError } from "../../shared/command-error";
import {
  boundForgeRepositoryFromURL,
  createEnvForgeClient,
  forgeRepositoryFromURL,
  readForgeEnvBinding,
} from "./candidate-review-tools";

export function createVerificationTools(
  database: ReturnType<typeof createDatabase>,
  forgeOverride?: ReturnType<typeof createForgejoClient>,
) {
  const binding = readForgeEnvBinding();
  const forge = forgeOverride ?? createEnvForgeClient(binding);
  async function scope(turnID: string) {
    const [active] = await database.db
      .select({
        commandId: agentTurn.commandId,
        changeId: agentTurn.changeId,
        kind: query<string>`${agentTurn.input}->>'kind'`,
      })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.id, turnID),
          eq(change.sessionActiveTurnId, turnID),
          eq(change.sessionStopPending, false),
        ),
      );
    if (!active || active.kind !== "change-repair" || !active.changeId)
      throw new CommandError("forbidden", "Verification evidence no longer owns this correction.");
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
    return current;
  }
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
    async call(turnID: string, _token: string, raw: unknown): Promise<BuildBrowserResult> {
      const { arguments: args } = verificationToolCallInput.parse(raw);
      const current = await scope(turnID);
      const diagnosis = verificationDiagnosisInput.parse(current.diagnosis);
      if (
        current.id !== args.verificationId ||
        !diagnosis.jobs.some(
          (job) => job.id === args.jobId && job.attempt === args.attempt && job.step === args.step,
        )
      )
        throw new CommandError(
          "forbidden",
          "Read only the exact failed jobs admitted for this correction.",
        );
      const invalidRepo = () => new CommandError("forbidden", "Verification repository changed.");
      const repository = forgeOverride
        ? forgeRepositoryFromURL(current.repository, invalidRepo)
        : boundForgeRepositoryFromURL(current.repository, binding, invalidRepo);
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
