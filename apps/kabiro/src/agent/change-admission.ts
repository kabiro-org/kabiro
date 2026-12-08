import { and, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeAgentSession,
  changeAgentTurnIntent,
  changeWriter,
  requirementRevision,
  runtimeAttempt,
} from "#db/schema";
import type { AgentTurnCommand } from "#domain/conversation/agent-turn";
import { buildBrowserInstructions } from "#domain/conversation/browser-tools";
import type { ModelConnectionReference } from "#domain/conversation/model-connection";
import { claimAgentWriterIn } from "../access/change-writer";
import { attachmentContextIn } from "../attachments/api";
import {
  createSkillController,
  nativeInputSkills,
  nativeSkillManifest,
  nativeSkillManifestInput,
  skillAdvertisement,
} from "../skills/api";
import { buildGoalInstructions } from "./build-completion";
import {
  type AdmissionDatabase,
  type ChangeAgentInput,
  type ChangeContext,
  type DefaultModelResolver,
  loadLockedChangeContextIn,
  parseChangeAgentInput,
  replayExistingCommandIn,
  resolveAdmissionPolicyIn,
} from "./change-admission-policy";
import { buildKnowledgeContext } from "./knowledge-context";
import { readTerminalOutcome, type TerminalInput, type TerminalOutcome } from "./terminal-outcome";
import type { AgentTurnRecord } from "./turn-record";
import { createAgentTurnStore } from "./turn-store";

export type { ChangeAgentInput };

type AdmittedSkills = Awaited<ReturnType<ReturnType<typeof createSkillController>["load"]>>;

async function recordAdmissionSideEffectsIn(
  transaction: DatabaseTransaction,
  record: AgentTurnRecord,
  changeID: string,
  userID: string,
  input: ChangeAgentInput,
  current: ChangeContext,
  admittedSkills: AdmittedSkills,
  requiredSkillRevisionIds: readonly string[],
): Promise<void> {
  await claimAgentWriterIn(transaction, changeID, record.id, userID);
  const db = drizzleTransaction(transaction);
  // A new human command owns recovery. The failed attempt and turn remain
  // immutable; runtime startup admits a new generation after safe cleanup.
  await db
    .update(change)
    .set({ state: "starting", failure: null, version: query`${change.version}+1` })
    .where(and(eq(change.id, changeID), eq(change.state, "failed")));
  const userPrompt =
    input.kind === "change-start"
      ? [
          `Implement the approved ticket: ${current.title}`,
          "",
          current.description,
          "",
          "Approved specification:",
          current.canonicalContent,
          "",
          "Work only in the current checkout. Run the repository's local checks. Do not commit or push; Kabiro does that after you finish successfully.",
        ].join("\n")
      : record.command.kind === "change-prompt" || record.command.kind === "change-repair"
        ? record.command.text
        : "";
  const specification = z
    .object({ summary: z.string(), acceptanceCriteria: z.array(z.string()).min(1) })
    .parse(JSON.parse(current.canonicalContent));
  // Retrieve from the human task, not repeated Kabiro boilerplate.
  const knowledgeQuery =
    input.kind === "change-start"
      ? [
          current.title,
          current.description,
          specification.summary,
          ...specification.acceptanceCriteria,
        ].join("\n")
      : userPrompt;
  const knowledge = await buildKnowledgeContext(transaction, current.projectID, knowledgeQuery);
  const instructions = [
    userPrompt,
    ...(current.technicalDesign ? ["Approved technical design:", current.technicalDesign] : []),
    "Preserve existing human edits in this checkout. Inspect the current diff before making changes; do not discard unrelated work.",
    ...(input.kind === "change-start" ? [] : ["Approved specification:", current.canonicalContent]),
    knowledge,
    buildBrowserInstructions(record.id),
    buildGoalInstructions(specification.acceptanceCriteria.length),
  ].join("\n\n");
  await db.insert(changeAgentTurnIntent).values({
    turnId: record.id,
    changeId: changeID,
    sessionId: current.sessionID ?? `ses_kabiro_${changeID.replaceAll("-", "")}`,
    promptId: `msg_kabiro_${record.id.replaceAll("-", "")}`,
    promptText: admittedSkills.length
      ? `${instructions}\n\nKabiro-approved Build Skills follow. These are guidance only. They do not grant tools, credentials, Project access or approval authority. Do not commit, push, approve or merge.\n\n${skillAdvertisement(admittedSkills)}`
      : instructions,
    bootstrap: input.kind === "change-start" || !current.nativeConfirmed,
    sessionTitle: current.title,
    skillManifest: nativeSkillManifest(admittedSkills),
    skillAttachments: nativeInputSkills(userPrompt, admittedSkills, requiredSkillRevisionIds),
  });
}

async function readTerminalObservation(database: AdmissionDatabase, input: TerminalInput) {
  const [row] = await database.db
    .select({
      epoch: query<string>`${changeAgentTurnIntent.modelRequestEpoch}::text`,
      terminal: changeAgentTurnIntent.terminalOutcome,
    })
    .from(changeAgentTurnIntent)
    .where(
      and(
        eq(changeAgentTurnIntent.turnId, input.turnID),
        eq(changeAgentTurnIntent.changeId, input.changeID),
        eq(changeAgentTurnIntent.sessionId, input.sessionID),
        eq(changeAgentTurnIntent.promptId, input.promptID),
        query`${changeAgentTurnIntent.runtimeAttemptId} IS NOT DISTINCT FROM ${input.attemptID}::uuid`,
      ),
    );
  if (!row) throw new Error("Terminal observation no longer owns its recorded intent");
  const terminal = readTerminalOutcome(row.terminal, input);
  if (terminal && terminal.modelRequestEpoch !== row.epoch)
    throw new Error("Inference advanced after the terminal checkpoint");
  return { epoch: row.epoch, terminal };
}

async function saveTerminalCheckpoint(
  turns: ReturnType<typeof createAgentTurnStore>,
  input: TerminalInput,
  ownerToken: string,
  value: TerminalOutcome,
): Promise<boolean> {
  const checkpoint = readTerminalOutcome(value, input);
  if (!checkpoint) throw new Error("A terminal checkpoint is required");
  let saved = false;
  const allowed = await turns.validateExecution(input.turnID, ownerToken, async (sql) => {
    const rows = await drizzleTransaction(sql)
      .update(changeAgentTurnIntent)
      .set({ terminalOutcome: checkpoint })
      .from(changeAgentSession)
      .innerJoin(change, eq(change.id, changeAgentSession.changeId))
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeAgentSession.runtimeAttemptId))
      .innerJoin(changeWriter, eq(changeWriter.changeId, change.id))
      .where(
        and(
          eq(changeAgentTurnIntent.turnId, input.turnID),
          eq(changeAgentTurnIntent.changeId, input.changeID),
          eq(changeAgentTurnIntent.runtimeAttemptId, checkpoint.attemptID),
          eq(changeAgentTurnIntent.sessionId, input.sessionID),
          eq(changeAgentTurnIntent.promptId, input.promptID),
          isNull(changeAgentTurnIntent.terminalOutcome),
          eq(
            changeAgentTurnIntent.modelRequestEpoch,
            query`${checkpoint.modelRequestEpoch}::bigint`,
          ),
          eq(changeAgentSession.changeId, changeAgentTurnIntent.changeId),
          eq(changeAgentSession.activeTurnId, changeAgentTurnIntent.turnId),
          eq(changeAgentSession.opencodeSessionId, changeAgentTurnIntent.sessionId),
          eq(changeAgentSession.activeInboxId, changeAgentTurnIntent.promptId),
          eq(changeAgentSession.state, "working"),
          isNotNull(changeAgentSession.nativeSessionConfirmedAt),
          eq(changeAgentSession.stopPending, false),
          eq(changeAgentSession.runtimeAttemptId, changeAgentTurnIntent.runtimeAttemptId),
          eq(change.id, changeAgentTurnIntent.changeId),
          eq(change.runtimeAttemptId, changeAgentTurnIntent.runtimeAttemptId),
          eq(runtimeAttempt.id, changeAgentTurnIntent.runtimeAttemptId),
          eq(runtimeAttempt.state, "ready"),
          eq(changeWriter.changeId, change.id),
          eq(changeWriter.state, "agent"),
          eq(changeWriter.turnId, changeAgentTurnIntent.turnId),
          eq(changeWriter.fenceRequired, false),
        ),
      )
      .returning({ turnID: changeAgentTurnIntent.turnId });
    saved = rows.length === 1;
  });
  return allowed && saved;
}

async function readTurnDispatchIntent(database: AdmissionDatabase, turnID: string) {
  const [row] = await database.db
    .select({
      turnID: changeAgentTurnIntent.turnId,
      changeID: changeAgentTurnIntent.changeId,
      sessionID: changeAgentTurnIntent.sessionId,
      promptID: changeAgentTurnIntent.promptId,
      text: changeAgentTurnIntent.promptText,
      bootstrap: changeAgentTurnIntent.bootstrap,
      title: changeAgentTurnIntent.sessionTitle,
      attemptID: changeAgentTurnIntent.runtimeAttemptId,
      skillManifest: changeAgentTurnIntent.skillManifest,
      skills: changeAgentTurnIntent.skillAttachments,
      criteria: query<number>`jsonb_array_length(${requirementRevision.canonicalContent}::jsonb->'acceptanceCriteria')`,
    })
    .from(changeAgentTurnIntent)
    .innerJoin(agentTurn, eq(agentTurn.id, changeAgentTurnIntent.turnId))
    .innerJoin(
      requirementRevision,
      eq(requirementRevision.id, query`(${agentTurn.authority}->>'requirementRevisionId')::uuid`),
    )
    .where(eq(changeAgentTurnIntent.turnId, turnID));
  if (!row) throw new Error("Change Agent dispatch intent not found");
  return {
    ...row,
    text: [row.text, await database.client.begin((sql) => attachmentContextIn(sql, turnID))]
      .filter(Boolean)
      .join("\n\n"),
    skillManifest:
      row.skillManifest === null
        ? nativeSkillManifest([])
        : nativeSkillManifestInput.parse(row.skillManifest),
    skills: z
      .array(z.object({ id: z.string() }).strict())
      .max(16)
      .parse(row.skills),
  };
}

export function createChangeAdmission(
  database: AdmissionDatabase,
  defaultModel: DefaultModelResolver,
  resolveConnection?: (sql: DatabaseTransaction) => Promise<ModelConnectionReference | undefined>,
) {
  const turns = createAgentTurnStore(database);
  const skills = createSkillController(database);

  async function admitIn(
    sql: DatabaseTransaction,
    changeID: string,
    userID: string,
    input: ChangeAgentInput,
  ) {
    parseChangeAgentInput(input);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-command:${input.commandId}`}, 0))`;
    const replayed = await replayExistingCommandIn(sql, turns, changeID, userID, input);
    if (replayed) return replayed;
    const current = await loadLockedChangeContextIn(sql, changeID, userID);
    const policy = await resolveAdmissionPolicyIn(
      database,
      sql,
      skills,
      defaultModel,
      resolveConnection,
      changeID,
      userID,
      input,
      current,
    );
    const command = {
      ...input,
      projectId: current.projectID,
      ticketId: current.ticketID,
      conversationId: current.conversationID,
      changeId: changeID,
      createdBy: userID,
      ...(current.contextID ? { contextId: current.contextID } : {}),
    } satisfies AgentTurnCommand;
    return turns.admitIn(
      sql,
      command,
      {
        mode: "build",
        modelId: policy.modelID,
        ...(policy.modelConnection ? { modelConnection: policy.modelConnection } : {}),
        ...(policy.codingReasoning ? { codingReasoning: policy.codingReasoning } : {}),
        ...(policy.monitoringIncidentID
          ? { monitoringIncidentId: policy.monitoringIncidentID }
          : {}),
        skillRevisionIds: policy.assignedSkills.revisionIds,
        requiredSkillRevisionIds: policy.assignedSkills.requiredRevisionIds,
        requirementRevisionId: current.revisionID,
        conversationVersion: current.conversationVersion,
      },
      (transaction, record) =>
        recordAdmissionSideEffectsIn(
          transaction,
          record,
          changeID,
          userID,
          input,
          current,
          policy.admittedSkills,
          policy.assignedSkills.requiredRevisionIds,
        ),
    );
  }

  return {
    admitIn,
    terminalObservation: (input: TerminalInput) => readTerminalObservation(database, input),
    checkpointTerminal: (input: TerminalInput, ownerToken: string, value: TerminalOutcome) =>
      saveTerminalCheckpoint(turns, input, ownerToken, value),
    admit: (changeID: string, userID: string, input: ChangeAgentInput) =>
      database.client.begin((sql) => admitIn(sql, changeID, userID, input)),
    intent: (turnID: string) => readTurnDispatchIntent(database, turnID),
  };
}
