import { and, eq, sql as expression, inArray } from "drizzle-orm";
import { notifyChangeById } from "#db/invalidation";
import { candidateReview, change } from "#db/schema";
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
  bounded,
  type Database,
  type MonitorTurn,
  markSessionFailedIn,
  readableError,
  readAgentRow,
  recordNativeSkillLoads,
} from "./controller-types";
import { extractOpenCodeToolPart } from "./message-projection";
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
};

type OpenCodeClient = ReturnType<typeof createAttemptOpenCodeClient>;
type MonitorState = {
  inactiveObservations: number;
  needsSkillInspect: boolean;
  lastSkillSignature: string;
};
type MonitorContext = {
  client: OpenCodeClient;
  changeID: string;
  turnID: string;
  promptID: string;
  initialAttemptID: string;
  state: MonitorState;
  signal: AbortSignal;
};

const MONITOR_WAIT_INTERVAL_MS = 10_000;
const MONITOR_WAKE_THROTTLE_MS = 250;
const OBSERVATION_WINDOW_EXPIRED =
  "OpenCode execution could not be observed within the recovery window. Send a new message to retry.";

export function assertObservationWindow(lastObservedAt: number) {
  if (performance.now() - lastObservedAt >= nativeLifecycleWindowMS) {
    throw new Error(OBSERVATION_WINDOW_EXPIRED);
  }
}

export async function runOpenCodeObservationLoop<T>(options: {
  isClosed(): boolean;
  signal: AbortSignal;
  check(
    lastObservedAt: number,
  ): Promise<{ status: "stop" } | { status: "wait" } | { status: "observe"; value: T }>;
  observe(value: T, markObserved: () => void): Promise<"continue" | "done" | "sleep">;
  isTransientError(cause: unknown, value: T): boolean;
  sleep?(value: T): Promise<void>;
}) {
  let lastObservedAt = performance.now();
  const markObserved = () => {
    lastObservedAt = performance.now();
  };
  while (!options.isClosed() && !options.signal.aborted) {
    const check = await options.check(lastObservedAt);
    if (check.status === "stop") return;
    if (check.status === "wait") {
      await Bun.sleep(1_000);
      continue;
    }
    let next: "continue" | "done" | "sleep";
    try {
      next = await options.observe(check.value, markObserved);
    } catch (cause) {
      if (options.signal.aborted) return;
      if (!options.isTransientError(cause, check.value)) throw cause;
      next = "sleep";
    }
    if (next === "done") return;
    if (next === "continue") continue;
    if (options.sleep) await options.sleep(check.value);
    else await Bun.sleep(1_000);
  }
}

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

  async function settleSucceededTurn(ctx: MonitorContext, session: AgentRow) {
    if (activity.isClosed()) return;
    const { changeID, turnID, signal } = ctx;
    const activeInboxID = session.activeInboxID;
    await usageJournal.settle(turnID, "completed");
    const reviewTurn = await turns.get(turnID);
    const reviewAuthority =
      reviewTurn?.authority.mode === "build" ? reviewTurn.authority.review : undefined;
    let summary =
      "OpenCode ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.";
    let reviewResult: ReturnType<typeof candidateReviewResultInput.parse> | null = null;
    if (reviewAuthority) {
      await browser?.finishTurnRecording(turnID, signal);
      const [review] = await database.db
        .select({ result: candidateReview.result })
        .from(candidateReview)
        .where(
          and(eq(candidateReview.id, reviewAuthority.reviewId), eq(candidateReview.turnId, turnID)),
        );
      const parsed = candidateReviewResultInput.safeParse(review?.result);
      reviewResult = parsed.success ? parsed.data : null;
      summary = bounded(
        reviewResult?.summary ??
          "Independent review ended without an accepted report. This candidate remains unverified.",
        2_000,
      );
    }
    const settled = await turns.settle(turnID, "completed", summary, async (tx) => {
      if (reviewAuthority) {
        await tx
          .update(candidateReview)
          .set({ state: reviewResult?.verdict ?? "incomplete", completedAt: expression`now()` })
          .where(
            and(
              eq(candidateReview.id, reviewAuthority.reviewId),
              eq(candidateReview.turnId, turnID),
              inArray(candidateReview.state, ["pending", "running"]),
            ),
          );
      }
      const [accepted] = await tx
        .update(change)
        .set({
          sessionState: reviewAuthority ? "committed" : "waiting",
          meta: reviewAuthority
            ? expression`${change.meta} || jsonb_build_object('sessionActiveInboxId', NULL::text, 'sessionLastError', NULL::text)`
            : expression`${change.meta} || jsonb_build_object('sessionActiveInboxId', NULL::text)`,
          sessionUpdatedAt: expression`now()`,
        })
        .where(workingWhere(changeID, turnID, activeInboxID))
        .returning({ id: change.id });
      if (!reviewAuthority && !accepted) {
        throw new CommandError("conflict", "Build outcome no longer owns this session");
      }
      await notifyChangeById(tx, changeID);
    });
    if (!settled) {
      throw new CommandError(
        "conflict",
        reviewAuthority
          ? "Review no longer owns this exact candidate"
          : "Build outcome no longer owns its current authority",
      );
    }
    activity.notifyActivity(changeID);
    if (session.sessionID && session.runtimeAttemptID) {
      activity.run(
        archives.snapshotTurn(
          {
            changeID,
            turnID,
            runtimeAttemptID: session.runtimeAttemptID,
            sessionID: session.sessionID,
          },
          reviewTurn?.command.contextId ?? null,
        ),
      );
    }
    if (!reviewAuthority) await candidates.commitTurn(turnID);
  }

  async function verifyMonitorSession(
    ctx: MonitorContext,
    lastObservedAt: number,
  ): Promise<
    | { status: "stop" }
    | { status: "wait" }
    | { status: "observe"; value: { session: AgentRow; sessionID: string } }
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
    assertObservationWindow(lastObservedAt);
    if (!hub.connected(session.runtimeAttemptID) || session.runtimeState !== "ready") {
      return { status: "wait" };
    }
    if (session.runtimeAttemptID !== ctx.initialAttemptID) return { status: "stop" };
    return { status: "observe", value: { session, sessionID: session.sessionID } };
  }

  async function handleObservedMessages(
    ctx: MonitorContext,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    orphanedShells: boolean,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    session: AgentRow,
  ): Promise<"continue" | "return" | null> {
    const activeInboxID = session.activeInboxID;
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
        await turns.settle(ctx.turnID, "failed", summary, undefined, (sql) =>
          markSessionFailedIn(
            sql,
            ctx.changeID,
            summary,
            workingWhere(ctx.changeID, ctx.turnID, activeInboxID),
          ),
        );
        return "return";
      }
      if (outcome.state === "succeeded") {
        await settleSucceededTurn(ctx, session);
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
    markObserved: () => void,
  ): Promise<"continue" | "done" | "sleep"> {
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
    markObserved();
    if (messages) {
      const next = await handleObservedMessages(ctx, work, orphanedShells, messages, session);
      if (next === "return") return "done";
      if (next) return next;
    }
    if (activity.isClosed() || ctx.signal.aborted) return "done";
    ctx.state.inactiveObservations = work.running ? 0 : ctx.state.inactiveObservations + 1;
    if (ctx.state.inactiveObservations >= 2) {
      throw new Error(
        "OpenCode has no active execution or terminal outcome for the recorded input; recovery requires an explicit decision",
      );
    }
    return "sleep";
  }

  async function monitor(
    changeID: string,
    turnID: string,
    known?: { promptID?: string; signal?: AbortSignal },
  ) {
    if (activity.isClosed() || monitors.has(turnID)) return;
    monitors.add(turnID);
    const signal = known?.signal
      ? AbortSignal.any([activity.signal, known.signal])
      : activity.signal;
    const wake = createActivityWake(signal);
    let detach: (() => void) | undefined;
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
        needsSkillInspect: false,
        lastSkillSignature: "",
      };
      const ctx: MonitorContext = {
        client: createAttemptOpenCodeClient(hub, initial.runtimeAttemptID),
        changeID,
        turnID,
        promptID,
        initialAttemptID: initial.runtimeAttemptID,
        state,
        signal,
      };
      detach = activity.subscribeAttemptEvents(initial.runtimeAttemptID, (type) => {
        if (type.endsWith(".delta") || type === "session.tool.progress") return;
        if (type.includes("skill")) state.needsSkillInspect = true;
        wake.notify();
      });
      let rev = 0;
      await runOpenCodeObservationLoop({
        isClosed: activity.isClosed,
        signal,
        check(lastObservedAt) {
          rev = wake.revision();
          return verifyMonitorSession(ctx, lastObservedAt);
        },
        observe: ({ session, sessionID }, markObserved) =>
          observeStep(ctx, session, sessionID, markObserved),
        isTransientError: (cause, { session }) =>
          isTransientObservationError(cause, session.runtimeAttemptID),
        async sleep() {
          if (state.inactiveObservations) await Bun.sleep(1_000);
          else await wake.wait(rev, MONITOR_WAIT_INTERVAL_MS);
          if (!activity.isClosed() && !signal.aborted) await Bun.sleep(MONITOR_WAKE_THROTTLE_MS);
        },
      });
    } finally {
      detach?.();
      wake.dispose();
      await browser?.closeTurn(turnID);
      monitors.delete(turnID);
      activity.notifyActivity(changeID);
    }
  }

  return { monitor, isMonitoring: (turnID: string) => monitors.has(turnID) };
}
