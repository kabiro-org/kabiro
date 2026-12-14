import { createHash } from "node:crypto";
import { and, eq, sql as expression, gt, inArray, isNull, lte, or, type SQL } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn } from "#db/schema";
import type {
  AgentTurnAuthority,
  AgentTurnCommand,
  AgentTurnRecord,
} from "#domain/agent-execution";
import type { AgentTurnState } from "#domain/conversation";

export type Database = ReturnType<typeof createDatabase>;
type TurnRow = typeof agentTurn.$inferSelect;
export type BuildTurnCommand = Extract<AgentTurnCommand, { changeId: string }>;
export type BuildTurnAuthority = Extract<AgentTurnAuthority, { mode: "build" }>;

type TurnAuthorityScope =
  | {
      kind: "build";
      record: AgentTurnRecord;
      command: BuildTurnCommand;
      authority: BuildTurnAuthority;
    }
  | {
      kind: "project";
      record: AgentTurnRecord;
      command: Exclude<AgentTurnCommand, { changeId: string }>;
      authority: Exclude<AgentTurnAuthority, { mode: "build" }>;
    };

type TurnLeaseCondition =
  | { kind: "live"; ownerToken: string }
  | { kind: "expired-owner"; ownerToken: string }
  | { kind: "claimable" };

export const LIVE_TURN_STATES: AgentTurnState[] = ["pending", "dispatching", "running"];
export const DISPATCHED_TURN_STATES: AgentTurnState[] = ["dispatching", "running"];
export const RECOVERABLE_TURN_STATES: AgentTurnState[] = ["dispatching", "running", "uncertain"];

export function toTurnRecord(row: TurnRow): AgentTurnRecord {
  return {
    id: row.id,
    commandId: row.commandId,
    command: row.input as AgentTurnCommand,
    authority: row.authority as AgentTurnAuthority,
    state: row.state,
    ownerToken: row.ownerToken,
    ownerExpiresAt: row.ownerExpiresAt?.toISOString() ?? null,
    outcomeSummary: row.outcomeSummary,
  };
}

export function classifyTurnScope(record: AgentTurnRecord): TurnAuthorityScope | null {
  if (record.authority.mode === "build") {
    return "changeId" in record.command
      ? { kind: "build", record, command: record.command, authority: record.authority }
      : null;
  }
  return "changeId" in record.command
    ? null
    : { kind: "project", record, command: record.command, authority: record.authority };
}

export function fingerprintCommand(command: AgentTurnCommand) {
  const { commandId: _commandId, ...payload } = command;
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function leaseDuration(milliseconds: number) {
  if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 60_000) {
    throw new Error("Agent ownership lease must be between 1 and 60000 milliseconds");
  }
  return milliseconds;
}

export const leaseExpirySql = (ms: number) =>
  expression`clock_timestamp() + ${ms} * interval '1 millisecond'`;

export function assertOutcomeSummary(summary: string) {
  if (summary.length > 2_000) throw new Error("Agent outcome summary is too large");
}

export function turnLeasePredicate(
  id: string,
  states: AgentTurnState | AgentTurnState[],
  lease: TurnLeaseCondition,
): SQL | undefined {
  const statePredicate = Array.isArray(states)
    ? inArray(agentTurn.state, states)
    : eq(agentTurn.state, states);
  if (lease.kind === "live") {
    return and(
      eq(agentTurn.id, id),
      statePredicate,
      eq(agentTurn.ownerToken, lease.ownerToken),
      gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
    );
  }
  if (lease.kind === "expired-owner") {
    return and(
      eq(agentTurn.id, id),
      statePredicate,
      eq(agentTurn.ownerToken, lease.ownerToken),
      lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
    );
  }
  return and(
    eq(agentTurn.id, id),
    statePredicate,
    or(isNull(agentTurn.ownerToken), lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`)),
  );
}
