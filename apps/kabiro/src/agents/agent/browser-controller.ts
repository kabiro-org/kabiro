import { and, eq, inArray, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { reviewMedia, workspace } from "#db/schema";
import {
  type BuildBrowserCall,
  type BuildBrowserResult,
  buildBrowserCallInput,
  buildBrowserResultInput,
} from "#domain/agent-execution";
import { deterministicUuid } from "#domain/digests";
import { type ReviewCue, reviewRegion } from "#domain/review";
import {
  RuntimeParentOperationError,
  runtimeBuildBrowserToken,
  substrateKabiroURL,
} from "#domain/runtime";
import { SubstrateRPCError } from "../../coding/runtime/substrate-control";
import { createReviewMedia, maximumRecordingBytes } from "../../coding/review/media";
import type { createSubstrateBrowsers } from "../../coding/runtime/api";
import { reportFailure } from "../../platform/server/failure-log";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import { activeRuns, timingSafeEqualString } from "../active-runs";

type BrowserNativeClient = Pick<
  ReturnType<typeof createSubstrateBrowsers>,
  "prepare" | "operation" | "close"
> &
  Partial<
    Pick<
      ReturnType<typeof createSubstrateBrowsers>,
      "openRecordingStream" | "inspect" | "httpObservations"
    >
  >;
type BrowserSession = {
  id: string;
  ordinal: number;
  turnID: string;
  changeID: string;
  attemptID: string;
  generation: number;
  agentSessionID: string;
  ownerID: string;
  state: "active" | "closed";
  app?: string;
  pagePath?: string;
  recordingStartedAtMs?: number;
  cues?: ReviewCue[];
};
type BrowserAction = "browser-call" | "browser-recording-start" | "browser-recording-finish";

const MAX_RECORDING_CUES = 256;
const LIVE_RECORDING_STATES: Array<"intended" | "recording"> = ["intended", "recording"];
const REOPENABLE_PARENT =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;
const browserSessionIdForTurn = (turnID: string) =>
  deterministicUuid(`kabiro-browser-v1:${turnID}`);
const recordingManifestInput = z.object({
  bytes: z.number().int().positive().max(maximumRecordingBytes),
  durationMs: z.number().int().nonnegative(),
  note: z.literal("Unchanged frames shortened.").optional(),
});
const workerResultInput = z.strictObject({
  isError: z.boolean().optional(),
  content: buildBrowserResultInput.shape.content,
  page: z.string().min(1).max(2_048).optional(),
  recordingTimeMs: z.number().int().nonnegative().optional(),
  region: reviewRegion.optional(),
  structuredContent: buildBrowserResultInput.shape.structuredContent,
});

function recordCue(
  session: BrowserSession,
  call: BuildBrowserCall,
  result: z.output<typeof workerResultInput>,
  previousPage: string | undefined,
) {
  if (session.recordingStartedAtMs === undefined) return;
  if (!session.cues) session.cues = [];
  const cues = session.cues;
  if (cues.length >= MAX_RECORDING_CUES) return;
  const tMs =
    result.recordingTimeMs ?? Math.max(0, Math.round(Date.now() - session.recordingStartedAtMs));
  if (call.name === "browser_click" || call.name === "browser_fill") {
    cues.push({
      tMs,
      kind: call.name === "browser_click" ? "click" : "fill",
      ...(result.region ? { region: result.region } : {}),
    });
    if (
      call.name === "browser_click" &&
      result.page &&
      previousPage &&
      result.page !== previousPage &&
      cues.length < MAX_RECORDING_CUES
    )
      cues.push({ tMs: tMs + 120, kind: "navigate", label: result.page.slice(0, 80) });
    return;
  }
  if (call.name === "browser_open") {
    cues.push({ tMs, kind: "navigate", label: (call.arguments.path ?? "/").slice(0, 80) });
    return;
  }
  if (result.page && previousPage && result.page !== previousPage)
    cues.push({ tMs, kind: "navigate", label: result.page.slice(0, 80) });
}

const buildOperationPayload = (
  session: BrowserSession,
  action: BrowserAction,
  call?: BuildBrowserCall,
) => ({
  operationId: crypto.randomUUID(),
  action,
  runtimeAttemptId: session.attemptID,
  generation: session.generation,
  data: JSON.stringify({
    sessionId: session.id,
    turnId: session.turnID,
    agentSessionId: session.agentSessionID,
    ownerId: session.ownerID,
    call: call ?? { name: "", arguments: {} },
  }),
});

export function classifyBrowserFailure(cause: unknown): string | null {
  if (cause instanceof ComputeCapacityError || cause instanceof CommandError) return cause.message;
  if (cause instanceof SubstrateRPCError)
    return "Native Browser compute operation was not confirmed";
  if (cause instanceof RuntimeParentOperationError)
    return REOPENABLE_PARENT.test(cause.message)
      ? "Browser session ended; open a fresh browser session."
      : null;
  if (cause instanceof Error && cause.message.startsWith("Native Browser")) return cause.message;
  return null;
}

function parseWorkerResult(data: string | undefined) {
  if (!data) throw new CommandError("conflict", "Browser result unavailable");
  const parsed = workerResultInput.safeParse(JSON.parse(data));
  if (!parsed.success)
    throw new CommandError("conflict", "Browser returned an invalid observation schema");
  return parsed.data;
}

export function createBuildBrowserController(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  native: BrowserNativeClient,
  media = createReviewMedia(database),
) {
  const sessions = new Map<string, BrowserSession>();
  const closed = new Set<string>();
  const markClosed = (id: string) => {
    closed.add(id);
    if (closed.size > 512) {
      const oldest = closed.values().next().value;
      if (oldest !== undefined) closed.delete(oldest);
    }
  };

  async function interruptRecordings(
    target:
      | { kind: "recording"; id: string }
      | { kind: "session"; sessionID: string }
      | { kind: "turn"; turnID: string },
    reason: string,
  ) {
    const scopeFilter =
      target.kind === "recording"
        ? eq(reviewMedia.id, target.id)
        : target.kind === "session"
          ? eq(reviewMedia.browserSessionId, target.sessionID)
          : eq(reviewMedia.browserSessionId, browserSessionIdForTurn(target.turnID));
    const interrupted = await database.db
      .update(reviewMedia)
      .set({ state: "unavailable", reason })
      .where(and(scopeFilter, inArray(reviewMedia.state, LIVE_RECORDING_STATES)))
      .returning({ ticketId: reviewMedia.ticketId })
      .catch(() => []);
    for (const ticketId of new Set(interrupted.map((r) => r.ticketId)))
      await notifyChangeById(database.db, ticketId).catch(() => {});
  }

  async function beginRecording(session: BrowserSession) {
    let id: string | undefined;
    try {
      const run = activeRuns.get(session.turnID);
      if (run?.kind !== "review" || !run.reviewId || !run.ticketId || !run.commitSha) return;
      const [intent] = await database.db
        .insert(reviewMedia)
        .values({
          id: session.id,
          ticketId: run.ticketId,
          reviewId: run.reviewId,
          browserSessionId: session.id,
          kind: "recording",
          commitSha: run.commitSha,
          workspaceId: session.attemptID,
          state: "intended",
        })
        .onConflictDoNothing()
        .returning({
          id: reviewMedia.id,
          state: reviewMedia.state,
          ticketId: reviewMedia.ticketId,
        });
      if (intent?.state !== "intended") return;
      id = intent.id;
      await notifyChangeById(database.db, intent.ticketId);
      const output = await native.operation(
        session,
        buildOperationPayload(session, "browser-recording-start"),
      );
      const started = z
        .object({ startedAt: z.iso.datetime() })
        .parse(JSON.parse(output.data ?? ""));
      const [recording] = await database.db
        .update(reviewMedia)
        .set({ state: "recording", createdAt: query`${started.startedAt}::timestamptz` })
        .where(and(eq(reviewMedia.id, id), eq(reviewMedia.state, "intended")))
        .returning({ ticketId: reviewMedia.ticketId });
      if (recording) {
        session.recordingStartedAtMs = Date.parse(started.startedAt);
        session.cues ??= [];
        await notifyChangeById(database.db, recording.ticketId);
      }
    } catch (cause) {
      reportFailure("browser.recording-start")(cause);
      if (id)
        await interruptRecordings(
          { kind: "recording", id },
          "QA recording unavailable. App observations and review results are separate.",
        );
    }
  }

  async function finishRecording(session: BrowserSession, signal?: AbortSignal) {
    const [recording] = await database.db
      .select({ id: reviewMedia.id })
      .from(reviewMedia)
      .where(
        and(
          eq(reviewMedia.browserSessionId, session.id),
          eq(reviewMedia.kind, "recording"),
          eq(reviewMedia.state, "recording"),
        ),
      );
    if (!recording) return;
    try {
      const finishSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(45_000)])
        : AbortSignal.timeout(45_000);
      const output = await native.operation(
        session,
        buildOperationPayload(session, "browser-recording-finish"),
        finishSignal,
      );
      const manifest = recordingManifestInput.parse(JSON.parse(output.data ?? ""));
      if (!native.openRecordingStream || !media.stageStream)
        throw new Error("Native Browser recording stream is unavailable");
      const opened = await native.openRecordingStream(session, manifest.bytes, finishSignal);
      const proof = await media.stageStream(
        recording.id,
        opened.body,
        manifest.bytes,
        finishSignal,
      );
      signal?.throwIfAborted();
      await database.db.transaction((tx) =>
        media.complete(proof, manifest.durationMs, tx, manifest.note, session.cues),
      );
    } catch (cause) {
      reportFailure("browser.recording-finish")(cause);
      await interruptRecordings(
        { kind: "recording", id: recording.id },
        "QA recording unavailable. App observations and review results are separate.",
      );
    }
  }

  const cleanupWatch = createWorkWatch<string>((id) => void closeSession(id).catch(() => {}));

  async function closeSession(id: string) {
    markClosed(id);
    const active = sessions.get(id);
    if (!active) return;
    active.state = "closed";
    await interruptRecordings(
      { kind: "session", sessionID: id },
      "Recording interrupted. App observations and QA results are retained separately.",
    );
    await native.close(active).then(
      () => {
        sessions.delete(id);
        cleanupWatch.reset(id);
      },
      () => cleanupWatch.retry(id),
    );
  }

  async function closeMatching(predicate: (session: BrowserSession) => boolean) {
    const ids = [...sessions.values()].filter(predicate).map((s) => s.id);
    await runBounded(ids, 4, closeSession);
    return ids.length > 0;
  }

  async function runToolCall(
    session: BrowserSession,
    call: BuildBrowserCall,
    signal?: AbortSignal,
  ): Promise<BuildBrowserResult> {
    if (call.name === "browser_open") await native.prepare(session, signal);
    const targetApp = call.name === "browser_open" ? call.arguments.app : session.app;
    const obsAbort = new AbortController();
    const obsSignal = signal ? AbortSignal.any([signal, obsAbort.signal]) : obsAbort.signal;
    const inspectPromise =
      native.inspect && targetApp ? native.inspect(session, targetApp, obsSignal) : undefined;
    void inspectPromise?.catch(() => {});

    const output = await native.operation(
      session,
      buildOperationPayload(session, "browser-call", call),
      signal,
    );
    signal?.throwIfAborted();
    const result = parseWorkerResult(output.data);
    if (result.isError) {
      obsAbort.abort();
      return {
        isError: true,
        content: [
          ...result.content.filter((item) => item.type === "text").slice(0, 15),
          {
            type: "text",
            text: "Inspect a fresh browser_snapshot before issuing another UI action. The existing browser remains available for observation, but no successful inspection is claimed by this error. Do not repeat navigation or replay an unconfirmed mutation.",
          },
        ],
      };
    }

    const previousPage = session.pagePath;
    if (call.name === "browser_open")
      [session.app, session.pagePath] = [call.arguments.app, call.arguments.path ?? "/"];
    if (result.page) session.pagePath = result.page;
    recordCue(session, call, result, previousPage);
    const baseContext = inspectPromise ? await inspectPromise : result.structuredContent;
    if (!baseContext)
      throw new CommandError("conflict", "Browser returned an invalid observation schema");
    const finalResult = buildBrowserResultInput.parse({
      content: result.content,
      structuredContent: {
        ...baseContext,
        changeId: session.changeID,
        ...(session.pagePath && { page: session.pagePath }),
        ...(result.recordingTimeMs !== undefined && { recordingTimeMs: result.recordingTimeMs }),
        ...(result.region && { region: result.region }),
      },
    });
    if (call.name === "browser_open") await beginRecording(session);
    return finalResult;
  }

  async function executeCall(
    session: BrowserSession,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<BuildBrowserResult> {
    const call = buildBrowserCallInput.parse(input);
    if (session.state === "closed")
      throw new CommandError(
        "conflict",
        "The browser session ended. Start a new authorized turn to continue inspection.",
      );
    try {
      if (call.name === "browser_http_observations" && native.httpObservations && native.inspect) {
        if (!session.app)
          throw new CommandError("conflict", "Open a declared App before inspecting it");
        const page = native.httpObservations(session, session.app, call.arguments.after ?? 0);
        const ctx = await native.inspect(session, session.app, signal);
        signal?.throwIfAborted();
        return buildBrowserResultInput.parse({
          content: [{ type: "text", text: JSON.stringify(page) }],
          structuredContent: {
            ...ctx,
            changeId: session.changeID,
            ...(session.pagePath ? { page: session.pagePath } : {}),
          },
        });
      }
      return await runToolCall(session, call, signal);
    } catch (cause) {
      reportFailure("browser.execute-call")(cause);
      await closeSession(session.id);
      const failure = classifyBrowserFailure(cause);
      throw new CommandError(
        "conflict",
        `Browser inspection was not confirmed${failure ? `: ${failure}` : ""}. Do not replay a UI mutation without checking the App; start a new authorized turn if its browser has ended.`,
      );
    }
  }

  return {
    async prepare(turnID: string) {
      const id = browserSessionIdForTurn(turnID);
      const run = activeRuns.get(turnID);
      if (!run?.changeId || !run.attemptId || !run.sessionId || closed.has(id))
        throw new CommandError("conflict", "Browser requires the current admitted Build execution");
      const [ws] = await database.db
        .select({ id: workspace.id, spec: workspace.spec })
        .from(workspace)
        .where(eq(workspace.id, run.attemptId))
        .limit(1);
      if (!ws)
        throw new CommandError("conflict", "Browser requires the current admitted Build execution");
      const session: BrowserSession = {
        id,
        ordinal: 1,
        turnID,
        changeID: run.changeId,
        attemptID: ws.id,
        generation: 1,
        agentSessionID: run.sessionId,
        ownerID: turnID,
        state: "active",
      };
      sessions.set(id, session);
      return {
        sessionID: session.id,
        attemptID: session.attemptID,
        runtimeEndpoint: substrateKabiroURL(
          `/internal/build-browser/${session.attemptID}/${turnID}`,
          ws.spec,
        ),
        runtimeBearer: runtimeBuildBrowserToken(secret, session.attemptID, session.generation),
      };
    },
    async authorizeRuntime(
      attemptID: string,
      turnID: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ): Promise<{ session: BrowserSession } | null> {
      const id = browserSessionIdForTurn(turnID);
      if (purpose !== "facade" && closed.has(id)) return null;
      const run = activeRuns.get(turnID);
      if (
        !run?.changeId ||
        !run.sessionId ||
        run.attemptId !== attemptID ||
        activeRuns.byChange(run.changeId)?.id !== turnID
      )
        return null;
      if (
        !timingSafeEqualString(
          authorization,
          `Bearer ${runtimeBuildBrowserToken(secret, attemptID, 1)}`,
        )
      )
        return null;
      const [ws] = await database.db
        .select({ id: workspace.id })
        .from(workspace)
        .where(
          and(
            eq(workspace.id, attemptID),
            eq(workspace.state, "ready"),
            eq(workspace.ticketId, run.changeId),
          ),
        )
        .limit(1);
      if (!ws) return null;
      const existing = sessions.get(id);
      if (existing) return { session: existing };
      const state: "active" | "closed" = closed.has(id) ? "closed" : "active";
      const session: BrowserSession = {
        id,
        ordinal: 1,
        turnID: run.id,
        changeID: run.changeId,
        attemptID,
        generation: 1,
        agentSessionID: run.sessionId,
        ownerID: run.id,
        state,
      };
      if (state === "active") sessions.set(id, session);
      return { session };
    },
    call: executeCall,
    async finishTurnRecording(turnID: string, signal?: AbortSignal) {
      try {
        const active = sessions.get(browserSessionIdForTurn(turnID));
        if (active && active.state === "active") await finishRecording(active, signal);
      } catch {
        // Media failure must not change the QA verdict or block exact cleanup.
      }
    },
    async closeTurn(turnID: string) {
      markClosed(browserSessionIdForTurn(turnID));
      await interruptRecordings(
        { kind: "turn", turnID },
        "Recording interrupted. No App actions were repeated.",
      );
      await closeMatching((s) => s.turnID === turnID);
    },
    closeChange: async (changeID: string) => {
      await closeMatching((s) => s.changeID === changeID);
    },
    reconcileCleanup: () => closeMatching((s) => s.state === "closed"),
    recover: async (attemptID?: string) => {
      await closeMatching((s) =>
        attemptID === undefined ? true : s.attemptID === attemptID && s.state === "closed",
      );
    },
    close: cleanupWatch.close,
  };
}
