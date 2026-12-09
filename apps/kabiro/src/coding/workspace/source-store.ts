import {
  and,
  desc,
  eq,
  sql as expression,
  gt,
  inArray,
  isNull,
  ne,
  notExists,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  withCoordinationConnection,
} from "#db/client";
import {
  change,
  changeCommitOperation,
  developmentWorkspace,
  operation as operationTable,
  project,
  runtimeAttempt,
  ticket,
  workspaceSharedDocument,
} from "#db/schema";
import type { WorkspaceSourceState } from "#domain/workspace/source";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/workspace/workspace";
import type { SourceRoleFence } from "../../platform/access/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { resolveRepositoryRevision } from "../runtime/api";

export type SourceDatabase = ReturnType<typeof createDatabase>;
export type SourceSQL = SourceDatabase["client"] | DatabaseTransaction;

export interface SourceWorkspaceView {
  readonly workspaceID: string;
  readonly label: string;
  readonly state: WorkspaceSourceState;
  readonly serviceID: string;
  readonly epoch: number;
  readonly failure: string | null;
}

export async function readSourceWriter(workspaceID: string, sql: SourceSQL) {
  const [workspace] = await drizzleTransaction(sql)
    .select({
      kind: developmentWorkspace.kind,
      epoch: change.writerEpoch,
      writable: expression<boolean | null>`(${change.writerState}='human'
        AND ${change.state} IN ('starting','active','failed')
        AND ${change.cancelRequestedAt} IS NULL AND ${ticket.trashedAt} IS NULL)`,
    })
    .from(developmentWorkspace)
    .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
    .leftJoin(ticket, eq(ticket.id, developmentWorkspace.ticketId))
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!workspace || (workspace.kind !== "personal" && !workspace.epoch))
    throw new CommandError("unavailable", "Current Source writing authority is unavailable");
  return {
    epoch: workspace.epoch ?? 1,
    writable: workspace.kind === "personal" || workspace.writable === true,
  };
}

export async function ensureWorkspaceRecord(
  database: SourceDatabase,
  userID: string,
  selection: { projectID: string } | { changeID: string },
): Promise<string> {
  const personal = "projectID" in selection;
  const workspaceID = personal
    ? personalWorkspaceIdentity(selection.projectID, userID).workspaceID
    : ticketWorkspaceIdentity(selection.changeID).workspaceID;

  const existing = await database.client.begin(async (tx) => {
    const [workspace] = await drizzleTransaction(tx)
      .select({ id: developmentWorkspace.id })
      .from(developmentWorkspace)
      .where(eq(developmentWorkspace.id, workspaceID));
    if (!workspace) return false;
    await workspaceAuthorityIn(tx, workspaceID, userID);
    return true;
  });
  if (existing) return workspaceID;

  return withCoordinationConnection(database, async (sql) => {
    await sql`SELECT pg_advisory_lock(hashtextextended(${`runtime:${workspaceID}`}, 0))`;
    const readIn = async (tx: DatabaseTransaction) => {
      const db = drizzleTransaction(tx);
      const [workspace] = await db
        .select({ id: developmentWorkspace.id })
        .from(developmentWorkspace)
        .where(eq(developmentWorkspace.id, workspaceID));
      if (workspace) {
        await workspaceAuthorityIn(tx, workspaceID, userID);
        return { existing: true as const };
      }
      const sourceChange = alias(change, "source_change");
      const [approved] = personal
        ? []
        : await db
            .select({
              projectID: sourceChange.projectId,
              ticketID: sourceChange.ticketId,
              revision: expression<string>`coalesce((${db
                .select({ sha: changeCommitOperation.commitSha })
                .from(changeCommitOperation)
                .where(
                  and(
                    eq(changeCommitOperation.changeId, sourceChange.id),
                    eq(changeCommitOperation.state, "succeeded"),
                  ),
                )
                .orderBy(desc(changeCommitOperation.sequence))
                .limit(1)}), ${sourceChange.baseSha})`,
              branch: sourceChange.branchName,
            })
            .from(sourceChange)
            .innerJoin(ticket, eq(ticket.id, sourceChange.ticketId))
            .innerJoin(
              operationTable,
              and(
                eq(operationTable.kind, "delivery.branch_create"),
                eq(operationTable.scopeType, "change"),
                eq(operationTable.scopeId, expression<string>`${sourceChange.id}::text`),
              ),
            )
            .where(
              and(
                eq(sourceChange.id, selection.changeID),
                inArray(sourceChange.state, ["starting", "active", "failed"]),
                isNull(sourceChange.cancelRequestedAt),
                isNull(ticket.trashedAt),
                eq(operationTable.state, "succeeded"),
                eq(
                  expression<string | null>`${operationTable.result}->>'observedHeadSha'`,
                  sourceChange.baseSha,
                ),
              ),
            )
            .for("share", { of: sourceChange });
      if (!personal && !approved)
        throw new CommandError("unavailable", "Approved Ticket source is not ready");
      const projectID = personal ? selection.projectID : approved?.projectID;
      if (!projectID) throw new CommandError("not-found", "Project not found");
      await projectDevelopmentAuthorityIn(tx, userID, projectID);
      const [repository] = await db
        .select({
          repositoryURL: project.repositoryUrl,
          branch: project.defaultBranch,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .for("share");
      if (!repository) throw new CommandError("not-found", "Project not found");
      return { existing: false as const, projectID, repository, approved };
    };

    const current = await sql.begin(readIn);
    if (current.existing) return workspaceID;
    const revision =
      current.approved?.revision ??
      (await resolveRepositoryRevision(
        current.repository.repositoryURL,
        current.repository.branch,
      ));
    const branch = current.approved?.branch ?? current.repository.branch;
    await sql.begin(async (tx) => {
      const rechecked = await readIn(tx);
      if (rechecked.existing) return;
      await drizzleTransaction(tx)
        .insert(developmentWorkspace)
        .values({
          id: workspaceID,
          projectId: current.projectID,
          kind: personal ? "personal" : "ticket",
          ownerUserId: personal ? userID : null,
          ticketId: current.approved?.ticketID ?? null,
          changeId: personal ? null : selection.changeID,
          sourceBranch: branch,
          sourceRevision: revision,
          createdBy: userID,
        })
        .onConflictDoNothing();
      await workspaceAuthorityIn(tx, workspaceID, userID);
    });
    return workspaceID;
  });
}

export async function readNativeSourceRow(workspaceID: string, sql: SourceSQL) {
  const db = drizzleTransaction(sql);
  const newer = alias(runtimeAttempt, "newer");
  const [current] = await db
    .select({
      workspaceID: developmentWorkspace.id,
      projectName: project.name,
      kind: developmentWorkspace.kind,
      ticketTitle: ticket.title,
      attemptID: runtimeAttempt.id,
      runtimeState: runtimeAttempt.state,
      generation: expression<string | null>`${runtimeAttempt.generation}::text`,
      ready: expression<boolean>`(${runtimeAttempt.state}='ready'
        AND ${runtimeAttempt.stopIntendedAt} IS NULL AND ${runtimeAttempt.actorUid} IS NOT NULL
        AND ${runtimeAttempt.deleteIntendedAt} IS NULL AND ${runtimeAttempt.deletedAt} IS NULL)`,
      readable: expression<boolean>`(${runtimeAttempt.state} IN ('starting','ready')
        AND ${runtimeAttempt.stopIntendedAt} IS NULL AND ${runtimeAttempt.actorUid} IS NOT NULL
        AND ${runtimeAttempt.deleteIntendedAt} IS NULL AND ${runtimeAttempt.deletedAt} IS NULL)`,
    })
    .from(developmentWorkspace)
    .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
    .leftJoin(ticket, eq(ticket.id, developmentWorkspace.ticketId))
    .leftJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        notExists(
          db
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.workspaceId, developmentWorkspace.id),
                gt(newer.generation, runtimeAttempt.generation),
              ),
            ),
        ),
      ),
    )
    .where(eq(developmentWorkspace.id, workspaceID));
  return current ?? null;
}

export type NativeSourceRow = NonNullable<Awaited<ReturnType<typeof readNativeSourceRow>>>;

export function projectSourceWorkspaceView(
  current: NativeSourceRow,
  sourceConnected: boolean,
): SourceWorkspaceView {
  const ready = Boolean(current.readable && current.attemptID && sourceConnected);
  // The native Parent serves Source independently of Project preparation and App health.
  const preparing =
    current.runtimeState === "create-intended" ||
    current.runtimeState === "starting" ||
    current.runtimeState === "resuming";
  const paused =
    !current.attemptID || current.runtimeState === "paused" || current.runtimeState === "stopped";
  return {
    workspaceID: current.workspaceID,
    label:
      current.kind === "personal"
        ? `Personal · ${current.projectName}`
        : `Ticket · ${current.ticketTitle ?? current.projectName}`,
    state: ready ? "ready" : paused ? "paused" : "preparing",
    serviceID: `source-${current.workspaceID.replaceAll("-", "")}`,
    epoch: Number(current.generation ?? 1),
    failure:
      ready || preparing || paused
        ? null
        : "The current Source owner is frozen or unavailable. Compute was not started; keep your editor buffer.",
  };
}

export async function findWorkspaceIdByChange(
  sql: DatabaseTransaction,
  changeID: string,
): Promise<string | null> {
  const [workspace] = await drizzleTransaction(sql)
    .select({ id: developmentWorkspace.id })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.changeId, changeID));
  return workspace?.id ?? null;
}

export async function acquireSourceForwardLock(sql: DatabaseTransaction, workspaceID: string) {
  const [policy] = await sql<{ timeout: string }[]>`
    SELECT current_setting('lock_timeout') AS timeout`;
  await sql`SELECT set_config('lock_timeout','2000ms',true)`;
  try {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`source:${workspaceID}`}, 0))`;
  } catch (cause) {
    if ((cause as { code?: string }).code !== "55P03") throw cause;
    throw new CommandError(
      "unavailable",
      "Native Source owner is busy. Keep your editor buffer and retry; compute was not started.",
    );
  }
  await sql`SELECT set_config('lock_timeout',${policy?.timeout ?? "0"},true)`;
}

export async function assertNoDirtySharedDocument(
  sql: DatabaseTransaction,
  workspaceID: string,
  operation: string,
  content: Uint8Array | undefined,
  sharedSave: boolean,
) {
  if (sharedSave || !["write", "rename", "delete"].includes(operation) || !content) return;
  const input = JSON.parse(new TextDecoder().decode(content)) as {
    path?: string;
    destination?: string;
  };
  if (typeof input.path !== "string") return;
  const paths = [input.path, ...(typeof input.destination === "string" ? [input.destination] : [])];
  const [dirty] = await drizzleTransaction(sql)
    .select({ path: workspaceSharedDocument.path })
    .from(workspaceSharedDocument)
    .where(
      and(
        eq(workspaceSharedDocument.workspaceId, workspaceID),
        ne(workspaceSharedDocument.syncState, "clean"),
        or(
          ...paths.map((path) =>
            or(
              eq(workspaceSharedDocument.path, path),
              expression`starts_with(${workspaceSharedDocument.path},${path}||'/')`,
            ),
          ),
        ),
      ),
    )
    .limit(1);
  if (dirty)
    throw new CommandError(
      "conflict",
      "Shared unsaved edits are retained for this path. Save or resolve the shared document instead of overwriting it.",
    );
}

export async function hasLiveDispatchBinding(
  sql: DatabaseTransaction,
  workspaceID: string,
  epoch: string,
  commission: Extract<SourceRoleFence, { mode: "dispatch" }>,
): Promise<boolean> {
  // One atomic admission predicate binds the live turn lease, writer,
  // OpenCode session and original native Source before fencing input.
  const [binding] = await sql`SELECT a.id FROM kabiro.runtime_attempt a
    JOIN kabiro.change change ON change.id=a.change_id AND change.runtime_attempt_id=a.id
      AND change.project_id=a.project_id
      AND change.writer_state='agent'
      AND (change.meta->>'writerTurnId')::uuid=${commission.turnID}::uuid AND change.writer_epoch=${epoch}::bigint
      AND change.session_runtime_attempt_id=a.id
      AND change.session_state='starting' AND NOT change.session_stop_pending
    JOIN kabiro.agent_turn turn ON turn.id=(change.meta->>'writerTurnId')::uuid AND turn.state='pending'
      AND turn.change_id=change.id AND turn.project_id=a.project_id
      AND turn.owner_token=${commission.ownerToken} AND turn.owner_expires_at>clock_timestamp()
      AND turn.coding_prompt_id IS NOT NULL
      AND turn.coding_runtime_attempt_id=a.id AND turn.coding_session_id=${commission.sessionID}
      AND change.opencode_session_id=turn.coding_session_id
      AND change.session_active_turn_id=turn.id
    JOIN kabiro.development_workspace workspace ON workspace.id=a.workspace_id
    WHERE a.id=${commission.attemptID} AND a.workspace_id=${workspaceID}
      AND a.state='ready' AND a.stop_intended_at IS NULL
      AND a.actor_uid IS NOT NULL AND a.delete_intended_at IS NULL AND a.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
        WHERE newer.workspace_id=a.workspace_id AND newer.generation>a.generation)`;
  return Boolean(binding);
}
