import { and, eq, sql as expression, inArray } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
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
  createOpenCodeClient,
  isOpenCodeObservationTransportError,
  observeOpenCodeWork,
  readOpenCodeInputMessages,
} from "./opencode-adapter";
import { createChangeAgentTransport } from "./transport";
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

type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type MonitorState = {
  inactiveObservations: number;
  lastObservedAt: number;
  settled: boolean;
  needsSkillInspect: boolean;
  lastSkillSignature: string;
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

  async function handleOwnershipRefusal(changeID: string, turnID: string, ownerToken: string) {
    const [current] = await database.client<
      { ownerExpiresAt: string | null; observedAt: string; expired: boolean }[]
    >`WITH observation AS MATERIALIZED (SELECT clock_timestamp() AS at)
      SELECT turn.owner_expires_at::text AS "ownerExpiresAt", observation.at::text AS "observedAt",
        COALESCE(turn.owner_expires_at <= observation.at,false) AS expired
      FROM kabiro.agent_turn turn CROSS JOIN observation
      WHERE turn.id=${turnID} AND turn.change_id=${changeID}
        AND turn.owner_token=${ownerToken} AND turn.state='running'`;
    if (!current) return;
    console.warn("[kabiro] Coding ownership renewal refused", { turnID, changeID, ...current });
    await stop.persist(changeID, "authority-loss");
    activity.run(
      stop
        .confirm(changeID)
        .catch(() => {})
        .finally(() => activity.notifyActivity(changeID)),
    );
  }

  async function handleRenewalRefusal(changeID: string, turnID: string, ownerToken: string) {
    const stopped = await readAgentRow(database, changeID);
    if (stopped?.state === "stopped" && stopped.activeTurnID === turnID) {
      activity.run(
        stop
          .confirm(changeID)
          .catch(() => {})
          .finally(() => activity.notifyActivity(changeID)),
      );
    } else {
      await handleOwnershipRefusal(changeID, turnID, ownerToken);
    }
  }

  async function settleSucceededTurn(
    changeID: string,
    turnID: string,
    ownerToken: string,
    activeInboxID: string | null,
    state: MonitorState,
    monitorSignal: AbortSignal,
  ) {
    if (activity.isClosed()) return;
    await usageJournal.settle(turnID, "completed");
    const reviewTurn = await turns.get(turnID);
    if (reviewTurn?.authority.mode === "build" && reviewTurn.authority.review) {
      await browser?.finishTurnRecording(turnID, ownerToken, monitorSignal);
      const reviewID = reviewTurn.authority.review.reviewId;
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
      state.settled = true;
      activity.notifyActivity(changeID);
      activity.run(archives.savePending());
      return;
    }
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
    state.settled = true;
    activity.notifyActivity(changeID);
    activity.run(archives.savePending());
    await candidates.commitTurn(turnID);
  }

  async function verifyMonitorSession(
    changeID: string,
    turnID: string,
    state: MonitorState,
    monitorSignal: AbortSignal,
  ): Promise<
    | { status: "stop" }
    | { status: "wait" }
    | { status: "observe"; session: AgentRow; sessionID: string }
  > {
    if (monitorSignal.aborted) return { status: "stop" };
    const session = await readAgentRow(database, changeID);
    if (!session?.sessionID || session.activeTurnID !== turnID) return { status: "stop" };
    if (session.state === "stopped") {
      activity.run(
        stop
          .confirm(changeID)
          .catch(() => {})
          .finally(() => activity.notifyActivity(changeID)),
      );
      return { status: "stop" };
    }
    if (session.state !== "working") return { status: "stop" };
    if (["failed", "stopped"].includes(session.runtimeState)) {
      throw new Error("The Ticket Workspace stopped during implementation");
    }
    if (performance.now() - state.lastObservedAt >= nativeLifecycleWindowMS) {
      throw new Error(
        "OpenCode execution could not be observed within the recovery window. Send a new message to retry.",
      );
    }
    return !hub.connected(session.runtimeAttemptID) || session.runtimeState !== "ready"
      ? { status: "wait" }
      : { status: "observe", session, sessionID: session.sessionID };
  }

  async function handleObservedMessages(
    client: OpenCodeClient,
    work: Awaited<ReturnType<typeof observeOpenCodeWork>>,
    orphanedShells: boolean,
    messages: Awaited<ReturnType<typeof readOpenCodeInputMessages>>,
    promptID: string,
    changeID: string,
    turnID: string,
    ownerToken: string,
    activeInboxID: string | null,
    state: MonitorState,
    monitorSignal: AbortSignal,
  ): Promise<"continue" | "return" | null> {
    const skillSignature = skillLoadSignature(messages.data);
    if (skillSignature !== state.lastSkillSignature) {
      await recordNativeSkillLoads(
        database,
        turns,
        turnID,
        ownerToken,
        activeInboxID,
        messages.data,
      );
      state.lastSkillSignature = skillSignature;
    }
    if (!work.running) {
      const outcome = classifyAgentTurn(messages.data, promptID, false);
      if (activity.isClosed()) return "return";
      if (outcome.state === "failed") {
        await usageJournal.settle(turnID, "failed");
        const summary = bounded(readableError(outcome.error), 2_000);
        await turns.settle(turnID, ownerToken, "failed", summary, undefined, (sql) =>
          markSessionFailedIn(
            sql,
            changeID,
            summary,
            workingWhere(changeID, turnID, activeInboxID),
          ),
        );
        state.settled = true;
        return "return";
      }
      if (outcome.state === "succeeded") {
        await settleSucceededTurn(
          changeID,
          turnID,
          ownerToken,
          activeInboxID,
          state,
          monitorSignal,
        );
        return "return";
      }
      return null;
    }
    if (orphanedShells && classifyAgentTurn(messages.data, promptID, false).state !== "pending") {
      await Promise.all(
        work.shells.map((shell) =>
          client.shell.remove(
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
    client: OpenCodeClient,
    promptID: string,
    changeID: string,
    turnID: string,
    ownerToken: string,
    session: AgentRow,
    sessionID: string,
    state: MonitorState,
    monitorSignal: AbortSignal,
  ): Promise<"continue" | "return" | "sleep"> {
    try {
      const work = await observeOpenCodeWork(client, sessionID);
      const orphanedShells = !work.sessionsRunning && !work.unknownShell && work.shells.length > 0;
      const inspectMessages = !work.running || orphanedShells || state.needsSkillInspect;
      state.needsSkillInspect = false;
      const [, messages] = await Promise.all([
        usageJournal.drain(turnID, client, sessionID, work.sessionIDs),
        inspectMessages
          ? readOpenCodeInputMessages(
              client,
              sessionID,
              promptID,
              AbortSignal.any([monitorSignal, AbortSignal.timeout(5_000)]),
            )
          : Promise.resolve(null),
      ]);
      state.lastObservedAt = performance.now();
      if (messages) {
        const next = await handleObservedMessages(
          client,
          work,
          orphanedShells,
          messages,
          promptID,
          changeID,
          turnID,
          ownerToken,
          session.activeInboxID,
          state,
          monitorSignal,
        );
        if (next) return next;
      }
      if (activity.isClosed() || monitorSignal.aborted) return "return";
      state.inactiveObservations = work.running ? 0 : state.inactiveObservations + 1;
      if (state.inactiveObservations >= 2) {
        throw new Error(
          "OpenCode has no active execution or terminal outcome for the recorded input; recovery requires an explicit decision",
        );
      }
      return "sleep";
    } catch (cause) {
      if (monitorSignal.aborted) return "return";
      if (isTransientObservationError(cause, session.runtimeAttemptID)) return "sleep";
      throw cause;
    }
  }

  async function runMonitorLoop(
    client: OpenCodeClient,
    promptID: string,
    initialAttemptID: string,
    changeID: string,
    turnID: string,
    ownerToken: string,
    wake: ReturnType<typeof createActivityWake>,
    state: MonitorState,
    monitorSignal: AbortSignal,
  ) {
    while (!activity.isClosed() && !monitorSignal.aborted) {
      const rev = wake.revision();
      const check = await verifyMonitorSession(changeID, turnID, state, monitorSignal);
      if (check.status === "stop") return;
      if (check.status === "wait") {
        await Bun.sleep(1_000);
        continue;
      }
      if (check.session.runtimeAttemptID !== initialAttemptID) return;
      const step = await observeStep(
        client,
        promptID,
        changeID,
        turnID,
        ownerToken,
        check.session,
        check.sessionID,
        state,
        monitorSignal,
      );
      if (step === "continue") continue;
      if (step === "return") return;
      if (state.inactiveObservations) await Bun.sleep(1_000);
      else await wake.wait(rev, MONITOR_RENEW_INTERVAL_MS);
      if (!activity.isClosed() && !monitorSignal.aborted) await Bun.sleep(MONITOR_WAKE_THROTTLE_MS);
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
    const monitorSignal = known?.signal
      ? AbortSignal.any([activity.signal, monitorAbort.signal, known.signal])
      : AbortSignal.any([activity.signal, monitorAbort.signal]);
    const wake = createActivityWake(monitorSignal);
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
      const client = createOpenCodeClient(
        createChangeAgentTransport(database, hub, initial.runtimeAttemptID, turnID, ownerToken),
      );
      const state: MonitorState = {
        inactiveObservations: 0,
        lastObservedAt: performance.now(),
        settled: false,
        needsSkillInspect: false,
        lastSkillSignature: "",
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
      await runMonitorLoop(
        client,
        promptID,
        initial.runtimeAttemptID,
        changeID,
        turnID,
        ownerToken,
        wake,
        state,
        monitorSignal,
      );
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
