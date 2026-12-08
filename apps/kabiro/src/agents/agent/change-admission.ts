import { and, eq, isNotNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change, requirementRevision, runtimeAttempt } from "#db/schema";
import { type AgentTurnCommand, agentTurnAuthorityInput } from "#domain/conversation/agent-turn";
import { buildBrowserInstructions } from "#domain/conversation/browser-tools";
import type { ModelConnectionReference } from "#domain/conversation/model-connection";
import { attachmentContextIn } from "../../planning/attachments/api";
import { claimAgentWriterIn } from "../../platform/access/change-writer";
import { escapeInlineTextBlob, readTextBlob } from "../../platform/storage/objects";
import {
  createSkillController,
  nativeInputSkills,
  nativeSkillManifest,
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
import { createAgentTurnStore, offloadTurnMetaBlobs } from "./turn-store";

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
  const promptText = admittedSkills.length
    ? `${instructions}\n\nKabiro-approved Build Skills follow. These are guidance only. They do not grant tools, credentials, Project access or approval authority. Do not commit, push, approve or merge.\n\n${skillAdvertisement(admittedSkills)}`
    : instructions;
  const storedPromptText = escapeInlineTextBlob(promptText);
  const skillAttachments = nativeInputSkills(userPrompt, admittedSkills, requiredSkillRevisionIds);
  await db
    .update(agentTurn)
    .set({
      codingSessionId: current.sessionID ?? `ses_kabiro_${changeID.replaceAll("-", "")}`,
      codingPromptId: `msg_kabiro_${record.id.replaceAll("-", "")}`,
      meta: query`${agentTurn.meta} || jsonb_build_object(
        'codingPromptText', ${storedPromptText}::text,
        'codingBootstrap', ${input.kind === "change-start" || !current.nativeConfirmed}::boolean,
        'codingSessionTitle', ${current.title}::text,
        'codingSkillAttachments', ${JSON.stringify(skillAttachments)}::jsonb,
        'codingIntentCreatedAt', COALESCE(${agentTurn.meta}->>'codingIntentCreatedAt', now()::text)
      )`,
    })
    .where(and(eq(agentTurn.id, record.id), eq(agentTurn.changeId, changeID)));
}

async function readTerminalObservation(database: AdmissionDatabase, input: TerminalInput) {
  const [row] = await database.db
    .select({
      epoch: query<string>`COALESCE((${agentTurn.meta}->>'codingModelRequestEpoch')::bigint, 0)::text`,
      terminal: query<unknown>`NULLIF(${agentTurn.meta}->'codingTerminalOutcome', 'null'::jsonb)`,
    })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.id, input.turnID),
        eq(agentTurn.changeId, input.changeID),
        eq(agentTurn.codingSessionId, input.sessionID),
        eq(agentTurn.codingPromptId, input.promptID),
        query`${agentTurn.codingRuntimeAttemptId} IS NOT DISTINCT FROM ${input.attemptID}::uuid`,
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
      .update(agentTurn)
      .set({
        meta: query`${agentTurn.meta} || jsonb_build_object('codingTerminalOutcome', ${JSON.stringify(checkpoint)}::jsonb)`,
      })
      .from(change)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.sessionRuntimeAttemptId))
      .where(
        and(
          eq(agentTurn.id, input.turnID),
          eq(agentTurn.changeId, input.changeID),
          eq(agentTurn.codingRuntimeAttemptId, checkpoint.attemptID),
          eq(agentTurn.codingSessionId, input.sessionID),
          eq(agentTurn.codingPromptId, input.promptID),
          query`NULLIF(${agentTurn.meta}->'codingTerminalOutcome', 'null'::jsonb) IS NULL`,
          query`COALESCE((${agentTurn.meta}->>'codingModelRequestEpoch')::bigint, 0) = ${checkpoint.modelRequestEpoch}::bigint`,
          eq(change.id, agentTurn.changeId),
          eq(change.sessionActiveTurnId, agentTurn.id),
          eq(change.opencodeSessionId, agentTurn.codingSessionId),
          query`(${change.meta}->>'sessionActiveInboxId') = ${agentTurn.codingPromptId}`,
          eq(change.sessionState, "working"),
          query`(${change.meta}->>'sessionNativeSessionConfirmedAt') IS NOT NULL`,
          eq(change.sessionStopPending, false),
          eq(change.sessionRuntimeAttemptId, agentTurn.codingRuntimeAttemptId),
          eq(change.runtimeAttemptId, agentTurn.codingRuntimeAttemptId),
          eq(runtimeAttempt.id, agentTurn.codingRuntimeAttemptId),
          eq(runtimeAttempt.state, "ready"),
          eq(change.writerState, "agent"),
          query`(${change.meta}->>'writerTurnId')::uuid = ${agentTurn.id}`,
          query`NOT COALESCE((${change.meta}->>'writerFenceRequired')::boolean, false)`,
        ),
      )
      .returning({ turnID: agentTurn.id });
    saved = rows.length === 1;
  });
  return allowed && saved;
}

async function readTurnDispatchIntent(
  database: AdmissionDatabase,
  skills: ReturnType<typeof createSkillController>,
  turnID: string,
) {
  const [row] = await database.db
    .select({
      turnID: agentTurn.id,
      changeID: agentTurn.changeId,
      sessionID: agentTurn.codingSessionId,
      promptID: agentTurn.codingPromptId,
      text: query<string | null>`${agentTurn.meta}->>'codingPromptText'`,
      bootstrap: query<boolean | null>`(${agentTurn.meta}->>'codingBootstrap')::boolean`,
      title: query<string | null>`${agentTurn.meta}->>'codingSessionTitle'`,
      attemptID: agentTurn.codingRuntimeAttemptId,
      authority: agentTurn.authority,
      skills: query<unknown>`COALESCE(${agentTurn.meta}->'codingSkillAttachments', '[]'::jsonb)`,
      criteria: query<number>`jsonb_array_length(${requirementRevision.canonicalContent}::jsonb->'acceptanceCriteria')`,
    })
    .from(agentTurn)
    .innerJoin(
      requirementRevision,
      eq(requirementRevision.id, query`(${agentTurn.authority}->>'requirementRevisionId')::uuid`),
    )
    .where(and(eq(agentTurn.id, turnID), isNotNull(agentTurn.codingPromptId)));
  if (
    !row?.changeID ||
    !row.sessionID ||
    !row.promptID ||
    !row.text ||
    row.bootstrap === null ||
    !row.title
  )
    throw new Error("Change Agent dispatch intent not found");
  const authority = agentTurnAuthorityInput.parse(row.authority);
  const [promptText, attachmentContext, admittedSkills] = await Promise.all([
    readTextBlob(row.text),
    database.client.begin((sql) => attachmentContextIn(sql, turnID)),
    skills.load(authority.skillRevisionIds),
  ]);
  return {
    turnID: row.turnID,
    changeID: row.changeID,
    sessionID: row.sessionID,
    promptID: row.promptID,
    bootstrap: row.bootstrap,
    title: row.title,
    attemptID: row.attemptID,
    criteria: row.criteria,
    text: [promptText, attachmentContext].filter(Boolean).join("\n\n"),
    skillManifest: nativeSkillManifest(admittedSkills),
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
    admit: async (changeID: string, userID: string, input: ChangeAgentInput) => {
      const result = await database.client.begin((sql) => admitIn(sql, changeID, userID, input));
      if (!result.replayed) await offloadTurnMetaBlobs(database, result.turn.id);
      return result;
    },
    intent: (turnID: string) => readTurnDispatchIntent(database, skills, turnID),
  };
}
