import { and, asc, eq, sql as expression, inArray, isNotNull, ne, or } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn } from "#db/schema";
import {
  type AgentTurnCommand,
  agentTurnAuthorityInput,
  agentTurnBoundary,
  agentTurnCommandInput,
  assertAgentTurnAuthority,
} from "#domain/conversation/agent-turn";
import { freezeAttachmentContextIn } from "../attachments/api";
import { CommandError } from "../command-error";
import { createMCPLibrary } from "../mcp/library-service";
import { inputTicketAssignmentsIn, monitoringChangeAuthorityIn } from "../monitoring/authority";
import {
  type Database,
  fingerprintCommand,
  LIVE_TURN_STATES,
  toTurnRecord,
} from "../turn-authority/api";
import type { AgentTurnRecord } from "./turn-record";

type MonitoringDelegation = Awaited<ReturnType<typeof monitoringChangeAuthorityIn>> | null;

async function bindAdmittedTurnMcpIn(
  database: Database,
  transaction: DatabaseTransaction,
  record: AgentTurnRecord,
  monitoring: MonitoringDelegation,
) {
  const { command, authority } = record;
  if (authority.mode === "build" && authority.review) return;
  const db = drizzleTransaction(transaction);
  const [initial] =
    authority.mode === "build" && "changeId" in command
      ? await db
          .select({ id: agentTurn.id, admittedMcp: agentTurn.admittedMcp })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.changeId, command.changeId),
              ne(agentTurn.id, record.id),
              expression`${agentTurn.input}->>'kind' <> 'change-review'`,
            ),
          )
          .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
          .limit(1)
      : [];
  if (initial) {
    const copied: Record<string, Record<string, unknown>> = {};
    for (const [connectionId, payload] of Object.entries(initial.admittedMcp)) {
      copied[connectionId] = { ...payload, turnId: record.id };
    }
    if (Object.keys(copied).length) {
      await db.update(agentTurn).set({ admittedMcp: copied }).where(eq(agentTurn.id, record.id));
    }
    return;
  }
  const inputSources =
    monitoring?.assignments ??
    (authority.mode === "build" && command.ticketId
      ? await inputTicketAssignmentsIn(
          database,
          transaction,
          command.ticketId,
          command.projectId,
          command.createdBy,
        )
      : []);
  if (inputSources.length) {
    const admitted: Record<string, Record<string, unknown>> = {};
    for (const source of inputSources) {
      admitted[source.connectionId] = {
        turnId: record.id,
        connectionId: source.connectionId,
        credentialEpoch: source.credentialEpoch,
        revisionId: source.revisionId,
        policyVersion: source.policyVersion,
        tools: source.tools,
        required: true,
      };
    }
    await db
      .update(agentTurn)
      .set({
        admittedMcp: expression<
          Record<string, Record<string, unknown>>
        >`${agentTurn.admittedMcp} || ${JSON.stringify(admitted)}::jsonb`,
      })
      .where(eq(agentTurn.id, record.id));
  }
  await createMCPLibrary(database).admitIn(
    transaction,
    record.id,
    command.projectId,
    command.createdBy,
    authority.mode === "build" ? "build" : "planning",
    !monitoring,
  );
}

export async function admitTurnIn(
  database: Database,
  transaction: DatabaseTransaction,
  rawCommand: AgentTurnCommand,
  rawAuthority: z.input<typeof agentTurnAuthorityInput>,
  persistInput?: (transaction: DatabaseTransaction, record: AgentTurnRecord) => Promise<void>,
) {
  const command = agentTurnCommandInput.parse(rawCommand);
  const authority = agentTurnAuthorityInput.parse(rawAuthority);
  assertAgentTurnAuthority(command, authority);
  const monitoring =
    authority.mode === "build" && authority.monitoringIncidentId && "changeId" in command
      ? await monitoringChangeAuthorityIn(
          database,
          transaction,
          command.changeId,
          authority.monitoringIncidentId,
        )
      : null;
  if (
    monitoring &&
    (monitoring.userId !== command.createdBy || monitoring.projectId !== command.projectId)
  ) {
    throw new CommandError("forbidden", "Autofix must use its recorded Project delegation");
  }
  const digest = fingerprintCommand(command);
  await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-command:${command.commandId}`}, 0))`;
  const db = drizzleTransaction(transaction);
  const existing = await db
    .select()
    .from(agentTurn)
    .where(eq(agentTurn.commandId, command.commandId));
  if (existing[0]) {
    if (existing[0].inputDigest !== digest) {
      throw new CommandError(
        "conflict",
        "The Agent command identity was reused with different input",
      );
    }
    return { turn: toTurnRecord(existing[0]), replayed: true };
  }
  await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${agentTurnBoundary(command)}, 0))`;
  const active = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.projectId, command.projectId),
        expression`${agentTurn.ticketId} IS NOT DISTINCT FROM ${command.ticketId}::uuid`,
        command.ticketId !== null ? undefined : eq(agentTurn.createdBy, command.createdBy),
        expression`(CASE WHEN ${agentTurn.changeId} IS NULL THEN ${agentTurn.input}->>'contextId' ELSE NULL END)
        IS NOT DISTINCT FROM ${!("changeId" in command) ? (command.contextId ?? null) : null}::text`,
        or(
          inArray(agentTurn.state, LIVE_TURN_STATES),
          and(isNotNull(agentTurn.changeId), eq(agentTurn.state, "uncertain")),
        ),
      ),
    );
  if (active[0]) {
    throw new CommandError(
      "conflict",
      "An active or unresolved Agent turn already owns this conversation",
    );
  }
  const rows = await db
    .insert(agentTurn)
    .values({
      id: crypto.randomUUID(),
      commandId: command.commandId,
      projectId: command.projectId,
      ticketId: command.ticketId,
      conversationId: command.conversationId,
      changeId: "changeId" in command ? command.changeId : null,
      createdBy: command.createdBy,
      input: command,
      inputDigest: digest,
      authority,
    })
    .returning();
  if (!rows[0]) throw new Error("Agent Turn admission was not recorded");
  const record = toTurnRecord(rows[0]);
  await bindAdmittedTurnMcpIn(database, transaction, record, monitoring);
  await persistInput?.(transaction, record);
  await freezeAttachmentContextIn(transaction, record);
  return { turn: record, replayed: false };
}
