import { and, eq, sql as expression, inArray } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, candidateReview, change } from "#db/schema";
import { candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import {
  type AgentActivity,
  type AgentAdmission,
  type AgentBrowser,
  type AgentCandidates,
  type AgentRow,
  type AgentSessionArchives,
  type AgentStop,
  type AgentTurnStore,
  type AgentUsageJournal,
  type Database,
  type MonitorTurn,
  markSessionFailedIn,
  type RenewExecution,
  readAgentRow,
  recordNativeSkillLoads,
  startExecutionRenewal,
} from "./controller-types";
import { extractOpenCodeToolPart } from "./message-projection";
import { bounded, readableError } from "./native-errors";
import {
  createActivityWake,
  createAttemptOpenCodeClient,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  readOpenCodeInputMessages,
} from "./opencode-adapter";
import { classifyAgentTurn } from "./turn-lifecycle";

export type AgentMonitorDeps = {
  database: Database;
  hub: RuntimeHub;
  browser: AgentBrowser | undefined;
  turns: AgentTurnStore;
  admission: AgentAdmission;
  usageJournal: AgentUsageJournal;
  archives: AgentSessionArchives;
  candidates: AgentCandidates;
  stop: AgentStop;
  activity: AgentActivity;
  renewExecution: RenewExecution;
};

type OpenCodeClient = ReturnType<typeof createAttemptOpenCodeClient>;
type MonitorState = {
  inactiveObservations: number;
  lastObservedAt: number;
  settled: boolean;
  needsSkillInspect: boolean;
  lastSkillSignature: string;
};
type MonitorContext = {
  client: OpenCodeClient;
  changeID: string;
  turnID: string;
  ownerToken: string;
  promptID: string;
  initialAttemptID: string;
  state: MonitorState;
  signal: AbortSignal;
};

const MONITOR_RENEW_INTERVAL_MS = 10_000;
const MONITOR_WAKE_THROTTLE_MS = 250;

function completedSkillToolID(block: unknown): string | null {
  const tool = extractOpenCodeToolPart(block);
  if (tool?.name !== "skill" || tool.status !== "completed") return null;
  const input =
    tool.input && typeof tool.input === "object"
      ? (tool.input as Record<string, unknown>)
      : undefined;
  return typeof input?.["id"] === "string" ? input["id"] : null;
}

function skillLoadSignature(messages: readonly unknown[]): string {
  const parts: string[] = [];
  for (const item of messages) {
    if (!item || typeof item !== "object") continue;
    const msg = item as Record<string, unknown>;
    const id = typeof msg["id"] === "string" ? msg["id"] : "";
    const type = typeof msg["type"] === "string" ? msg["type"] : "";
    if (type === "user" && Array.isArray(msg["skills"]) && msg["skills"].length) {
      parts.push(`u:${id}:${JSON.stringify(msg["skills"])}`);
    } else if (typeof msg["skill"] === "string") {
      parts.push(`e:${id}:${msg["skill"]}`);
    } else if (type === "assistant" && Array.isArray(msg["content"])) {
      for (const block of msg["content"]) {
        const skillID = completedSkillToolID(block);
        if (skillID) parts.push(`t:${id}:${skillID}`);
      }
    }
  }
  return parts.join("|");
}

export function createAgentMonitor(deps: AgentMonitorDeps): {
  monitor: MonitorTurn;
  isMonitoring(turnID: string): boolean;
} {
  const {
    database,
    hub,
    browser,
    turns,
    admission,
    usageJournal,
    archives,
    candidates,
    stop,
    activity,
    renewExecution,
  } = deps;
  const monitors = new Set<string>();

  const workingWhere = (changeID: string, turnID: string, activeInboxID: string | null) =>
    and(
      eq(change.id, changeID),
      eq(change.sessionState, "working"),
      eq(change.sessionActiveTurnId, turnID),
      expression`(${change.meta}->>'sessionActiveInboxId') = ${activeInboxID}::text`,
    );

  const confirmStop = (changeID: string) =>
    activity.run(
      stop
        .confirm(changeID)
        .catch(() => {})
        .finally(() => activity.notifyActivity(changeID)),
    );

  async function handleRenewalRefusal(changeID: string, turnID: string, ownerToken: string) {
    const stopped = await readAgentRow(database, changeID);
    if (stopped?.state === "stopped" && stopped.activeTurnID === turnID) {
      confirmStop(changeID);
      return;
    }
    const [current] = await database.db
      .select({ ownerExpiresAt: agentTurn.ownerExpiresAt })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.id, turnID),
          eq(agentTurn.changeId, changeID),
          eq(agentTurn.ownerToken, ownerToken),
          eq(agentTurn.state, "running"),
        ),
      );
    if (!current) return;
    console.warn("[kabiro] Coding ownership renewal refused", {
      turnID,
      changeID,
      ownerExpiresAt: current.ownerExpiresAt?.toISOString() ?? null,
    });
    await stop.persist(changeID, "authority-loss");
    confirmStop(changeID);
  }

  async function settleSucceededTurn(ctx: MonitorContext, activeInboxID: string | null) {
    if (activity.isClosed()) return;
    const { changeID, turnID, ownerToken, state, signal } = ctx;
    await usageJournal.settle(turnID, "completed");
    const reviewTurn = await turns.get(turnID);
    const reviewAuthority =
      reviewTurn?.authority.mode === "build" ? reviewTurn.authority.review : undefined;
    if (reviewAuthority) {
      await browser?.finishTurnRecording(turnID, ownerToken, signal);
      const reviewID = reviewAuthority.reviewId;
      const [review] = await database.db
        .select({ result: candidateReview.result })
        .from(candidateReview)
        .where(and(eq(candidateReview.id, reviewID), eq(candidateReview.turnId, turnID)));
      const parsed = candidateReviewResultInput.safeParse(review?.result);
      const result = parsed.success ? parsed.data : null;
      const summary =
        result?.summary ??
        "Independent review ended without an accepted report. This candidate remains unverified.";
      const settled = await turns.settle(
        turnID,
        ownerToken,
        "completed",
        bounded(summary, 2_000),
        async (sql) => {
          const db = drizzleTransaction(sql);
          await db
            .update(candidateReview)
            .set({ state: result?.verdict ?? "incomplete", completedAt: expression`now()` })
            .where(
              and(
                eq(candidateReview.id, reviewID),
                eq(candidateReview.turnId, turnID),
                inArray(candidateReview.state, ["pending", "running"]),
              ),
            );
          await db
            .update(change)
            .set({
              sessionState: "committed",
              meta: expression`${change.meta} || jsonb_build_object('sessionActiveInboxId', NULL::text, 'sessionLastError', NULL::text)`,
              sessionUpdatedAt: expression`now()`,
            })
            .where(workingWhere(changeID, turnID, activeInboxID));
          await notifyChangeById(sql, changeID);
        },
      );
      if (!settled)
        throw new CommandError("conflict", "Review no longer owns this exact candidate");
    } else {
      const settled = await turns.settle(
        turnID,
        ownerToken,
        "completed",
        "OpenCode ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.",
        async (sql) => {
          const [accepted] = await drizzleTransaction(sql)
            .update(change)
            .set({
              sessionState: "waiting",
              meta: expression`${change.meta} || jsonb_build_object('sessionActiveInboxId', NULL::text)`,
              sessionUpdatedAt: expression`now()`,
            })
            .where(workingWhere(changeID, turnID, activeInboxID))
            .returning({ id: change.id });
          if (!accepted) {
            throw new CommandError("conflict", "Build outcome no longer owns this session");
          }
          await candidates.assertCommitAuthority(sql, turnID);
          await notifyChangeById(sql, changeID);
        },
      );
      if (!settled) {
        throw new CommandError("conflict", "Build outcome no longer owns its current authority");
      }
    }
    state.settled = true;
    activity.notifyActivity(changeID);
    activity.run(archives.savePending());
    if (!reviewAuthority) await candidates.commitTurn(turnID);
  }

  async function verifyMonitorSession(
    ctx: MonitorContext,
  ): Promise<
    | { status: "stop" }
    | { status: "wait" }
    | { status: "observe"; session: AgentRow; sessionID: string }
  > {
    if (ctx.signal.aborted) return { status: "stop" };
    const session = await readAgentRow(database, ctx.changeID);
    if (!session?.sessionID || session.activeTurnID !== ctx.turnID) return { status: "stop" };
    if (session.state === "stopped") {
      confirmStop(ctx.changeID);
      return { status: "stop" };
    }
    if (session.state !== "working") return { status: "stop" };
    if (["failed", "stopped"].includes(session.runtimeState)) {
      throw new Error("The Ticket Workspace stopped during implementation");
    }
    if (performance.now() - ctx.state.lastObservedAt >= nativeLifecycleWindowMS) {
      throw new Error(
        "OpenCode execution could not be observed within the recovery window. Send a new message to retry.",
      );
    }
    return !hub.connected(session.runtimeAttemptID) || session.runtimeState !== "ready"
      ? { status: "wait" }
      : { status: "observe", session, sessionID: session.sessionID };
  }

  async function handleObservedMessages(
    ctx: MonitorContext,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    orphanedShells: boolean,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    activeInboxID: string | null,
  ): Promise<"continue" | "return" | null> {
    const skillSignature = skillLoadSignature(messages.data);
    if (skillSignature !== ctx.state.lastSkillSignature) {
      await recordNativeSkillLoads(database, ctx.turnID, activeInboxID, messages.data);
      ctx.state.lastSkillSignature = skillSignature;
    }
    if (!work.running) {
      const outcome = classifyAgentTurn(messages.data, ctx.promptID, false);
      if (activity.isClosed()) return "return";
      if (outcome.state === "failed") {
        await usageJournal.settle(ctx.turnID, "failed");
        const summary = bounded(readableError(outcome.error), 2_000);
        await turns.settle(ctx.turnID, ctx.ownerToken, "failed", summary, undefined, (sql) =>
          markSessionFailedIn(
            sql,
            ctx.changeID,
            summary,
            workingWhere(ctx.changeID, ctx.turnID, activeInboxID),
          ),
        );
        ctx.state.settled = true;
        return "return";
      }
      if (outcome.state === "succeeded") {
        await settleSucceededTurn(ctx, activeInboxID);
        return "return";
      }
      return null;
    }
    if (
      orphanedShells &&
      classifyAgentTurn(messages.data, ctx.promptID, false).state !== "pending"
    ) {
      await Promise.all(
        work.shells.map((shell) =>
          ctx.client.shell.remove(
            { id: shell.id, location: work.location },
            { signal: AbortSignal.timeout(5_000) },
          ),
        ),
      );
      return "continue";
    }
    return null;
  }

  function isTransientObservationError(cause: unknown, runtimeAttemptID: string): boolean {
    const msg = cause instanceof Error ? cause.message : "";
    return (
      !hub.connected(runtimeAttemptID) ||
      isOpenCodeObservationTransportError(cause) ||
      msg.includes("timed out")
    );
  }

  async function observeStep(
    ctx: MonitorContext,
    session: AgentRow,
    sessionID: string,
  ): Promise<"continue" | "return" | "sleep"> {
    try {
      const work = await observeOpenCodeWork(ctx.client, sessionID);
      const orphanedShells = !work.sessionsRunning && !work.unknownShell && work.shells.length > 0;
      const inspectMessages = !work.running || orphanedShells || ctx.state.needsSkillInspect;
      ctx.state.needsSkillInspect = false;
      const [, messages] = await Promise.all([
        usageJournal.drain(ctx.turnID, ctx.client, sessionID, work.sessionIDs),
        inspectMessages
          ? readOpenCodeInputMessages(
              ctx.client,
              sessionID,
              ctx.promptID,
              AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)]),
            )
          : Promise.resolve(null),
      ]);
      ctx.state.lastObservedAt = performance.now();
      if (messages) {
        const next = await handleObservedMessages(
          ctx,
          work,
          orphanedShells,
          messages,
          session.activeInboxID,
        );
        if (next) return next;
      }
      if (activity.isClosed() || ctx.signal.aborted) return "return";
      ctx.state.inactiveObservations = work.running ? 0 : ctx.state.inactiveObservations + 1;
      if (ctx.state.inactiveObservations >= 2) {
        throw new Error(
          "OpenCode has no active execution or terminal outcome for the recorded input; recovery requires an explicit decision",
        );
      }
      return "sleep";
    } catch (cause) {
      if (ctx.signal.aborted) return "return";
      if (isTransientObservationError(cause, session.runtimeAttemptID)) return "sleep";
      throw cause;
    }
  }

  async function runMonitorLoop(ctx: MonitorContext, wake: ReturnType<typeof createActivityWake>) {
    while (!activity.isClosed() && !ctx.signal.aborted) {
      const rev = wake.revision();
      const check = await verifyMonitorSession(ctx);
      if (check.status === "stop") return;
      if (check.status === "wait") {
        await Bun.sleep(1_000);
        continue;
      }
      if (check.session.runtimeAttemptID !== ctx.initialAttemptID) return;
      const step = await observeStep(ctx, check.session, check.sessionID);
      if (step === "continue") continue;
      if (step === "return") return;
      if (ctx.state.inactiveObservations) await Bun.sleep(1_000);
      else await wake.wait(rev, MONITOR_RENEW_INTERVAL_MS);
      if (!activity.isClosed() && !ctx.signal.aborted) await Bun.sleep(MONITOR_WAKE_THROTTLE_MS);
    }
  }

  async function monitor(
    changeID: string,
    _userID: string,
    turnID: string,
    ownerToken: string,
    known?: { promptID?: string; sessionID?: string; signal?: AbortSignal },
  ) {
    if (activity.isClosed() || monitors.has(turnID)) return;
    monitors.add(turnID);
    const monitorAbort = new AbortController();
    const signal = known?.signal
      ? AbortSignal.any([activity.signal, monitorAbort.signal, known.signal])
      : AbortSignal.any([activity.signal, monitorAbort.signal]);
    const wake = createActivityWake(signal);
    let detach: (() => void) | undefined;
    let stopLeaseRenewal: (() => Promise<void>) | undefined;
    let onOuterAbort: (() => void) | undefined;
    let refusalWork: Promise<void> | undefined;
    try {
      const [promptID, initial] = await Promise.all([
        known?.promptID
          ? Promise.resolve(known.promptID)
          : admission.intent(turnID).then((i) => i.promptID),
        readAgentRow(database, changeID),
      ]);
      if (!initial?.sessionID) return;
      const state: MonitorState = {
        inactiveObservations: 0,
        lastObservedAt: performance.now(),
        settled: false,
        needsSkillInspect: false,
        lastSkillSignature: "",
      };
      const ctx: MonitorContext = {
        client: createAttemptOpenCodeClient(hub, initial.runtimeAttemptID),
        changeID,
        turnID,
        ownerToken,
        promptID,
        initialAttemptID: initial.runtimeAttemptID,
        state,
        signal,
      };
      if (known?.signal) {
        onOuterAbort = () => {
          if (!state.settled && !activity.isClosed() && !activity.signal.aborted) {
            refusalWork = handleRenewalRefusal(changeID, turnID, ownerToken).catch(() => {});
          }
          wake.notify();
        };
        if (known.signal.aborted) onOuterAbort();
        else known.signal.addEventListener("abort", onOuterAbort, { once: true });
      } else {
        stopLeaseRenewal = startExecutionRenewal(
          { isClosed: () => activity.isClosed() || monitorAbort.signal.aborted || state.settled },
          renewExecution,
          turnID,
          ownerToken,
          async (cause) => {
            if (state.settled) return;
            await handleRenewalRefusal(changeID, turnID, ownerToken).catch(() => {});
            monitorAbort.abort(cause);
          },
          MONITOR_RENEW_INTERVAL_MS,
        );
      }
      detach = activity.subscribeAttemptEvents(initial.runtimeAttemptID, (type) => {
        if (type.endsWith(".delta") || type === "session.tool.progress") return;
        if (type.includes("skill")) state.needsSkillInspect = true;
        wake.notify();
      });
      await runMonitorLoop(ctx, wake);
    } finally {
      if (onOuterAbort) known?.signal?.removeEventListener("abort", onOuterAbort);
      await refusalWork;
      await stopLeaseRenewal?.();
      detach?.();
      wake.dispose();
      await browser?.closeTurn(turnID);
      monitors.delete(turnID);
      activity.notifyActivity(changeID);
    }
  }

  return { monitor, isMonitoring: (turnID: string) => monitors.has(turnID) };
}
