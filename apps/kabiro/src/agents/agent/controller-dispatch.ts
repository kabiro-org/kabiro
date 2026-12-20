import { and, asc, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, change as changeTable, runtimeAttempt, verification } from "#db/schema";
import type { AgentTurnRecord } from "#domain/agent-execution";
import { candidateReviewPermissions } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { type RuntimeHub, readWorkspaceGitStatus } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentCandidates,
  type AgentIntent,
  type AgentTurnStore,
  type AgentUsageJournal,
  awaitReadyChange,
  type CurrentChange,
  type Database,
  type DispatchFlags,
  type ExecuteTurn,
  failTurnSession,
  type ObserveTurn,
  prepareOpenCodeTurnSession,
  type RuntimeController,
  readCurrentChange,
  workingChangeSet,
} from "./controller-types";
import {
  awaitOpenCodeModel,
  createAttemptOpenCodeClient,
  promptRecordedOpenCodeInput,
} from "./opencode-adapter";

export type AgentDispatchDeps = {
  database: Database;
  hub: RuntimeHub;
  runtime: RuntimeController;
  browser: AgentBrowser | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  candidates: AgentCandidates;
  activity: AgentActivity;
  observeTurn: ObserveTurn;
  isMonitoring(turnID: string): boolean;
};

type TurnContext = {
  owned: AgentTurnRecord;
  intent: AgentIntent;
  changeID: string;
  userID: string;
  turnID: string;
};

export type DispatchPendingOptions = { changeID?: string; attemptID?: string; recover?: boolean };

export function createAgentDispatcher(deps: AgentDispatchDeps) {
  const {
    database,
    hub,
    runtime,
    browser,
    turns,
    admission,
    usageJournal,
    candidates,
    activity,
    observeTurn,
    isMonitoring,
  } = deps;
  const starters = new Set<string>();

  const readComputeWait = async (attemptID: string) =>
    (
      await database.db
        .select({ state: runtimeAttempt.state, reason: runtimeAttempt.computeWaitReason })
        .from(runtimeAttempt)
        .where(and(eq(runtimeAttempt.id, attemptID), isNotNull(runtimeAttempt.computeWaitReason)))
    )[0] ?? null;

  async function installNativeSkills(attemptID: string, intent: AgentIntent) {
    if (!intent.skillManifest.files.length) return;
    await hub.parentOperation(attemptID, {
      operationId: `${attemptID}-skills-${intent.skillManifest.digest}`,
      action: "skills-install",
      data: JSON.stringify(intent.skillManifest),
    });
  }

  async function prepareReviewApps(
    attemptID: string,
    current: CurrentChange,
    candidate: string,
    turnSignal: AbortSignal,
  ) {
    const apps = current.declaredApps;
    const advertised = hub.appChannels(attemptID);
    if (apps.length !== advertised.length || apps.some((a) => !advertised.includes(a)))
      throw new CommandError("unavailable", "Review declared Apps are not connected");
    if (!apps.length) return;
    const runAction = runtime.processAction;
    if (!runAction)
      throw new CommandError("unavailable", "Review App preparation is not configured");
    const checkout = await readWorkspaceGitStatus(hub, attemptID, current.branchName);
    if (
      checkout.head !== candidate ||
      checkout.branch !== current.branchName ||
      checkout.files.length
    )
      throw new CommandError("conflict", "Review App needs the clean submitted candidate");
    const signal = AbortSignal.any([turnSignal, AbortSignal.timeout(nativeLifecycleWindowMS)]);
    await Promise.all(
      apps.map((app) => runAction(attemptID, app, "restart", { waitForReady: true, signal })),
    );
  }

  async function ensureRuntimeStarted(changeID: string, userID: string, initial: CurrentChange) {
    if (initial.runtimeAttemptID && initial.runtimeState === "ready")
      return { current: initial, waiting: false };
    try {
      await runtime.startPersisted(changeID, userID);
      return { current: await readCurrentChange(database, changeID), waiting: false };
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "unavailable") {
        const updated = await readCurrentChange(database, changeID);
        const wait = updated.runtimeAttemptID
          ? await readComputeWait(updated.runtimeAttemptID)
          : null;
        if (wait?.state === "starting" && wait.reason === "compute-capacity")
          return { current: updated, waiting: true };
      }
      throw cause;
    }
  }

  async function prepareRuntimeAttempt(ctx: TurnContext, turnSignal: AbortSignal) {
    turnSignal.throwIfAborted();
    const initial = await readCurrentChange(database, ctx.changeID);
    if (initial.changeState === "starting" && !initial.runtimeAttemptID) return null;
    if (ctx.intent.attemptID && ctx.intent.attemptID !== initial.runtimeAttemptID)
      throw new Error("The recorded runtime generation changed before Build dispatch");
    const { current, waiting } = await ensureRuntimeStarted(ctx.changeID, ctx.userID, initial);
    turnSignal.throwIfAborted();
    if (!current.runtimeAttemptID) throw new Error("Ticket Sandbox was not created");
    const attemptID = current.runtimeAttemptID;
    const prepared = await database.db.transaction(async (tx) => {
      const [active] = await tx
        .update(agentTurn)
        .set({
          codingRuntimeAttemptId: expression`CASE WHEN ${agentTurn.codingPromptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} IS NULL THEN ${attemptID}::uuid ELSE ${agentTurn.codingRuntimeAttemptId} END`,
        })
        .where(and(eq(agentTurn.id, ctx.turnID), eq(agentTurn.state, "pending")))
        .returning({ id: agentTurn.id });
      if (!active) return false;
      await tx
        .update(changeTable)
        .set({
          opencodeSessionId: ctx.intent.sessionID,
          sessionState: "starting",
          sessionActiveTurnId: ctx.turnID,
          sessionUpdatedAt: expression`now()`,
          sessionLastError: null,
        })
        .where(eq(changeTable.id, ctx.changeID));
      await notifyChangeById(tx, ctx.changeID);
      return true;
    });
    if (!prepared || waiting || (await readComputeWait(attemptID))?.reason) return null;
    return { attemptID, current };
  }

  async function submitPromptForTurn(
    ctx: TurnContext,
    attemptID: string,
    current: CurrentChange,
    flags: DispatchFlags,
    turnSignal: AbortSignal,
  ) {
    const { owned, intent, changeID, turnID } = ctx;
    if (owned.authority.mode !== "build") return;
    const { skillRevisionIds, review, modelId } = owned.authority;
    const readyChange = await awaitReadyChange(
      database,
      changeID,
      turnID,
      attemptID,
      () => activity.isClosed() || turnSignal.aborted,
      hub,
      turnSignal,
    );
    turnSignal.throwIfAborted();
    const client = createAttemptOpenCodeClient(hub, readyChange.runtimeAttemptID);
    const [{ location }] = await Promise.all([
      awaitOpenCodeModel(client, {
        modelID: modelId,
        providerID: "kabiro",
        checkServerInfo: true,
        signal: turnSignal,
        authorized: async () => !activity.isClosed() && !turnSignal.aborted,
      }),
      review ? Promise.resolve() : installNativeSkills(attemptID, intent),
    ]);
    if (!(await turns.beginDispatch(turnID)))
      throw new CommandError("conflict", "Build authority changed before dispatch");
    flags.dispatched = true;
    if (review) await prepareReviewApps(attemptID, current, review.commitSha, turnSignal);
    if (intent.bootstrap) {
      const permissions = [
        ...(review
          ? candidateReviewPermissions
          : [
              { action: "*", resource: "*", effect: "allow" as const },
              { action: "skill", resource: "*", effect: "deny" as const },
              ...skillRevisionIds.map((id) => ({
                action: "skill",
                resource: `kabiro-${id}`,
                effect: "allow" as const,
              })),
            ]),
        { action: "question", resource: "*", effect: "deny" as const },
      ];
      await client.session.create({
        id: intent.sessionID,
        title: intent.title,
        location,
        model: { providerID: "kabiro", id: modelId },
        permissions,
      });
    }
    await prepareOpenCodeTurnSession({
      client,
      intent,
      browser,
      turnID,
      isReview: Boolean(review),
      afterConfirm: async () => {
        await Promise.all([
          ...(intent.bootstrap
            ? [client.session.switchAgent({ sessionID: intent.sessionID, agent: "build" })]
            : []),
          usageJournal.prepare(turnID),
        ]);
      },
    });
    flags.promptSubmitted = true;
    await promptRecordedOpenCodeInput(client, intent, true);
    const running = await turns.markRunning(turnID, async (tx) => {
      const [row] = await tx
        .update(changeTable)
        .set(workingChangeSet())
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
      if (review?.reviewId)
        await tx
          .update(verification)
          .set({ reviewState: "running" })
          .where(
            and(
              eq(verification.reviewId, review.reviewId),
              eq(verification.reviewTurnId, turnID),
              eq(verification.reviewState, "pending"),
            ),
          );
      await notifyChangeById(tx, changeID);
    });
    if (!running)
      throw new CommandError("conflict", "Build authority changed after prompt acceptance");
    await observeTurn(owned.id, { changeID, promptID: intent.promptID, signal: turnSignal });
  }

  const execute: ExecuteTurn = async (turnID: string) => {
    if (activity.isClosed() || starters.has(turnID)) return;
    const flags: DispatchFlags = { dispatched: false, promptSubmitted: false };
    starters.add(turnID);
    let owned: AgentTurnRecord | null = null;
    try {
      owned = await turns.getPending(turnID);
      if (owned?.authority.mode !== "build" || !("changeId" in owned.command)) return;
      const ctx: TurnContext = {
        owned,
        intent: await admission.intent(turnID),
        changeID: owned.command.changeId,
        userID: owned.command.createdBy,
        turnID,
      };
      const ready = await prepareRuntimeAttempt(ctx, activity.signal);
      if (ready)
        await submitPromptForTurn(ctx, ready.attemptID, ready.current, flags, activity.signal);
    } catch (cause) {
      await failTurnSession(
        { database, turns, isClosed: activity.isClosed },
        turnID,
        owned,
        cause,
        {
          dispatchFlags: flags,
        },
      );
    } finally {
      await browser?.closeTurn(turnID);
      starters.delete(turnID);
    }
  };

  const dispatchList = (pending: readonly { id: string }[], changeID?: string) => {
    for (const turn of pending) activity.run(execute(turn.id), changeID);
    return pending.length > 0;
  };

  return {
    execute,
    async dispatchPending(options?: DispatchPendingOptions): Promise<boolean> {
      if (activity.isClosed()) return false;
      if (options?.recover) {
        const [liveTurns, uncommitted] = await Promise.all([
          database.db
            .select({ id: agentTurn.id, state: agentTurn.state })
            .from(agentTurn)
            .where(
              and(
                isNotNull(agentTurn.changeId),
                inArray(agentTurn.state, ["pending", "dispatching", "running"]),
              ),
            )
            .orderBy(asc(agentTurn.createdAt)),
          database.db
            .select({ id: agentTurn.id })
            .from(changeTable)
            .innerJoin(agentTurn, eq(agentTurn.id, changeTable.sessionActiveTurnId))
            .where(
              and(
                inArray(changeTable.state, ["starting", "active"]),
                eq(changeTable.sessionState, "waiting"),
                eq(agentTurn.changeId, changeTable.id),
                eq(agentTurn.state, "completed"),
                expression`(${agentTurn.authority}->'review') IS NULL`,
                isNull(agentTurn.committedSha),
                isNull(agentTurn.emptyCommitSummary),
              ),
            )
            .orderBy(asc(agentTurn.createdAt)),
        ]);
        for (const turn of liveTurns) {
          if (turn.state === "pending") activity.run(execute(turn.id));
          else if (!starters.has(turn.id) && !isMonitoring(turn.id))
            activity.run(observeTurn(turn.id, { recover: true }));
        }
        for (const turn of uncommitted) activity.run(candidates.commitTurn(turn.id));
        return liveTurns.length > 0 || uncommitted.length > 0;
      }
      if (options?.changeID)
        return dispatchList(
          await database.db
            .select({ id: agentTurn.id })
            .from(agentTurn)
            .innerJoin(changeTable, eq(changeTable.id, agentTurn.changeId))
            .where(
              and(
                eq(changeTable.id, options.changeID),
                inArray(changeTable.state, ["starting", "active"]),
                eq(agentTurn.state, "pending"),
              ),
            ),
          options.changeID,
        );
      if (options?.attemptID)
        return dispatchList(
          await database.db
            .select({ id: agentTurn.id })
            .from(agentTurn)
            .where(
              and(
                isNotNull(agentTurn.codingPromptId),
                eq(agentTurn.codingRuntimeAttemptId, options.attemptID),
                eq(agentTurn.state, "pending"),
              ),
            ),
        );
      return dispatchList(
        await database.db.execute<{ id: string }>(expression`
          SELECT turn.id FROM kabiro.agent_turn turn
          LEFT JOIN kabiro.runtime_attempt attempt ON attempt.id=turn.coding_runtime_attempt_id
          WHERE turn.state='pending' AND turn.coding_prompt_id IS NOT NULL AND (
            attempt.state='ready'
            OR (turn.coding_runtime_attempt_id IS NULL AND EXISTS(
              SELECT 1 FROM kabiro.change change
              JOIN kabiro.runtime_attempt prepared ON prepared.id=change.runtime_attempt_id
                AND prepared.change_id=change.id AND prepared.project_id=change.project_id
              WHERE change.id=turn.change_id AND prepared.state IN ('ready','paused','stopped')
            )))
          ORDER BY turn.created_at LIMIT 16`),
      );
    },
  };
}
