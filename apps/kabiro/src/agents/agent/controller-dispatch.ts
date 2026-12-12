import { and, eq, sql as expression, gt, inArray, isNotNull, isNull, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, candidateReview, change as changeTable, runtimeAttempt } from "#db/schema";
import { candidateReviewPermissions } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { personalGitStatus } from "#domain/workspace";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentTurnStore,
  type AgentUsageJournal,
  awaitConfiguredModel,
  awaitReadyChange,
  confirmNativeSession,
  type Database,
  type ExecuteTurn,
  type MonitorTurn,
  type RenewExecution,
  type RuntimeController,
  readCurrentChange,
} from "./controller-types";
import { bounded, readableError } from "./native-errors";
import {
  createOpenCodeClient,
  ensureOpenCodeMessageBoundary,
  installedOpenCodeSkillIDs,
  promptRecordedOpenCodeInput,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import { createChangeAgentTransport } from "./transport";
import {
  type AgentIntent,
  assertOpenCodeSessionMatches,
  type CurrentChange,
  connectTurnBrowserAndSources,
  type OpenCodeClient,
  type OpenCodeLocation,
  startExecutionRenewal,
  syncOpenCodeTurnGuidance,
} from "./turn-lifecycle";
import type { AgentTurnRecord } from "./turn-record";

export type AgentDispatchDeps = {
  database: Database;
  hub: RuntimeHub;
  runtime: RuntimeController;
  browser: AgentBrowser | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  activity: AgentActivity;
  renewExecution: RenewExecution;
  monitor: MonitorTurn;
};

const CAPACITY_RETRY_BASE_MS = 5_000;
const CAPACITY_RETRY_MAX_MS = 15_000;

export function createAgentDispatcher(deps: AgentDispatchDeps): {
  execute: ExecuteTurn;
  isStarting(turnID: string): boolean;
} {
  const {
    database,
    hub,
    runtime,
    browser,
    turns,
    admission,
    usageJournal,
    activity,
    renewExecution,
    monitor,
  } = deps;
  const starters = new Set<string>();
  const capacityRetries = new Map<string, ReturnType<typeof setTimeout>>();
  const capacityRetryAttempts = new Map<string, number>();

  function clearCapacityRetry(turnID: string) {
    const existing = capacityRetries.get(turnID);
    if (existing !== undefined) {
      clearTimeout(existing);
      capacityRetries.delete(turnID);
    }
    capacityRetryAttempts.delete(turnID);
  }

  function scheduleCapacityRetry(turnID: string) {
    if (activity.isClosed() || capacityRetries.has(turnID)) return;
    const attempt = capacityRetryAttempts.get(turnID) ?? 0;
    const delayMS = Math.min(CAPACITY_RETRY_BASE_MS * (attempt + 1), CAPACITY_RETRY_MAX_MS);
    capacityRetryAttempts.set(turnID, attempt + 1);
    const timer = setTimeout(() => {
      capacityRetries.delete(turnID);
      if (activity.isClosed()) return;
      activity.run(execute(turnID));
    }, delayMS);
    timer.unref?.();
    capacityRetries.set(turnID, timer);
  }

  activity.signal.addEventListener(
    "abort",
    () => {
      for (const timer of capacityRetries.values()) clearTimeout(timer);
      capacityRetries.clear();
      capacityRetryAttempts.clear();
    },
    { once: true },
  );

  async function readAttemptComputeWait(attemptID: string): Promise<string | null> {
    const [waiting] = await database.db
      .select({
        reason: expression<string | null>`${runtimeAttempt.meta}->>'computeWaitReason'`,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          expression`(${runtimeAttempt.meta}->>'computeWaitReason') IS NOT NULL`,
        ),
      );
    return waiting?.reason ?? null;
  }

  async function isWaitingForComputeCapacity(attemptID: string): Promise<boolean> {
    const [waiting] = await database.db
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          eq(runtimeAttempt.state, "starting"),
          expression`${runtimeAttempt.meta}->>'computeWaitReason' = 'compute-capacity'`,
        ),
      );
    return Boolean(waiting);
  }

  async function releaseForComputeWait(
    turnID: string,
    ownerToken: string,
    reason: string,
  ): Promise<null> {
    await turns.releasePending(turnID, ownerToken);
    if (reason === "compute-capacity") scheduleCapacityRetry(turnID);
    else clearCapacityRetry(turnID);
    return null;
  }

  async function installNativeSkills(
    attemptID: string,
    turnID: string,
    ownerToken: string,
    client: OpenCodeClient,
    location: OpenCodeLocation,
    intent: AgentIntent,
    skillRevisionIDs: readonly string[],
  ) {
    const manifest = intent.skillManifest;
    if (manifest.files.length > 0)
      await hub.parentOperation(
        attemptID,
        {
          operationId: `${attemptID}-skills-${manifest.digest}`,
          action: "skills-install",
          data: JSON.stringify(manifest),
        },
        async (send) => {
          if (!(await turns.validateExecution(turnID, ownerToken, async () => send())))
            throw new CommandError("conflict", "Build authority changed before skill installation");
        },
      );
    const expected = skillRevisionIDs.map((id) => `kabiro-${id}`).sort();
    for (let probe = 0; probe < 40; probe++) {
      const observed = installedOpenCodeSkillIDs((await client.skill.list({ location })).data);
      if (JSON.stringify(observed) === JSON.stringify(expected)) return;
      await Bun.sleep(250);
    }
    throw new Error("Native skills do not match the exact admitted packages");
  }

  async function prepareReviewApps(
    attemptID: string,
    turnID: string,
    ownerToken: string,
    intent: AgentIntent,
    current: CurrentChange,
    candidate: string,
  ) {
    const apps = current.declaredApps;
    const advertised = hub.appChannels(attemptID);
    if (apps.length !== advertised.length || apps.some((app) => !advertised.includes(app)))
      throw new CommandError("unavailable", "Review declared Apps are not connected");
    if (!apps.length) return;
    if (!runtime.processAction)
      throw new CommandError("unavailable", "Review App preparation is not configured");
    const beforeSend = async (send: () => void) => {
      if (
        !(await turns.validateExecution(turnID, ownerToken, async (sql) => {
          activity.signal.throwIfAborted();
          if (apps.some((app) => !hub.hasAppChannel(attemptID, app)))
            throw new CommandError("unavailable", "Review declared Apps are not connected");
          const [matched] = await sql`
            SELECT turn.id FROM kabiro.agent_turn turn
            JOIN kabiro.change change ON change.id=turn.change_id
            JOIN kabiro.runtime_attempt attempt ON attempt.id=turn.coding_runtime_attempt_id
            WHERE turn.id=${turnID} AND turn.coding_prompt_id IS NOT NULL
              AND turn.coding_session_id=${intent.sessionID}
              AND turn.coding_runtime_attempt_id=${attemptID} AND change.runtime_attempt_id=${attemptID}
              AND change.session_runtime_attempt_id=${attemptID} AND change.session_active_turn_id=${turnID}
              AND change.opencode_session_id=${intent.sessionID} AND change.session_state='starting'
              AND NOT change.session_stop_pending AND attempt.state='ready'
              AND turn.owner_token=${ownerToken} AND turn.owner_expires_at>clock_timestamp()
            FOR SHARE OF attempt,change`;
          if (!matched)
            throw new CommandError(
              "conflict",
              "Review Runtime Attempt changed before App preparation",
            );
          send();
        }))
      )
        throw new CommandError("conflict", "Review authority changed before App preparation");
    };
    const confirmCheckout = async () => {
      const status = await hub.parentOperation(
        attemptID,
        {
          operationId: crypto.randomUUID(),
          action: "workspace-git",
          data: JSON.stringify({ action: "status", branch: current.branchName }),
        },
        beforeSend,
      );
      const checkout = personalGitStatus.parse(JSON.parse(status.data ?? "null"));
      if (
        checkout.head !== candidate ||
        checkout.branch !== current.branchName ||
        checkout.files.length
      )
        throw new CommandError("conflict", "Review App needs the clean submitted candidate");
    };
    await confirmCheckout();
    // Non-watch commands still hold bootstrap code after submission.
    // Refresh before creating the independent Session. An unknown effect
    // leaves no Session for recovery to resume and is never replayed.
    const signal = AbortSignal.any([activity.signal, AbortSignal.timeout(nativeLifecycleWindowMS)]);
    for (const app of apps)
      await runtime.processAction(attemptID, app, "restart", {
        beforeSend,
        waitForReady: true,
        signal,
      });
    await confirmCheckout();
    if (!(await turns.validateExecution(turnID, ownerToken)))
      throw new CommandError("conflict", "Review authority changed during App preparation");
  }

  async function prepareTurnSession(
    turnID: string,
    ownerToken: string,
    changeID: string,
    attemptID: string,
    userID: string,
    intent: AgentIntent,
    isReview: boolean,
  ): Promise<boolean> {
    return database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [active] = await db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.id, turnID),
            eq(agentTurn.state, "pending"),
            eq(agentTurn.ownerToken, ownerToken),
            gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
          ),
        )
        .for("update");
      if (!active) return false;
      await db
        .update(agentTurn)
        .set({ codingRuntimeAttemptId: attemptID })
        .where(
          and(
            eq(agentTurn.id, turnID),
            isNotNull(agentTurn.codingPromptId),
            isNull(agentTurn.codingRuntimeAttemptId),
          ),
        );
      const implementationSessionID = isReview ? null : intent.sessionID;
      await db
        .update(changeTable)
        .set({
          sessionRuntimeAttemptId: attemptID,
          sessionCreatedBy: expression`COALESCE(${changeTable.sessionCreatedBy}, ${userID}::uuid)`,
          opencodeSessionId: intent.sessionID,
          sessionState: "starting",
          sessionActiveTurnId: turnID,
          sessionUpdatedAt: expression`now()`,
          meta: expression`${changeTable.meta} || jsonb_build_object(
            'sessionCreatedAt', COALESCE(${changeTable.meta}->>'sessionCreatedAt', now()::text),
            'sessionImplementationSessionId', COALESCE(${implementationSessionID}::text, ${changeTable.meta}->>'sessionImplementationSessionId', ${changeTable.opencodeSessionId}),
            'sessionImplementationSessionConfirmedAt', COALESCE(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt',
              CASE WHEN (${changeTable.meta}->>'sessionImplementationSessionId') IS NULL THEN ${changeTable.meta}->>'sessionNativeSessionConfirmedAt' END),
            'sessionNativeSessionConfirmedAt', CASE WHEN ${changeTable.opencodeSessionId} IS NOT DISTINCT FROM ${intent.sessionID}::text
              THEN ${changeTable.meta}->>'sessionNativeSessionConfirmedAt' END,
            'sessionActiveInboxId', NULL::text,
            'sessionLastError', NULL::text
          )`,
        })
        .where(eq(changeTable.id, changeID));
      await notifyChangeById(sql, changeID);
      return true;
    });
  }

  async function settleDispatchFailure(
    turnID: string,
    owned: AgentTurnRecord | null,
    dispatched: boolean,
    promptSubmitted: boolean,
    startupRejected: boolean,
    cause: unknown,
  ) {
    if (activity.isClosed() || !owned?.ownerToken || !("changeId" in owned.command)) return;
    const summary = bounded(readableError(cause), 2_000);
    let changed = dispatched
      ? await turns.settle(turnID, owned.ownerToken, "uncertain", summary)
      : (await turns.failPending(turnID, owned.ownerToken, summary)) ||
        (await turns.settle(turnID, owned.ownerToken, "failed", summary));
    if (!changed && startupRejected)
      changed = await turns.failUnboundStartup(turnID, owned.ownerToken, summary);
    if (!changed) return;
    // A pre-prompt failure never reaches the review tools or native
    // finish path. Settle only this still-current, unreported review.
    if (!promptSubmitted && owned.authority.mode === "build" && owned.authority.review) {
      const superseding = alias(candidateReview, "superseding_review");
      await database.db
        .update(candidateReview)
        .set({ state: "incomplete", completedAt: expression`now()` })
        .from(changeTable)
        .where(
          and(
            eq(candidateReview.id, owned.authority.review.reviewId),
            eq(candidateReview.turnId, turnID),
            eq(candidateReview.changeId, changeTable.id),
            eq(changeTable.id, owned.command.changeId),
            inArray(candidateReview.state, ["pending", "running"]),
            isNull(candidateReview.result),
            isNull(candidateReview.completedAt),
            isNull(changeTable.cancelRequestedAt),
            inArray(changeTable.state, ["starting", "active", "failed"]),
            notExists(
              database.db
                .select({ id: superseding.id })
                .from(superseding)
                .where(eq(superseding.supersedesId, candidateReview.id)),
            ),
          ),
        );
    }
    const lastError = dispatched
      ? `Execution outcome uncertain. Stop or resolve this turn before new Build work. ${summary}`
      : summary;
    await database.db
      .update(changeTable)
      .set({
        sessionState: "failed",
        meta: expression`${changeTable.meta} || jsonb_build_object('sessionLastError', ${lastError}::text)`,
        sessionUpdatedAt: expression`now()`,
      })
      .where(
        and(
          eq(changeTable.sessionActiveTurnId, turnID),
          inArray(changeTable.sessionState, ["starting", "working"]),
        ),
      );
    await notifyChangeById(database.db, owned.command.changeId);
  }

  async function ensureRuntimeAttemptStarted(
    changeID: string,
    userID: string,
    current: CurrentChange,
    markStartupRejected: () => void,
  ): Promise<{ current: CurrentChange; capacityWaiting: boolean }> {
    if (current.runtimeAttemptID && current.runtimeState === "ready") {
      return { current, capacityWaiting: false };
    }
    try {
      await runtime.startPersisted(changeID, userID);
      return { current: await readCurrentChange(database, changeID), capacityWaiting: false };
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "unavailable") {
        const updated = await readCurrentChange(database, changeID);
        if (
          updated.runtimeAttemptID &&
          (await isWaitingForComputeCapacity(updated.runtimeAttemptID))
        ) {
          return { current: updated, capacityWaiting: true };
        }
      }
      markStartupRejected();
      throw cause;
    }
  }

  async function prepareRuntimeAttempt(
    changeID: string,
    userID: string,
    turnID: string,
    ownerToken: string,
    intent: AgentIntent,
    isReview: boolean,
    markStartupRejected: () => void,
  ) {
    if (!(await turns.validateExecution(turnID, ownerToken)))
      throw new CommandError("conflict", "Build authority changed before runtime startup");
    const initial = await readCurrentChange(database, changeID);
    if (intent.attemptID && intent.attemptID !== initial.runtimeAttemptID) {
      throw new Error("The recorded runtime generation changed before Build dispatch");
    }
    const { current, capacityWaiting } = await ensureRuntimeAttemptStarted(
      changeID,
      userID,
      initial,
      markStartupRejected,
    );
    if (!current.runtimeAttemptID) throw new Error("Ticket Sandbox was not created");
    const attemptID = current.runtimeAttemptID;
    if (
      !(await prepareTurnSession(turnID, ownerToken, changeID, attemptID, userID, intent, isReview))
    ) {
      clearCapacityRetry(turnID);
      return null;
    }
    if (capacityWaiting) return releaseForComputeWait(turnID, ownerToken, "compute-capacity");
    const waitReason = await readAttemptComputeWait(attemptID);
    if (waitReason) return releaseForComputeWait(turnID, ownerToken, waitReason);
    clearCapacityRetry(turnID);
    return { attemptID, current };
  }

  async function submitPromptForTurn(
    owned: AgentTurnRecord,
    ownerToken: string,
    changeID: string,
    userID: string,
    attemptID: string,
    current: CurrentChange,
    intent: AgentIntent,
    markDispatched: () => void,
    markPromptSubmitted: () => void,
  ) {
    const turnID = owned.id;
    if (owned.authority.mode !== "build") return;
    const skillRevisionIDs = owned.authority.skillRevisionIds;
    const reviewAuthority = owned.authority.review;
    const change = await awaitReadyChange(database, changeID, turnID, attemptID, activity.isClosed);
    const client = createOpenCodeClient(
      createChangeAgentTransport(database, hub, change.runtimeAttemptID, turnID, ownerToken),
    );
    await awaitConfiguredModel(client, owned.authority.modelId, () =>
      activity.isClosed() ? Promise.resolve(false) : turns.validateExecution(turnID, ownerToken),
    );
    const { location } = await readOpenCodeWorkspace(client);
    // Review turns reuse the Change's Actor (whose read-only skill mount already holds
    // the Build turn's sealed skill packages) with candidateReviewPermissions denying
    // all skill tools, so Build skill installation/matching only applies to Build turns.
    if (!reviewAuthority) {
      await installNativeSkills(
        attemptID,
        turnID,
        ownerToken,
        client,
        location,
        intent,
        skillRevisionIDs,
      );
    }
    if (!(await turns.beginDispatch(turnID, ownerToken))) {
      throw new CommandError("conflict", "Build authority changed before dispatch");
    }
    markDispatched();
    if (reviewAuthority) {
      await prepareReviewApps(
        attemptID,
        turnID,
        ownerToken,
        intent,
        current,
        reviewAuthority.commitSha,
      );
    }
    const session = intent.bootstrap
      ? await client.session.create({
          id: intent.sessionID,
          title: intent.title,
          location,
          model: { providerID: "kabiro", id: owned.authority.modelId },
          permissions: reviewAuthority
            ? candidateReviewPermissions
            : [
                { action: "*", resource: "*", effect: "allow" },
                { action: "skill", resource: "*", effect: "deny" as const },
                ...skillRevisionIDs.map((id) => ({
                  action: "skill",
                  resource: `kabiro-${id}`,
                  effect: "allow" as const,
                })),
              ],
        })
      : await client.session.get({ sessionID: intent.sessionID });
    assertOpenCodeSessionMatches(
      session,
      {
        sessionID: intent.sessionID,
        directory: location.directory,
        modelID: owned.authority.modelId,
      },
      "The retained OpenCode session does not match its recorded configuration",
    );
    await confirmNativeSession(database, changeID, turnID, attemptID, intent.sessionID);
    if (!(await turns.validateExecution(turnID, ownerToken)))
      throw new CommandError("conflict", "Build authority changed before prompt submission");
    await ensureOpenCodeMessageBoundary(client, intent.sessionID);
    await usageJournal.prepare(turnID, client, intent.sessionID);
    await syncOpenCodeTurnGuidance(client, intent, Boolean(reviewAuthority));
    await connectTurnBrowserAndSources({
      browser,
      client,
      turnID,
      ownerToken,
      isReview: Boolean(reviewAuthority),
    });
    markPromptSubmitted();
    const inbox = await promptRecordedOpenCodeInput(client, intent, true);
    if (inbox.id !== intent.promptID) throw new Error("OpenCode returned another prompt identity");
    const running = await turns.markRunning(turnID, ownerToken, async (sql) => {
      const db = drizzleTransaction(sql);
      const rows = await db
        .update(changeTable)
        .set({
          sessionState: "working",
          meta: expression`${changeTable.meta} || jsonb_build_object(
            'sessionActiveInboxId', ${intent.promptID}::text,
            'sessionLastError', NULL::text
          )`,
          sessionUpdatedAt: expression`now()`,
        })
        .where(
          and(
            eq(changeTable.id, changeID),
            eq(changeTable.sessionState, "starting"),
            eq(changeTable.sessionActiveTurnId, turnID),
          ),
        )
        .returning({ id: changeTable.id });
      if (!rows[0])
        throw new CommandError("conflict", "Build ownership changed before recording dispatch");
      if (reviewAuthority?.reviewId)
        await db
          .update(candidateReview)
          .set({ state: "running" })
          .where(
            and(
              eq(candidateReview.id, reviewAuthority.reviewId),
              eq(candidateReview.turnId, turnID),
              eq(candidateReview.state, "pending"),
            ),
          );
      await notifyChangeById(sql, changeID);
    });
    if (!running) {
      // The accepted prompt may still be running, or Stop may already have
      // released this Session to another turn. Only settle our owned record;
      // a late response must never interrupt the Session's newer work.
      throw new CommandError("conflict", "Build authority changed after prompt acceptance");
    }
    // Keep the independent renewal timer alive while monitoring this exact turn.
    await monitor(changeID, userID, owned.id, ownerToken);
  }

  async function execute(turnID: string) {
    if (activity.isClosed() || starters.has(turnID)) return;
    starters.add(turnID);
    let dispatched = false;
    let promptSubmitted = false;
    let owned: AgentTurnRecord | null = null;
    let stopRenewal: (() => Promise<void>) | undefined;
    let startupRejected = false;
    try {
      // Branch creation is independently recovered. A recorded bootstrap waits
      // for that outcome without claiming a lease or dispatching any inference.
      const [branch] = await database.db
        .select({ state: changeTable.state })
        .from(agentTurn)
        .innerJoin(changeTable, eq(changeTable.id, agentTurn.changeId))
        .where(eq(agentTurn.id, turnID));
      if (branch?.state === "branch-pending") {
        clearCapacityRetry(turnID);
        return;
      }
      owned = await turns.claimPending(turnID);
      if (
        !owned?.ownerToken ||
        owned.authority.mode !== "build" ||
        !("changeId" in owned.command)
      ) {
        clearCapacityRetry(turnID);
        return;
      }
      const ownerToken = owned.ownerToken;
      const userID = owned.command.createdBy;
      const changeID = owned.command.changeId;
      const intent = await admission.intent(turnID);
      stopRenewal = startExecutionRenewal(activity, renewExecution, turnID, ownerToken);
      const ready = await prepareRuntimeAttempt(
        changeID,
        userID,
        turnID,
        ownerToken,
        intent,
        Boolean(owned.authority.review),
        () => {
          startupRejected = true;
        },
      );
      if (!ready) return;
      await submitPromptForTurn(
        owned,
        ownerToken,
        changeID,
        userID,
        ready.attemptID,
        ready.current,
        intent,
        () => {
          dispatched = true;
        },
        () => {
          promptSubmitted = true;
        },
      );
    } catch (cause) {
      clearCapacityRetry(turnID);
      await settleDispatchFailure(
        turnID,
        owned,
        dispatched,
        promptSubmitted,
        startupRejected,
        cause,
      );
    } finally {
      await stopRenewal?.();
      await browser?.closeTurn(turnID);
      starters.delete(turnID);
    }
  }

  return {
    execute,
    isStarting: (turnID: string) => starters.has(turnID),
  };
}
