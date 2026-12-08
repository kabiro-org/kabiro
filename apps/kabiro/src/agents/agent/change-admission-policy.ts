import { and, eq, notInArray, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  conversationContext,
  modelConnectionVersion,
  ticket,
  ticketConversation,
} from "#db/schema";
import {
  agentTurnAuthorityInput,
  agentTurnCommandInput,
  changeAgentPromptInput,
  changeAgentRepairInput,
  changeAgentStartInput,
} from "#domain/conversation/agent-turn";
import type { ModelConnectionReference } from "#domain/conversation/model-connection";
import type { CodingReasoning } from "#domain/conversation/model-settings";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { requireDeliveredPrerequisites } from "../../coding/change/api";
import { CommandError } from "../../shared/command-error";
import { ensureConversationIn } from "../conversations/api";
import { codingReasoningIn } from "../models/api";
import { monitoringChangeAuthorityIn } from "../../integrations/monitoring/authority";
import type { createSkillController } from "../skills/api";
import { codingBudgetIn, createContractRates } from "../../platform/usage/api";
import type { createAgentTurnStore } from "./turn-store";

export type AdmissionDatabase = ReturnType<typeof createDatabase>;

export type DefaultModelResolver =
  | string
  | ((
      sql: DatabaseTransaction,
      context: { projectID: string; userID: string; personal?: boolean },
    ) => Promise<string>);

export type ChangeAgentInput =
  | {
      kind: "change-start";
      commandId: string;
      codingReasoning?: CodingReasoning;
      contextId?: string;
    }
  | {
      kind: "change-prompt" | "change-repair";
      commandId: string;
      text: string;
      contextId?: string;
    };

export type ChangeContext = {
  projectID: string;
  ticketID: string;
  revisionID: string;
  monitoringIncidentID: string | null;
  title: string;
  description: string;
  canonicalContent: string;
  technicalDesign: string | null;
  conversationID: string | null;
  conversationVersion: number | null;
  mode: string | null;
  sessionID: string | null;
  sessionState: string | null;
  stopPending: boolean | null;
  contextID: string | null;
  nativeConfirmed: boolean;
};

export function parseChangeAgentInput(input: ChangeAgentInput): void {
  if (input.kind === "change-start") {
    changeAgentStartInput.parse({
      commandId: input.commandId,
      codingReasoning: input.codingReasoning,
    });
  } else {
    (input.kind === "change-repair" ? changeAgentRepairInput : changeAgentPromptInput).parse({
      commandId: input.commandId,
      text: input.text,
    });
  }
}

export async function replayExistingCommandIn(
  sql: DatabaseTransaction,
  turns: ReturnType<typeof createAgentTurnStore>,
  changeID: string,
  userID: string,
  input: ChangeAgentInput,
) {
  const previous = await turns.getByCommand(input.commandId, sql);
  if (!previous) return null;
  if (
    previous.command.kind !== input.kind ||
    !("changeId" in previous.command) ||
    previous.command.changeId !== changeID ||
    previous.command.createdBy !== userID
  ) {
    throw new CommandError(
      "conflict",
      "The Agent command identity was reused with different input",
    );
  }
  const command = agentTurnCommandInput.parse({ ...previous.command, ...input });
  if (input.kind === "change-start" && input.codingReasoning)
    await projectDevelopmentAuthorityIn(sql, userID, command.projectId);
  else await projectAuthorityIn(sql, userID, command.projectId);
  return turns.admitIn(sql, command, previous.authority);
}

export async function loadLockedChangeContextIn(
  sql: DatabaseTransaction,
  changeID: string,
  userID: string,
): Promise<ChangeContext> {
  // Acquire locks before reading the approved revision. A joined statement
  // retains its pre-wait snapshot even after a concurrent writer commits.
  const db = drizzleTransaction(sql);
  const lockedChange = alias(change, "change");
  const lockedTicket = alias(ticket, "ticket");
  const locked = await db
    .select({ id: lockedChange.id })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID))
    .for("update", { of: [lockedChange, lockedTicket] });
  if (!locked[0])
    throw new CommandError(
      "conflict",
      "Build requires an active Change and the latest approved Requirements",
    );
  const rows = await sql<ChangeContext[]>`
    SELECT change.project_id AS "projectID", change.ticket_id AS "ticketID",
      revision.id AS "revisionID", ticket.approved_monitoring_incident_id AS "monitoringIncidentID",ticket.title, ticket.description,
      revision.canonical_content AS "canonicalContent", conversation.id AS "conversationID",
      (SELECT json_build_object('sourceCommit',meta->>'sourceCommit','content',canonical_content::jsonb,'sources',coalesce(meta->'citations','[]'::jsonb))::text
        FROM kabiro.ticket_revision WHERE id=ticket.approved_technical_design_revision_id AND kind='technical_design') AS "technicalDesign",
      conversation.mode, conversation.version::float8 AS "conversationVersion",
      CASE WHEN COALESCE(change.meta->>'sessionImplementationSessionConfirmedAt', change.meta->>'sessionNativeSessionConfirmedAt') IS NOT NULL
        THEN COALESCE(change.meta->>'sessionImplementationSessionId', change.opencode_session_id) END AS "sessionID", change.session_state AS "sessionState",
      change.session_stop_pending AS "stopPending",conversation.active_coding_context_id AS "contextID",
      COALESCE(change.meta->>'sessionImplementationSessionConfirmedAt', change.meta->>'sessionNativeSessionConfirmedAt') IS NOT NULL AS "nativeConfirmed"
    FROM kabiro.change change
    JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
      AND ticket.requirement_approval_id = change.requirement_approval_id
    JOIN kabiro.requirement_revision revision ON revision.id = ticket.approved_requirement_revision_id
    LEFT JOIN kabiro.ticket_conversation conversation ON conversation.ticket_id = ticket.id
    WHERE change.id = ${changeID}
      AND (change.state IN ('branch-pending', 'starting', 'active') OR (
        change.state='failed'
        AND (change.session_state IS NULL OR (change.session_state IN ('failed','stopped') AND NOT change.session_stop_pending))
        AND EXISTS(SELECT 1 FROM kabiro.operation WHERE kind='delivery.branch_create' AND scope_type='change' AND scope_id=change.id::text AND state='succeeded')
        AND EXISTS(SELECT 1 FROM kabiro.runtime_attempt WHERE id=change.runtime_attempt_id AND state IN ('failed','stopped'))
      ))
      AND change.cancel_requested_at IS NULL AND ticket.trashed_at IS NULL
      AND revision.id = (SELECT id FROM kabiro.requirement_revision WHERE ticket_id = ticket.id ORDER BY ordinal DESC LIMIT 1)
  `;
  if (!rows[0])
    throw new CommandError(
      "conflict",
      "Build requires an active Change and the latest approved Requirements",
    );
  await ensureConversationIn(sql, rows[0].projectID, rows[0].ticketID, userID);
  // Read again after acquiring the Ticket lock. A writer may have committed
  // a new Conversation or version while the original joined query waited.
  const [conversation] = await db
    .select({
      id: ticketConversation.id,
      mode: ticketConversation.mode,
      version: query<number>`${ticketConversation.version}::float8`,
      contextID: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.ticketId, rows[0].ticketID))
    .for("update");
  if (conversation && conversation.mode !== "build")
    throw new CommandError("conflict", "Build mode is required");
  return {
    ...rows[0],
    conversationID: conversation?.id ?? null,
    conversationVersion: conversation?.version ?? null,
    mode: conversation?.mode ?? null,
    contextID: conversation?.contextID ?? null,
  };
}

function validateCodingReasoning(
  input: ChangeAgentInput,
  firstTurn: { modelId: string; authority: unknown } | undefined,
  codingReasoning: string | null | undefined,
  connectionProvider: string | undefined,
) {
  if (input.kind !== "change-start" || !input.codingReasoning) return;
  if (firstTurn && input.codingReasoning !== codingReasoning)
    throw new CommandError(
      "conflict",
      "This Change keeps its original reasoning. Start a new Change to choose different reasoning.",
    );
  if ((connectionProvider ?? process.env["KABIRO_MODEL_PROVIDER"] ?? "openai") !== "openai")
    throw new CommandError(
      "conflict",
      "Reasoning selection is available for OpenAI Coding models only.",
    );
}

async function resolveModelConfigIn(
  database: AdmissionDatabase,
  sql: DatabaseTransaction,
  db: ReturnType<typeof drizzleTransaction>,
  defaultModel: DefaultModelResolver,
  resolveConnection:
    | ((sql: DatabaseTransaction) => Promise<ModelConnectionReference | undefined>)
    | undefined,
  userID: string,
  input: ChangeAgentInput,
  current: ChangeContext,
  firstTurn: { modelId: string; authority: unknown } | undefined,
  firstAuthority: ReturnType<typeof agentTurnAuthorityInput.parse> | undefined,
  monitoringIncidentID: string | null | undefined,
  budget: Awaited<ReturnType<typeof codingBudgetIn>>,
) {
  const modelID =
    firstTurn?.modelId ??
    (typeof defaultModel === "string"
      ? defaultModel
      : await defaultModel(sql, {
          projectID: current.projectID,
          userID,
          personal: !monitoringIncidentID,
        }));
  const modelConnection = firstTurn
    ? firstAuthority?.modelConnection
    : await resolveConnection?.(sql);
  const codingReasoning = firstTurn
    ? firstAuthority?.mode === "build"
      ? firstAuthority.codingReasoning
      : undefined
    : input.kind === "change-start" && input.codingReasoning
      ? input.codingReasoning
      : await codingReasoningIn(sql);
  const needsProvider =
    (input.kind === "change-start" && Boolean(input.codingReasoning)) ||
    (budget.allowed && budget.effective.codingUSD !== null);
  const [connRow] =
    needsProvider && modelConnection
      ? await db
          .select({ provider: modelConnectionVersion.provider })
          .from(modelConnectionVersion)
          .where(
            and(
              eq(modelConnectionVersion.connectionId, modelConnection.connectionID),
              eq(modelConnectionVersion.version, modelConnection.version),
            ),
          )
      : [];
  const connectionProvider = connRow?.provider;
  validateCodingReasoning(input, firstTurn, codingReasoning, connectionProvider);
  if (budget.allowed && budget.effective.codingUSD !== null) {
    const rate = await createContractRates(database).get(
      connectionProvider ?? "openai",
      modelID,
      sql,
    );
    if (!rate || rate.tiers.some((tier) => tier.input === null || tier.output === null))
      throw new CommandError(
        "conflict",
        "Coding needs known input and output prices before starting with an enabled allowance. Set contract prices in Usage & limits.",
      );
  }
  return { modelID, modelConnection, codingReasoning };
}

async function assertSessionReadyForAdmissionIn(
  db: ReturnType<typeof drizzleTransaction>,
  changeID: string,
  current: ChangeContext,
  input: ChangeAgentInput,
) {
  if (current.stopPending)
    throw new CommandError(
      "conflict",
      "Stop is recorded. Wait for runtime confirmation before resuming Build.",
    );
  if (current.sessionState === "starting" || current.sessionState === "working")
    throw new CommandError("conflict", "The Change Agent already owns active Build work");
  if (input.kind !== "change-start" && !current.sessionID)
    throw new CommandError("conflict", "Change Agent has not been started");
  if (input.kind === "change-repair" && current.sessionState !== "committed")
    throw new CommandError("conflict", "Automatic repair is paused. Resume Build manually.");
  const [pendingCommit] = await db
    .select({ id: changeCommitOperation.id })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, changeID),
        notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
      ),
    );
  if (pendingCommit)
    throw new CommandError(
      "conflict",
      "Wait for the current commit operation before starting Build",
    );
}

export async function resolveAdmissionPolicyIn(
  database: AdmissionDatabase,
  sql: DatabaseTransaction,
  skills: ReturnType<typeof createSkillController>,
  defaultModel: DefaultModelResolver,
  resolveConnection:
    | ((sql: DatabaseTransaction) => Promise<ModelConnectionReference | undefined>)
    | undefined,
  changeID: string,
  userID: string,
  input: ChangeAgentInput,
  current: ChangeContext,
) {
  const db = drizzleTransaction(sql);
  if ((input.contextId ?? null) !== current.contextID && input.kind !== "change-repair")
    throw new CommandError(
      "conflict",
      "The active Coding conversation changed. Keep your draft and return to the active conversation.",
    );
  const [codingContext] = current.contextID
    ? await db
        .select({ nativeID: conversationContext.nativeSessionId })
        .from(conversationContext)
        .where(
          and(
            eq(conversationContext.id, current.contextID),
            eq(conversationContext.changeId, changeID),
          ),
        )
    : [];
  if (codingContext) current.sessionID = codingContext.nativeID;
  if (input.kind === "change-start" && input.codingReasoning)
    await projectDevelopmentAuthorityIn(sql, userID, current.projectID);
  else await projectAuthorityIn(sql, userID, current.projectID);
  const budget = await codingBudgetIn(sql, current.projectID, input.kind === "change-repair");
  if (!budget.allowed)
    throw new CommandError(
      "conflict",
      budget.reason === "accounting-incomplete"
        ? "Coding accounting is incomplete. Usage & limits shows what is missing."
        : "The monthly Coding allowance is used. New work can start after reset or an allowance increase.",
    );
  await requireDeliveredPrerequisites(sql, current.projectID, current.ticketID);
  const [firstTurn] = await db
    .select({
      modelId: query<string>`${agentTurn.authority}->>'modelId'`,
      authority: agentTurn.authority,
    })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, changeID))
    .orderBy(agentTurn.createdAt, agentTurn.id)
    .limit(1);
  const firstAuthority = firstTurn ? agentTurnAuthorityInput.parse(firstTurn.authority) : undefined;
  const monitoringIncidentID =
    input.kind === "change-start"
      ? current.monitoringIncidentID
      : input.kind === "change-repair" && firstAuthority?.mode === "build"
        ? firstAuthority.monitoringIncidentId
        : undefined;
  if (monitoringIncidentID) {
    const delegated = await monitoringChangeAuthorityIn(
      database,
      sql,
      changeID,
      monitoringIncidentID,
    );
    if (delegated.userId !== userID)
      throw new CommandError("forbidden", "Autofix must use its recorded Project delegation");
  }
  const { modelID, modelConnection, codingReasoning } = await resolveModelConfigIn(
    database,
    sql,
    db,
    defaultModel,
    resolveConnection,
    userID,
    input,
    current,
    firstTurn,
    firstAuthority,
    monitoringIncidentID,
    budget,
  );
  const assignedSkills = firstAuthority
    ? {
        revisionIds: firstAuthority.skillRevisionIds,
        requiredRevisionIds: firstAuthority.requiredSkillRevisionIds,
      }
    : await skills.resolveAssignment("build", sql, {
        projectID: current.projectID,
        userID,
        personal: !monitoringIncidentID,
      });
  const admittedSkills = await skills.load(assignedSkills.revisionIds, sql);
  await assertSessionReadyForAdmissionIn(db, changeID, current, input);
  return {
    budget,
    monitoringIncidentID,
    modelID,
    modelConnection,
    codingReasoning,
    assignedSkills,
    admittedSkills,
  };
}
