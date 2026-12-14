import { and, eq, inArray, isNull, ne, notInArray, or, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  change as changeTable,
  runtimeAttempt,
  verification as verificationTable,
} from "#db/schema";
import {
  verificationChangeScope,
  verificationDiagnosisInput,
  verificationRepairInstructions,
} from "#domain/agent-execution";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { broadcastWorkerGateForChangeIn } from "../../agents/conversations/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";
import { bounded, type DrizzleDB } from "./controller-projection";

// Retry only a queued workflow whose environment failed before accepting work.
// Forgejo still owns the original run; this does not retry executed checks.
export async function retryVerificationBootstrap(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  _commandID: string,
  verificationID: string,
  runtimeAttemptID: string,
) {
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const locked = await lockChangeIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, locked.projectID);
    const [candidate] = await sql<
      {
        diagnosis: unknown;
      }[]
    >`SELECT NULLIF(verification.meta->'diagnosis', 'null'::jsonb) AS diagnosis
      FROM kabiro.verification verification
      JOIN kabiro.change change ON change.id=verification.change_id
        AND change.head_sha=verification.commit_sha
      JOIN kabiro.runtime_attempt attempt ON attempt.id=verification.runtime_attempt_id
        AND attempt.verification_id=verification.id AND attempt.state='stopped'
      WHERE verification.id=${verificationID} AND change.id=${changeID}
        AND change.state='active'
        AND (change.session_state IS NULL OR (change.session_state='committed' AND NOT change.session_stop_pending))
        AND ${submittedCandidate(sql)}
        AND verification.state='failed' AND verification.runtime_attempt_id=${runtimeAttemptID}
        AND (verification.meta->>'runnerId') IS NULL AND verification.action_run_id IS NOT NULL
        AND (verification.meta->>'repairPromptedAt') IS NULL AND verification.completed_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM kabiro.review_feedback WHERE change_id=change.id
          AND kind='thread' AND state<>'resolved')
      FOR UPDATE OF verification`;
    const diagnosis = verificationDiagnosisInput.safeParse(candidate?.diagnosis);
    if (
      !locked.available ||
      !candidate ||
      !diagnosis.success ||
      diagnosis.data.kind !== "execution-failed" ||
      diagnosis.data.runtimeAttemptId !== runtimeAttemptID ||
      diagnosis.data.jobs.length !== 0
    )
      throw new CommandError(
        "conflict",
        "Retry checks only after the failed queued environment is cleaned up and the current implementation is submitted",
      );
    await db
      .update(verificationTable)
      .set({
        state: "pending",
        runtimeAttemptId: null,
        summary: null,
        meta: query`${verificationTable.meta} || jsonb_build_object(
          'runnerUuid', NULL::text,
          'runnerToken', NULL::text,
          'diagnosis', NULL::jsonb,
          'retryablePredecessorAttemptId', ${runtimeAttemptID}::text
        )`,
        completedAt: null,
        updatedAt: query`now()`,
      })
      .where(eq(verificationTable.id, verificationID));
    await notifyChangeById(sql, changeID);
    return true;
  });
}

export const verificationWorkflowPath = ".forgejo/workflows/kabiro-verification.yml";
const workflowID = "kabiro-verification.yml";
const TERMINAL_RUN_STATUSES = new Set(["success", "failure", "cancelled", "skipped"]);
const TERMINAL_RUNTIME_STATES = new Set(["failed", "stopped"]);

type VerificationCandidate = {
  id: string;
  commitSHA: string | null;
  baseSHA: string;
  defaultBranch: string;
  userID: string;
};

type VerificationDiagnosis = ReturnType<typeof verificationDiagnosisInput.parse>;
type ForgeActionRun = Awaited<
  ReturnType<ReturnType<typeof createForgejoClient>["listActionRuns"]>
>[number];

function verificationRunnerName(verificationID: string) {
  return `kabiro-${verificationID.replaceAll("-", "").slice(0, 16)}`;
}

function runnerMetaPatch(registration: { id: number; uuid: string; token: string }) {
  return query`${verificationTable.meta} || jsonb_build_object(
    'runnerId', ${registration.id}::bigint,
    'runnerUuid', ${registration.uuid}::text,
    'runnerToken', ${registration.token}::text
  )`;
}

export type EphemeralRunnerRegistration = { id: number; uuid: string; token: string };

export async function registerEphemeralForgeRunner(options: {
  forge: Pick<ReturnType<typeof createForgejoClient>, "registerEphemeralRunner" | "deleteRunner">;
  repository: ForgeRepository;
  name: string;
  previousRunnerID?: number | null | undefined;
  persist: (registration: EphemeralRunnerRegistration) => Promise<boolean>;
  onRevokeFailure?: (registration: EphemeralRunnerRegistration) => Promise<void>;
}): Promise<EphemeralRunnerRegistration | null> {
  if (options.previousRunnerID) {
    await options.forge.deleteRunner(options.repository, options.previousRunnerID);
  }
  const registration = await options.forge.registerEphemeralRunner(
    options.repository,
    options.name,
  );
  if (await options.persist(registration)) return registration;
  try {
    await options.forge.deleteRunner(options.repository, registration.id);
  } catch (cause) {
    if (options.onRevokeFailure) await options.onRevokeFailure(registration);
    throw cause;
  }
  return null;
}

export async function teardownEphemeralRunnerResources(options: {
  stopRuntime?: (() => Promise<unknown>) | undefined;
  revokeRunner?: (() => Promise<unknown>) | undefined;
  swallowErrors?: boolean | undefined;
  stopLabel?: string | undefined;
}): Promise<void> {
  const swallow = options.swallowErrors ?? false;
  const tasks: Promise<unknown>[] = [];
  if (options.stopRuntime) {
    const task = options.stopRuntime();
    tasks.push(swallow ? task.catch(reportFailure(options.stopLabel ?? "Runtime stop")) : task);
  }
  if (options.revokeRunner) {
    const task = options.revokeRunner();
    tasks.push(swallow ? task.catch(() => {}) : task);
  }
  if (!tasks.length) return;
  const settled = await Promise.allSettled(tasks);
  if (!swallow) {
    const failed = settled.find((item) => item.status === "rejected");
    if (failed) throw failed.reason;
  }
}

export async function stopVerificationResources(
  deps: {
    db: Pick<DrizzleDB, "select" | "update" | "execute">;
    runtime: { stop(id: string): Promise<RuntimeAttemptView | null> };
    forge: Pick<ReturnType<typeof createForgejoClient>, "deleteRunner">;
  },
  repository: ForgeRepository,
  target: {
    id: string;
    runtimeAttemptID: string | null;
    runtimeState?: string | null | undefined;
    runnerID: string | null;
  },
  options?: { swallowErrors?: boolean },
): Promise<void> {
  const swallow = options?.swallowErrors ?? false;
  let stopRuntime: (() => Promise<unknown>) | undefined;
  if (target.runtimeAttemptID) {
    const attemptState =
      target.runtimeState !== undefined
        ? target.runtimeState
        : (
            await deps.db
              .select({ state: runtimeAttempt.state })
              .from(runtimeAttempt)
              .where(eq(runtimeAttempt.id, target.runtimeAttemptID))
          )[0]?.state;
    // Stop is durable intent, not completed cleanup. When swallowing errors in
    // Verification sweeps, avoid resetting retry policy on an already-stopping runtime.
    const skipStates = swallow ? ["stopping", "stopped"] : ["stopped"];
    if (attemptState && !skipStates.includes(attemptState)) {
      const attemptID = target.runtimeAttemptID;
      stopRuntime = () => deps.runtime.stop(attemptID);
    }
  }
  const revokeRunner = target.runnerID
    ? async () => {
        const runnerID = target.runnerID;
        if (!runnerID) return;
        await deps.forge.deleteRunner(repository, Number(runnerID));
        const [cleared] = await deps.db
          .update(verificationTable)
          .set({
            meta: query`${verificationTable.meta} || jsonb_build_object('runnerId', NULL::bigint)`,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(verificationTable.id, target.id),
              query`(${verificationTable.meta}->>'runnerId')::bigint = ${runnerID}::bigint`,
            ),
          )
          .returning({ changeId: verificationTable.changeId });
        if (cleared) await notifyChangeById(deps.db, cleared.changeId);
      }
    : undefined;
  return teardownEphemeralRunnerResources({
    stopRuntime,
    revokeRunner,
    swallowErrors: swallow,
    stopLabel: "Verification runtime stop",
  });
}

export function createDeliveryVerification(
  database: ReturnType<typeof createDatabase>,
  runtime: {
    startVerification(id: string, userID: string): Promise<RuntimeAttemptView | null>;
    stop(id: string): Promise<RuntimeAttemptView | null>;
  },
  forge: Pick<
    ReturnType<typeof createForgejoClient>,
    | "getFile"
    | "listActionRuns"
    | "diagnoseVerification"
    | "observeVerification"
    | "listFiles"
    | "registerEphemeralRunner"
    | "deleteRunner"
  >,
  agent: {
    prompt(
      changeID: string,
      text: string,
      userID: string,
      commandID: string,
      repair?: boolean,
    ): Promise<unknown>;
  },
  failedCorrections: (changeID: string) => Promise<number>,
) {
  const db = drizzleTransaction(database.client);

  function stopVerification(
    repository: ForgeRepository,
    verification: { id: string; runtimeAttemptID: string | null; runnerID: string | null },
  ): Promise<void> {
    return stopVerificationResources({ db, runtime, forge }, repository, verification, {
      swallowErrors: true,
    });
  }

  async function verificationCleanupConfirmed(verificationID: string): Promise<boolean> {
    const [confirmed] = await database.client`SELECT verification.id
      FROM kabiro.verification verification
      WHERE verification.id=${verificationID} AND (verification.meta->>'runnerId') IS NULL
        AND (verification.runtime_attempt_id IS NULL OR EXISTS(
          SELECT 1 FROM kabiro.runtime_attempt attempt
          WHERE attempt.id=verification.runtime_attempt_id AND attempt.state='stopped'
        ))`;
    return Boolean(confirmed);
  }

  function readVerification(changeID: string, commitSHA: string) {
    return db
      .select({
        id: verificationTable.id,
        state: verificationTable.state,
        actionRunID: query<string | null>`${verificationTable.actionRunId}::text`,
        runtimeAttemptID: verificationTable.runtimeAttemptId,
        runtimeState: runtimeAttempt.state,
        // Keep native precision; these are observations, not Date-based write tokens.
        runtimeUpdatedAt: query<string | null>`${runtimeAttempt.updatedAt}::text`,
        runtimeFailure: runtimeAttempt.failure,
        runnerID: query<string | null>`${verificationTable.meta}->>'runnerId'`,
        runnerUUID: query<string | null>`${verificationTable.meta}->>'runnerUuid'`,
        runnerToken: query<string | null>`${verificationTable.meta}->>'runnerToken'`,
        repairPromptedAt: query<string | null>`${verificationTable.meta}->>'repairPromptedAt'`,
        diagnosis: query<unknown>`NULLIF(${verificationTable.meta}->'diagnosis', 'null'::jsonb)`,
      })
      .from(verificationTable)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, verificationTable.runtimeAttemptId))
      .where(
        and(eq(verificationTable.changeId, changeID), eq(verificationTable.commitSha, commitSHA)),
      );
  }

  type VerificationRow = Awaited<ReturnType<typeof readVerification>>[number];

  async function isVerificationStillActive(verificationID: string): Promise<boolean> {
    const [current] = await database.client<Array<{ active: boolean }>>`
      SELECT EXISTS(SELECT 1 FROM kabiro.verification verification
        JOIN kabiro.change change ON change.id = verification.change_id
        JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
        WHERE verification.id = ${verificationID}
          AND verification.state NOT IN ('succeeded', 'cancelled')
          AND verification.commit_sha = change.head_sha
          AND change.state = 'active' AND change.cancel_requested_at IS NULL AND ticket.trashed_at IS NULL
          AND change.session_state IS DISTINCT FROM 'stopped' AND NOT change.session_stop_pending) AS active
    `;
    return current?.active === true;
  }

  async function ensureVerificationRecord(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    pullRequestNumber: number,
  ): Promise<VerificationRow | undefined> {
    const existing = await readVerification(change.id, commitSHA);
    if (existing[0]) return existing[0];

    const [candidateWorkflow, protectedWorkflow] = await Promise.all([
      forge.getFile(repository, verificationWorkflowPath, commitSHA),
      forge.getFile(repository, verificationWorkflowPath, change.defaultBranch),
    ]);
    if (candidateWorkflow !== protectedWorkflow) {
      throw new Error("Change modifies the protected Kabiro Verification workflow");
    }
    const verificationID = crypto.randomUUID();
    await database.client.begin(async (sql) => {
      const active = await sql<Array<{ id: string }>>`
        SELECT change.id FROM kabiro.change change JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
        WHERE change.id = ${change.id} AND change.state = 'active' AND change.cancel_requested_at IS NULL
          AND ticket.trashed_at IS NULL
          AND change.session_state IS DISTINCT FROM 'stopped' AND NOT change.session_stop_pending
        FOR UPDATE OF change, ticket
      `;
      if (!active[0]) return;
      const inserted = await drizzleTransaction(sql)
        .insert(verificationTable)
        .values({
          id: verificationID,
          changeId: change.id,
          commitSha: commitSHA,
          pullRequestNumber,
          createdBy: change.userID,
        })
        .onConflictDoNothing({
          target: [verificationTable.changeId, verificationTable.commitSha],
        })
        .returning({ id: verificationTable.id });
      if (inserted.length > 0) await notifyChangeById(sql, change.id);
    });
    return (await readVerification(change.id, commitSHA))[0];
  }

  async function bindActionRun(
    verification: VerificationRow,
    actionRun: ForgeActionRun,
  ): Promise<void> {
    if (verification.actionRunID) return;
    const [bound] = await db
      .update(verificationTable)
      .set({
        actionRunId: actionRun.id,
        actionRunUrl: actionRun.url,
        updatedAt: query`now()`,
      })
      .where(and(eq(verificationTable.id, verification.id), isNull(verificationTable.actionRunId)))
      .returning({ changeId: verificationTable.changeId });
    if (bound) await notifyChangeById(db, bound.changeId);
    verification.actionRunID = String(actionRun.id);
  }

  async function observeSuccessReceipt(
    repository: ForgeRepository,
    actionRunID: number,
    change: VerificationCandidate,
    commitSHA: string,
  ) {
    const receipt = await forge.observeVerification(repository, actionRunID, commitSHA);
    if (receipt.status !== "success" && receipt.status !== "unknown") return null;
    try {
      const [before, after] = await Promise.all([
        forge.listFiles(repository, change.baseSHA),
        forge.listFiles(repository, commitSHA),
      ]);
      receipt.changes = verificationChangeScope(change.baseSHA, before, after);
    } catch {
      receipt.changes = null;
    }
    return receipt;
  }

  async function resolvePersistedDiagnosis(
    verification: VerificationRow,
    recorded: { diagnosis: unknown } | undefined,
  ): Promise<VerificationDiagnosis | null> {
    // A competing reconciler may have saved another observed attempt.
    // The correction must use the saved packet, never this process's later read.
    const persisted =
      recorded ??
      (verification.diagnosis
        ? verification
        : (
            await db
              .select({
                diagnosis: query<unknown>`NULLIF(${verificationTable.meta}->'diagnosis', 'null'::jsonb)`,
              })
              .from(verificationTable)
              .where(eq(verificationTable.id, verification.id))
          )[0]);
    return persisted?.diagnosis ? verificationDiagnosisInput.parse(persisted.diagnosis) : null;
  }

  async function triggerAutomaticRepair(
    change: VerificationCandidate,
    commitSHA: string,
    verification: VerificationRow,
    actionRunURL: string,
    diagnosis: VerificationDiagnosis,
  ): Promise<void> {
    if (!(await isVerificationStillActive(verification.id))) return;
    const sessions = await db
      .select({ state: changeTable.sessionState })
      .from(changeTable)
      .where(eq(changeTable.id, change.id));
    if (sessions[0]?.state !== "committed") return;
    if ((await failedCorrections(change.id)) >= 3) {
      await database.client
        .begin((tx) =>
          broadcastWorkerGateForChangeIn(tx, {
            changeId: change.id,
            gate: "blocked",
            gateKey: `blocked:${change.id}:${verification.id}`,
            summary: "Verification failed 3 times. Review the failures and resume Build manually.",
          }),
        )
        .catch((cause) => reportFailure("delivery.broadcast-blocked", cause));
      throw new Error(
        "Automatic repair paused after three failed Verifications. Review the failures and resume Build manually.",
      );
    }
    await agent.prompt(
      change.id,
      verificationRepairInstructions({
        verificationId: verification.id,
        commit: commitSHA,
        runURL: actionRunURL,
        diagnosis,
      }),
      change.userID,
      verification.id,
      true,
    );
    const repaired = await db
      .update(verificationTable)
      .set({
        meta: query`${verificationTable.meta} || jsonb_build_object('repairPromptedAt', now()::text)`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(verificationTable.id, verification.id),
          query`(${verificationTable.meta}->>'repairPromptedAt') IS NULL`,
        ),
      )
      .returning({ id: verificationTable.id });
    if (repaired.length > 0) await notifyChangeById(db, change.id);
  }

  async function recordCompletedVerification(
    verificationID: string,
    succeeded: boolean,
    summary: string,
    diagnosis: VerificationDiagnosis | null,
    receipt: Awaited<ReturnType<typeof observeSuccessReceipt>>,
  ) {
    const [recorded] = await db
      .update(verificationTable)
      .set({
        state: succeeded ? "succeeded" : "failed",
        summary: bounded(summary),
        meta: query`${verificationTable.meta} || jsonb_build_object('diagnosis', CASE WHEN ${succeeded} THEN
          CASE WHEN octet_length((COALESCE(NULLIF(${verificationTable.meta}->'diagnosis', 'null'::jsonb),'{}'::jsonb) || ${JSON.stringify({ receipt })}::jsonb)::text)<=24000
            THEN COALESCE(NULLIF(${verificationTable.meta}->'diagnosis', 'null'::jsonb),'{}'::jsonb) || ${JSON.stringify({ receipt })}::jsonb ELSE NULLIF(${verificationTable.meta}->'diagnosis', 'null'::jsonb) END
          ELSE ${diagnosis ? JSON.stringify(diagnosis) : null}::jsonb END)`,
        completedAt: query`now()`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(verificationTable.id, verificationID),
          notInArray(verificationTable.state, ["succeeded", "cancelled"]),
          or(
            query`NULLIF(${verificationTable.meta}->'diagnosis', 'null'::jsonb) IS NULL`,
            query`${succeeded}`,
          ),
        ),
      )
      .returning({
        changeId: verificationTable.changeId,
        diagnosis: query<unknown>`NULLIF(${verificationTable.meta}->'diagnosis', 'null'::jsonb)`,
      });
    if (recorded) await notifyChangeById(db, recorded.changeId);
    return recorded;
  }

  async function finalizeCompletedVerification(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRunURL: string,
    succeeded: boolean,
    recorded: { diagnosis: unknown } | undefined,
  ): Promise<void> {
    if (succeeded && recorded) {
      await database.client
        .begin((tx) =>
          broadcastWorkerGateForChangeIn(tx, {
            changeId: change.id,
            gate: "ready-for-review",
            gateKey: `ready-for-review:${change.id}:${verification.id}`,
            summary: "Checks passed — ready for review.",
          }),
        )
        .catch((cause) => reportFailure("delivery.broadcast-review", cause));
    }
    const persistedDiagnosis = succeeded
      ? null
      : await resolvePersistedDiagnosis(verification, recorded);
    await stopVerification(repository, verification);
    // The next Build/Review has its own private Docker state. Wait for the
    // previous runtime's confirmed cleanup, not just its completed checks.
    if (!(await verificationCleanupConfirmed(verification.id))) return;
    if (
      !succeeded &&
      persistedDiagnosis?.kind === "check-failed" &&
      !verification.repairPromptedAt
    ) {
      await triggerAutomaticRepair(
        change,
        commitSHA,
        verification,
        actionRunURL,
        persistedDiagnosis,
      );
    }
  }

  async function settleCompletedActionRun(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRun: ForgeActionRun,
  ): Promise<void> {
    const succeeded = actionRun.status === "success";
    const diagnosis = succeeded
      ? null
      : verificationDiagnosisInput.parse(
          verification.diagnosis ??
            (await forge.diagnoseVerification(repository, actionRun.id, commitSHA)),
        );
    if (diagnosis?.kind === "pending" || !(await isVerificationStillActive(verification.id))) {
      return;
    }
    if (!succeeded && !diagnosis) throw new Error("Failed Verification requires its diagnosis");

    // Reuse the compact observation column, preserving historical failure diagnosis.
    // No new log store, workflow scheduler or agent-authored result authority.
    const receipt = succeeded
      ? await observeSuccessReceipt(repository, actionRun.id, change, commitSHA)
      : null;
    if (succeeded && !receipt) return;
    if (!(await isVerificationStillActive(verification.id))) return;

    const summary = diagnosis
      ? diagnosis.summary
      : `Forgejo Actions passed ${commitSHA.slice(0, 12)}.${receipt?.complete ? "" : " Detailed check observations are incomplete."}`;
    const recorded = await recordCompletedVerification(
      verification.id,
      succeeded,
      summary,
      diagnosis,
      receipt,
    );
    await finalizeCompletedVerification(
      change,
      commitSHA,
      repository,
      verification,
      actionRun.url,
      succeeded,
      recorded,
    );
  }

  async function recordRuntimeEnvironmentFailure(
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRunStatus: string,
  ): Promise<void> {
    if (!verification.runtimeAttemptID) return;
    const diagnosis = verificationDiagnosisInput.parse({
      kind: "execution-failed",
      summary: bounded(
        `Verification environment is unavailable. ${
          verification.runtimeFailure ??
          "The recorded runtime ended before the queued checks were accepted."
        }`,
        1_000,
      ),
      // Only a still-queued workflow proves that checks have not executed.
      // An interrupted running job keeps an unknown execution outcome.
      ...(actionRunStatus === "waiting" ? { runtimeAttemptId: verification.runtimeAttemptID } : {}),
      jobs: [],
    });
    const [failed] = await db
      .update(verificationTable)
      .set({
        state: "failed",
        meta: query`${verificationTable.meta} || jsonb_build_object('diagnosis', ${JSON.stringify(diagnosis)}::jsonb)`,
        summary: diagnosis.summary,
        completedAt: query`now()`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(verificationTable.id, verification.id),
          eq(verificationTable.runtimeAttemptId, verification.runtimeAttemptID),
          inArray(verificationTable.state, ["pending", "runner-starting", "running"]),
        ),
      )
      .returning({ changeId: verificationTable.changeId });
    if (failed) await notifyChangeById(db, failed.changeId);
    await stopVerification(repository, verification);
  }

  async function ensureEphemeralRunner(
    change: VerificationCandidate,
    repository: ForgeRepository,
    verification: VerificationRow,
  ): Promise<boolean> {
    if (verification.runnerID && verification.runnerUUID && verification.runnerToken) return true;
    if (!(await isVerificationStillActive(verification.id))) return false;
    const registration = await registerEphemeralForgeRunner({
      forge,
      repository,
      name: verificationRunnerName(verification.id),
      previousRunnerID: verification.runnerID ? Number(verification.runnerID) : null,
      persist: async (reg) => {
        const saved = await db
          .update(verificationTable)
          .set({ meta: runnerMetaPatch(reg), updatedAt: query`now()` })
          .where(
            and(
              eq(verificationTable.id, verification.id),
              query`(${verificationTable.meta}->>'runnerId')::bigint IS NOT DISTINCT FROM ${verification.runnerID}::bigint`,
              inArray(verificationTable.state, ["pending", "runner-starting", "running"]),
              query`EXISTS(SELECT 1 FROM kabiro.change change JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
                WHERE change.id = ${change.id} AND change.state = 'active' AND change.cancel_requested_at IS NULL AND ticket.trashed_at IS NULL
                AND change.session_state IS DISTINCT FROM 'stopped' AND NOT change.session_stop_pending)`,
            ),
          );
        return saved.count === 1;
      },
      // Retain a late external outcome so cancellation can retry revocation.
      onRevokeFailure: async (reg) => {
        await db
          .update(verificationTable)
          .set({ meta: runnerMetaPatch(reg), updatedAt: query`now()` })
          .where(
            and(
              eq(verificationTable.id, verification.id),
              eq(verificationTable.state, "cancelled"),
              or(
                query`(${verificationTable.meta}->>'runnerId') IS NULL`,
                query`(${verificationTable.meta}->>'runnerId')::bigint = ${verification.runnerID}::bigint`,
              ),
            ),
          );
      },
    });
    if (!registration) return false;
    await notifyChangeById(db, change.id);
    verification.runnerID = String(registration.id);
    verification.runnerUUID = registration.uuid;
    verification.runnerToken = registration.token;
    return true;
  }

  async function ensureActiveVerificationRuntime(
    change: VerificationCandidate,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRunStatus: string,
  ): Promise<void> {
    // Keep observing the exact Forgejo run: a later native success may be
    // authoritative even after infrastructure failure. Observation alone must
    // never register another runner or replace its failed environment.
    const heldFailure =
      verification.state === "failed" &&
      (() => {
        const parsed = verificationDiagnosisInput.safeParse(verification.diagnosis);
        return !parsed.success || parsed.data.kind !== "check-failed";
      })();
    const staleReadyRuntime =
      actionRunStatus === "waiting" &&
      verification.runtimeState === "ready" &&
      Boolean(verification.runtimeUpdatedAt) &&
      Date.now() - new Date(verification.runtimeUpdatedAt ?? 0).getTime() > 45_000;
    if (heldFailure || staleReadyRuntime) {
      await stopVerification(repository, verification);
      return;
    }
    if (
      verification.runtimeAttemptID &&
      TERMINAL_RUNTIME_STATES.has(verification.runtimeState ?? "")
    ) {
      await recordRuntimeEnvironmentFailure(repository, verification, actionRunStatus);
      return;
    }
    if (!(await ensureEphemeralRunner(change, repository, verification))) return;
    if (!(await isVerificationStillActive(verification.id))) return;
    // Continue the commissioned bootstrap against its exact retained Attempt.
    // This also settles its completed Coding predecessor after process restart;
    // startVerification cannot implicitly replace a stopped/failed Attempt.
    await runtime.startVerification(verification.id, change.userID);
    const nextState = actionRunStatus === "running" ? "running" : "runner-starting";
    const started = await db
      .update(verificationTable)
      .set({
        state: nextState,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(verificationTable.id, verification.id),
          inArray(verificationTable.state, ["pending", "runner-starting", "running"]),
          ne(verificationTable.state, nextState),
        ),
      )
      .returning({ id: verificationTable.id });
    if (started.length > 0) await notifyChangeById(db, change.id);
  }

  async function ensureVerification(
    change: VerificationCandidate,
    repository: ForgeRepository,
    pullRequest: { number: number; headSha: string; merged: boolean },
  ): Promise<void> {
    if (!change.commitSHA || pullRequest.headSha !== change.commitSHA || pullRequest.merged) return;
    const commitSHA = change.commitSHA;
    const verification = await ensureVerificationRecord(
      change,
      commitSHA,
      repository,
      pullRequest.number,
    );
    if (!verification || verification.state === "cancelled") return;
    if (verification.state === "succeeded") {
      await stopVerification(repository, verification);
      return;
    }

    const actionRun = (await forge.listActionRuns(repository, commitSHA)).find(
      (run) =>
        run.workflowID === workflowID &&
        run.event === "pull_request" &&
        (!verification.actionRunID || String(run.id) === verification.actionRunID),
    );
    if (!actionRun || !(await isVerificationStillActive(verification.id))) return;
    await bindActionRun(verification, actionRun);

    if (TERMINAL_RUN_STATUSES.has(actionRun.status)) {
      await settleCompletedActionRun(change, commitSHA, repository, verification, actionRun);
      return;
    }
    await ensureActiveVerificationRuntime(change, repository, verification, actionRun.status);
  }

  async function cancelVerifications(
    changeID: string,
    repository: ForgeRepository,
    keepCommitSHA: string | null = null,
  ): Promise<void> {
    const verifications = await db
      .update(verificationTable)
      .set({
        state: "cancelled",
        completedAt: query`COALESCE(${verificationTable.completedAt}, now())`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(verificationTable.changeId, changeID),
          query`(${keepCommitSHA}::text IS NULL OR (
          ${verificationTable.commitSha} <> ${keepCommitSHA}
          AND ${keepCommitSHA} = (
            SELECT head_sha FROM kabiro.change WHERE id = ${verificationTable.changeId}
          )
        ))`,
          query`(${verificationTable.state} IN ('pending', 'runner-starting', 'running') OR (
          ${verificationTable.state} = 'cancelled' AND ((${verificationTable.meta}->>'runnerId') IS NOT NULL OR EXISTS (
            SELECT 1 FROM kabiro.runtime_attempt attempt
            WHERE attempt.id = ${verificationTable.runtimeAttemptId}
              AND attempt.state NOT IN ('stopped', 'failed')
          ))
        ))`,
        ),
      )
      .returning({
        id: verificationTable.id,
        runtimeAttemptID: verificationTable.runtimeAttemptId,
        runnerID: query<string | null>`${verificationTable.meta}->>'runnerId'`,
      });
    if (verifications.length > 0) await notifyChangeById(db, changeID);
    for (const verification of verifications) await stopVerification(repository, verification);
  }

  async function revokeRetainedRunners(
    changeID: string,
    repository: ForgeRepository,
  ): Promise<void> {
    const retained = await db
      .select({
        id: verificationTable.id,
        runtimeAttemptID: verificationTable.runtimeAttemptId,
        runnerID: query<string | null>`${verificationTable.meta}->>'runnerId'`,
      })
      .from(verificationTable)
      .where(
        and(
          eq(verificationTable.changeId, changeID),
          query`(${verificationTable.meta}->>'runnerId') IS NOT NULL`,
        ),
      );
    for (const verification of retained) await stopVerification(repository, verification);
    const [remaining] = await db
      .select({ id: verificationTable.id })
      .from(verificationTable)
      .where(
        and(
          eq(verificationTable.changeId, changeID),
          query`(${verificationTable.meta}->>'runnerId') IS NOT NULL`,
        ),
      )
      .limit(1);
    if (remaining) throw new Error("Verification runner revocation is not confirmed");
  }

  return {
    ensure: ensureVerification,
    cancel: cancelVerifications,
    cleanupConfirmed: verificationCleanupConfirmed,
    revokeRetainedRunners,
  };
}
