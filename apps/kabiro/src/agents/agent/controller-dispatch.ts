import { and, eq, sql as expression, gt, inArray, isNull, notExists } from "drizzle-orm";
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
  markSessionFailedIn,
  type RenewExecution,
  type RuntimeController,
  readCurrentChange,
} from "./controller-types";
import { bounded, readableError } from "./native-errors";
import {
  createOpenCodeClient,
  ensureOpenCodeMessageBoundary,
  promptRecordedOpenCodeInput,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import { createChangeAgentTransport } from "./transport";
import {
  type AgentIntent,
  assertOpenCodeSessionMatches,
  type CurrentChange,
  prepareOpenCodeTurnSession,
  startExecutionRenewal,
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
  const capacityRetries = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout> | undefined; attempts: number }
  >();

  function clearCapacityRetry(turnID: string) {
    const entry = capacityRetries.get(turnID);
    if (entry?.timer !== undefined) clearTimeout(entry.timer);
    capacityRetries.delete(turnID);
  }

  function scheduleCapacityRetry(turnID: string) {
    const existing = capacityRetries.get(turnID);
    if (activity.isClosed() || existing?.timer !== undefined) return;
    const attempts = (existing?.attempts ?? 0) + 1;
    const timer = setTimeout(
      () => {
        const current = capacityRetries.get(turnID);
        if (current) current.timer = undefined;
        if (!activity.isClosed()) activity.run(execute(turnID));
      },
      Math.min(5_000 * attempts, 15_000),
    );
    timer.unref?.();
    capacityRetries.set(turnID, { timer, attempts });
  }

  activity.signal.addEventListener(
    "abort",
    () => {
      for (const { timer } of capacityRetries.values()) {
        if (timer !== undefined) clearTimeout(timer);
      }
      capacityRetries.clear();
    },
    { once: true },
  );

  async function readAttemptComputeWait(attemptID: string) {
    const [row] = await database.db
      .select({
        state: runtimeAttempt.state,
        reason: expression<string | null>`${runtimeAttempt.meta}->>'computeWaitReason'`,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          expression`(${runtimeAttempt.meta}->>'computeWaitReason') IS NOT NULL`,
        ),
      );
    return row ?? null;
  }

  async function releaseForComputeWait(turnID: string, ownerToken: string, reason: string) {
    await turns.releasePending(turnID, ownerToken);
    if (reason === "compute-capacity") scheduleCapacityRetry(turnID);
    else clearCapacityRetry(turnID);
    return null;
  }

  async function installNativeSkills(attemptID: string, intent: AgentIntent) {
    const manifest = intent.skillManifest;
    if (manifest.files.length === 0) return;
    await hub.parentOperation(attemptID, {
      operationId: `${attemptID}-skills-${manifest.digest}`,
      action: "skills-install",
      data: JSON.stringify(manifest),
    });
  }

  async function prepareReviewApps(attemptID: string, current: CurrentChange, candidate: string) {
    const apps = current.declaredApps;
    const advertised = hub.appChannels(attemptID);
    if (apps.length !== advertised.length || apps.some((app) => !advertised.includes(app))) {
      throw new CommandError("unavailable", "Review declared Apps are not connected");
    }
    if (!apps.length) return;
    const processAction = runtime.processAction;
    if (!processAction) {
      throw new CommandError("unavailable", "Review App preparation is not configured");
    }
    const status = await hub.parentOperation(attemptID, {
      operationId: crypto.randomUUID(),
      action: "workspace-git",
      data: JSON.stringify({ action: "status", branch: current.branchName }),
    });
    const checkout = personalGitStatus.parse(JSON.parse(status.data ?? "null"));
    if (
      checkout.head !== candidate ||
      checkout.branch !== current.branchName ||
      checkout.files.length
    ) {
      throw new CommandError("conflict", "Review App needs the clean submitted candidate");
    }
    const signal = AbortSignal.any([activity.signal, AbortSignal.timeout(nativeLifecycleWindowMS)]);
    await Promise.all(
      apps.map((app) => processAction(attemptID, app, "restart", { waitForReady: true, signal })),
    );
  }

  function prepareTurnSession(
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
        .update(agentTurn)
        .set({
          codingRuntimeAttemptId: expression`CASE WHEN ${agentTurn.codingPromptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} IS NULL THEN ${attemptID}::uuid ELSE ${agentTurn.codingRuntimeAttemptId} END`,
        })
        .where(
          and(
            eq(agentTurn.id, turnID),
            eq(agentTurn.state, "pending"),
            eq(agentTurn.ownerToken, ownerToken),
            gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
          ),
        )
        .returning({ id: agentTurn.id });
      if (!active) return false;
      const implSessionID = isReview ? null : intent.sessionID;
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
            'sessionImplementationSessionId', COALESCE(${implSessionID}::text, ${changeTable.meta}->>'sessionImplementationSessionId', ${changeTable.opencodeSessionId}),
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
    flags: { dispatched: boolean; promptSubmitted: boolean; startupRejected: boolean },
    cause: unknown,
  ) {
    if (activity.isClosed() || !owned?.ownerToken || !("changeId" in owned.command)) return;
    const changeID = owned.command.changeId;
    const summary = bounded(readableError(cause), 2_000);
    const markFailedIn = (sql: Parameters<typeof markSessionFailedIn>[0]) =>
      markSessionFailedIn(
        sql,
        changeID,
        summary,
        and(
          eq(changeTable.id, changeID),
          eq(changeTable.sessionActiveTurnId, turnID),
          inArray(changeTable.sessionState, ["starting", "working"]),
        ),
        true,
      );
    let changed = flags.dispatched
      ? await turns.settle(turnID, owned.ownerToken, "failed", summary, undefined, markFailedIn)
      : (await turns.failPending(turnID, owned.ownerToken, summary, markFailedIn)) ||
        (await turns.settle(turnID, owned.ownerToken, "failed", summary, undefined, markFailedIn));
    if (!changed && flags.startupRejected) {
      changed = await turns.failUnboundStartup(turnID, owned.ownerToken, summary);
      if (changed) await markFailedIn(database.client);
    }
    if (
      !changed ||
      flags.promptSubmitted ||
      owned.authority.mode !== "build" ||
      !owned.authority.review
    ) {
      return;
    }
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
          eq(changeTable.id, changeID),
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

  async function ensureStarted(
    changeID: string,
    userID: string,
    initial: CurrentChange,
    flags: { startupRejected: boolean },
  ) {
    if (initial.runtimeAttemptID && initial.runtimeState === "ready") {
      return { current: initial, capacityWaiting: false };
    }
    try {
      await runtime.startPersisted(changeID, userID);
      return { current: await readCurrentChange(database, changeID), capacityWaiting: false };
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "unavailable") {
        const updated = await readCurrentChange(database, changeID);
        const wait = updated.runtimeAttemptID
          ? await readAttemptComputeWait(updated.runtimeAttemptID)
          : null;
        if (wait?.state === "starting" && wait.reason === "compute-capacity") {
          return { current: updated, capacityWaiting: true };
        }
      }
      flags.startupRejected = true;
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
    flags: { startupRejected: boolean },
  ) {
    if (!(await turns.validateExecution(turnID, ownerToken))) {
      throw new CommandError("conflict", "Build authority changed before runtime startup");
    }
    const initial = await readCurrentChange(database, changeID);
    if (initial.changeState === "starting" && !initial.runtimeAttemptID) {
      await turns.releasePending(turnID, ownerToken);
      clearCapacityRetry(turnID);
      return null;
    }
    if (intent.attemptID && intent.attemptID !== initial.runtimeAttemptID) {
      throw new Error("The recorded runtime generation changed before Build dispatch");
    }
    const { current, capacityWaiting } = await ensureStarted(changeID, userID, initial, flags);
    if (!current.runtimeAttemptID) throw new Error("Ticket Sandbox was not created");
    const attemptID = current.runtimeAttemptID;
    if (
      !(await prepareTurnSession(turnID, ownerToken, changeID, attemptID, userID, intent, isReview))
    ) {
      clearCapacityRetry(turnID);
      return null;
    }
    if (capacityWaiting) return releaseForComputeWait(turnID, ownerToken, "compute-capacity");
    const wait = await readAttemptComputeWait(attemptID);
    if (wait?.reason) return releaseForComputeWait(turnID, ownerToken, wait.reason);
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
    flags: { dispatched: boolean; promptSubmitted: boolean },
  ) {
    const turnID = owned.id;
    if (owned.authority.mode !== "build") return;
    const { skillRevisionIds, review: reviewAuthority, modelId } = owned.authority;
    const readyChange = await awaitReadyChange(
      database,
      changeID,
      turnID,
      attemptID,
      activity.isClosed,
      hub,
      activity.signal,
    );
    const client = createOpenCodeClient(
      createChangeAgentTransport(database, hub, readyChange.runtimeAttemptID, turnID, ownerToken),
    );
    await awaitConfiguredModel(client, modelId, () =>
      activity.isClosed() ? Promise.resolve(false) : turns.validateExecution(turnID, ownerToken),
    );
    const { location } = await readOpenCodeWorkspace(client);
    if (!reviewAuthority) {
      await installNativeSkills(attemptID, intent);
    }
    if (!(await turns.beginDispatch(turnID, ownerToken))) {
      throw new CommandError("conflict", "Build authority changed before dispatch");
    }
    flags.dispatched = true;
    if (reviewAuthority) {
      await prepareReviewApps(attemptID, current, reviewAuthority.commitSha);
    }
    const session = intent.bootstrap
      ? await client.session.create({
          id: intent.sessionID,
          title: intent.title,
          location,
          model: { providerID: "kabiro", id: modelId },
          permissions: reviewAuthority
            ? [
                ...candidateReviewPermissions,
                { action: "question", resource: "*", effect: "deny" as const },
              ]
            : [
                { action: "*", resource: "*", effect: "allow" },
                { action: "skill", resource: "*", effect: "deny" as const },
                ...skillRevisionIds.map((id) => ({
                  action: "skill",
                  resource: `kabiro-${id}`,
                  effect: "allow" as const,
                })),
                { action: "question", resource: "*", effect: "deny" as const },
              ],
        })
      : await client.session.get({ sessionID: intent.sessionID });
    assertOpenCodeSessionMatches(
      session,
      { sessionID: intent.sessionID, directory: location.directory, modelID: modelId },
      "The retained OpenCode session does not match its recorded configuration",
    );
    await prepareOpenCodeTurnSession({
      client,
      intent,
      browser,
      turnID,
      ownerToken,
      isReview: Boolean(reviewAuthority),
      confirmSession: () =>
        confirmNativeSession(database, changeID, turnID, attemptID, intent.sessionID),
      afterConfirm: async () => {
        await Promise.all([
          ensureOpenCodeMessageBoundary(client, intent.sessionID, session),
          usageJournal.prepare(turnID, client, intent.sessionID),
        ]);
      },
    });
    flags.promptSubmitted = true;
    const inbox = await promptRecordedOpenCodeInput(client, intent, true);
    if (inbox.id !== intent.promptID) throw new Error("OpenCode returned another prompt identity");
    const running = await turns.markRunning(turnID, ownerToken, async (sql) => {
      const db = drizzleTransaction(sql);
      const [row] = await db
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
      if (!row)
        throw new CommandError("conflict", "Build ownership changed before recording dispatch");
      if (reviewAuthority?.reviewId) {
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
      }
      await notifyChangeById(sql, changeID);
    });
    if (!running)
      throw new CommandError("conflict", "Build authority changed after prompt acceptance");
    await monitor(changeID, userID, owned.id, ownerToken, {
      promptID: intent.promptID,
      sessionID: intent.sessionID,
    });
  }

  async function execute(turnID: string) {
    if (activity.isClosed() || starters.has(turnID)) return;
    starters.add(turnID);
    const flags = { dispatched: false, promptSubmitted: false, startupRejected: false };
    let owned: AgentTurnRecord | null = null;
    let stopRenewal: (() => Promise<void>) | undefined;
    try {
      owned = await turns.claimPending(turnID);
      if (
        !owned?.ownerToken ||
        owned.authority.mode !== "build" ||
        !("changeId" in owned.command)
      ) {
        clearCapacityRetry(turnID);
        return;
      }
      const { ownerToken } = owned;
      const { createdBy: userID, changeId: changeID } = owned.command;
      const intent = await admission.intent(turnID);
      stopRenewal = startExecutionRenewal(activity, renewExecution, turnID, ownerToken);
      const ready = await prepareRuntimeAttempt(
        changeID,
        userID,
        turnID,
        ownerToken,
        intent,
        Boolean(owned.authority.review),
        flags,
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
        flags,
      );
    } catch (cause) {
      clearCapacityRetry(turnID);
      await settleDispatchFailure(turnID, owned, flags, cause);
    } finally {
      await stopRenewal?.();
      await browser?.closeTurn(turnID);
      starters.delete(turnID);
    }
  }

  return { execute, isStarting: (turnID: string) => starters.has(turnID) };
}
