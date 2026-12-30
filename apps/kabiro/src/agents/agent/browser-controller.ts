import { and, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { reviewMedia, workspace, workspaceCodingSession } from "#db/schema";
import {
  type BuildBrowserCall,
  type BuildBrowserResult,
  buildBrowserCallInput,
  buildBrowserResultInput,
} from "#domain/agent-execution";
import { deterministicUuid } from "#domain/digests";
import { type ReviewCue, reviewCueSchema, reviewRegion } from "#domain/review";
import {
  RuntimeParentOperationError,
  runtimeBuildBrowserToken,
  substrateKabiroURL,
} from "#domain/runtime";
import { createBoundedSet } from "../../coding/delivery/state";
import { createReviewMedia, maximumRecordingBytes } from "../../coding/review/media";
import type { createSubstrateBrowsers } from "../../coding/runtime/api";
import { SubstrateRPCError } from "../../coding/runtime/substrate-control";
import { parseSpecSystemContract } from "../../coding/runtime/substrate-template";
import { reportFailure } from "../../platform/server/failure-log";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import { activeRuns, timingSafeEqualString } from "../active-runs";

type BrowserNativeClient = Pick<
  ReturnType<typeof createSubstrateBrowsers>,
  "connectorURL" | "prepare" | "operation" | "close"
> &
  Partial<
    Pick<
      ReturnType<typeof createSubstrateBrowsers>,
      "openRecordingStream" | "inspect" | "httpObservations" | "recover"
    >
  >;
type BrowserSession = {
  id: string;
  turnID: string;
  changeID: string;
  attemptID: string;
  agentSessionID: string;
  ownerID: string;
  state: "active" | "closed";
  app?: string;
  pagePath?: string;
  cues: ReviewCue[];
};

const LIVE_REC: Array<"intended" | "recording"> = ["intended", "recording"];
const REOPENABLE =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;
const REC_UNAVAILABLE =
  "QA recording unavailable. App observations and review results are separate.";
const sessionIdForTurn = (turnID: string) => deterministicUuid(`kabiro-browser-v1:${turnID}`);
const manifestSchema = z.object({
  bytes: z.number().int().positive().max(maximumRecordingBytes),
  durationMs: z.number().int().nonnegative(),
  note: z.literal("Unchanged frames shortened.").optional(),
});
const workerResultSchema = z.strictObject({
  isError: z.boolean().optional(),
  content: buildBrowserResultInput.shape.content,
  page: z.string().min(1).max(2_048).optional(),
  recordingTimeMs: z.number().int().nonnegative().optional(),
  region: reviewRegion.optional(),
  structuredContent: buildBrowserResultInput.shape.structuredContent,
});

function classifyBrowserFailure(cause: unknown): string | null {
  if (cause instanceof ComputeCapacityError || cause instanceof CommandError) return cause.message;
  if (cause instanceof SubstrateRPCError)
    return "Native Browser compute operation was not confirmed";
  if (cause instanceof RuntimeParentOperationError)
    return REOPENABLE.test(cause.message)
      ? "Browser session ended; open a fresh browser session."
      : null;
  return cause instanceof Error && cause.message.startsWith("Native Browser")
    ? cause.message
    : null;
}

const makeSession = (
  id: string,
  turnID: string,
  changeID: string,
  attemptID: string,
  agentSessionID: string,
  state: "active" | "closed" = "active",
): BrowserSession => ({
  id,
  turnID,
  changeID,
  attemptID,
  agentSessionID,
  ownerID: turnID,
  state,
  cues: [],
});

const CUE_KINDS: Partial<Record<BuildBrowserCall["name"], ReviewCue["kind"]>> = {
  browser_click: "click",
  browser_fill: "fill",
  browser_open: "navigate",
};

function recordFocusCue(
  session: BrowserSession,
  callName: BuildBrowserCall["name"],
  result: z.output<typeof workerResultSchema>,
) {
  const kind = CUE_KINDS[callName];
  if (!kind || result.recordingTimeMs === undefined || session.cues.length >= 256) return;
  const parsed = reviewCueSchema.safeParse({
    tMs: result.recordingTimeMs,
    kind,
    ...(kind !== "navigate" && result.region ? { region: result.region } : {}),
  });
  if (parsed.success) session.cues.push(parsed.data);
}

const parseWorkerOutput = (data: string | undefined) => {
  const parsed = data ? workerResultSchema.safeParse(JSON.parse(data)) : null;
  if (!parsed?.success)
    throw new CommandError("conflict", "Browser returned an invalid observation schema");
  return parsed.data;
};

const browserErrorResult = (content: BuildBrowserResult["content"]): BuildBrowserResult => ({
  isError: true,
  content: [
    ...content.filter((item) => item.type === "text").slice(0, 15),
    {
      type: "text",
      text: "Inspect a fresh browser_snapshot before issuing another UI action. The existing browser remains available for observation, but no successful inspection is claimed by this error. Do not repeat navigation or replay an unconfirmed mutation.",
    },
  ],
});

const buildBrowserResult = (
  session: BrowserSession,
  content: BuildBrowserResult["content"],
  baseContext: Record<string, unknown>,
  extra?: Record<string, unknown>,
) =>
  buildBrowserResultInput.parse({
    content,
    structuredContent: {
      ...baseContext,
      changeId: session.changeID,
      ...(session.pagePath && { page: session.pagePath }),
      ...extra,
    },
  });

export function createBuildBrowserController(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  native: BrowserNativeClient,
  media = createReviewMedia(database),
) {
  const sessions = new Map<string, BrowserSession>();
  const closing = new Map<string, Promise<void>>();
  const closed = createBoundedSet(512);
  const personalTurn = async (turnID: string, attemptID: string) => {
    if (turnID !== attemptID) return;
    const [row] = await database.db
      .select({
        sessionID: workspaceCodingSession.opencodeSessionId,
        spec: workspace.spec,
        userID: workspace.ownerUserId,
      })
      .from(workspaceCodingSession)
      .innerJoin(workspace, eq(workspace.id, workspaceCodingSession.workspaceId))
      .where(
        and(
          eq(workspace.id, attemptID),
          eq(workspace.kind, "personal"),
          isNotNull(workspaceCodingSession.admission),
          query`${workspaceCodingSession.admission}->>'userId' = ${workspace.ownerUserId}::text`,
        ),
      )
      .limit(1);
    return row;
  };
  const authorizePersonalBrowser = async (
    attemptID: string,
    turnID: string,
    authorization: string | null,
  ) => {
    const id = sessionIdForTurn(turnID);
    if (closed.has(id)) return null;
    if (
      !timingSafeEqualString(
        authorization,
        `Bearer ${runtimeBuildBrowserToken(secret, attemptID, 1)}`,
      )
    )
      return null;
    const personal = await personalTurn(turnID, attemptID);
    if (!personal) return null;
    if (closed.has(id) || sessions.get(id)?.state === "closed") return null;
    const session =
      sessions.get(id) ?? makeSession(id, turnID, attemptID, attemptID, personal.sessionID);
    sessions.set(id, session);
    return { session };
  };

  const runNativeOp = (
    s: BrowserSession,
    action: "browser-call" | "browser-recording-start" | "browser-recording-finish",
    call?: BuildBrowserCall,
    signal?: AbortSignal,
  ) =>
    native.operation(
      s,
      {
        operationId: crypto.randomUUID(),
        action,
        runtimeAttemptId: s.attemptID,
        data: JSON.stringify({
          sessionId: s.id,
          turnId: s.turnID,
          agentSessionId: s.agentSessionID,
          ownerId: s.ownerID,
          call: call ?? { name: "", arguments: {} },
        }),
      },
      signal,
    );

  async function interruptRecordings(filter: ReturnType<typeof eq>, reason: string) {
    const rows = await database.db
      .update(reviewMedia)
      .set({ state: "unavailable", reason })
      .where(and(filter, inArray(reviewMedia.state, LIVE_REC)))
      .returning({ ticketId: reviewMedia.ticketId })
      .catch(() => []);
    for (const id of new Set(rows.map((r) => r.ticketId)))
      await notifyChangeById(database.db, id).catch(() => {});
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
      const output = await runNativeOp(session, "browser-recording-start");
      const { startedAt } = z
        .object({ startedAt: z.iso.datetime() })
        .parse(JSON.parse(output.data ?? ""));
      const [rec] = await database.db
        .update(reviewMedia)
        .set({ state: "recording", createdAt: query`${startedAt}::timestamptz` })
        .where(and(eq(reviewMedia.id, id), eq(reviewMedia.state, "intended")))
        .returning({ ticketId: reviewMedia.ticketId });
      if (rec) await notifyChangeById(database.db, rec.ticketId);
    } catch (cause) {
      reportFailure("browser.recording-start")(cause);
      if (id) await interruptRecordings(eq(reviewMedia.id, id), REC_UNAVAILABLE);
    }
  }

  async function finishRecording(session: BrowserSession, signal?: AbortSignal) {
    const [rec] = await database.db
      .select({ id: reviewMedia.id })
      .from(reviewMedia)
      .where(
        and(
          eq(reviewMedia.browserSessionId, session.id),
          eq(reviewMedia.kind, "recording"),
          eq(reviewMedia.state, "recording"),
        ),
      );
    if (!rec) return;
    let staged = false;
    try {
      const finishSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(45_000)])
        : AbortSignal.timeout(45_000);
      const output = await runNativeOp(
        session,
        "browser-recording-finish",
        undefined,
        finishSignal,
      );
      const manifest = manifestSchema.parse(JSON.parse(output.data ?? ""));
      if (!native.openRecordingStream || !media.stageStream)
        throw new Error("Native Browser recording stream is unavailable");
      const opened = await native.openRecordingStream(session, manifest.bytes, finishSignal);
      const proof = await media.stageStream(rec.id, opened.body, manifest.bytes, finishSignal);
      staged = true;
      signal?.throwIfAborted();
      const cues = session.cues.length
        ? session.cues
            .map((cue) => ({
              ...cue,
              tMs: Math.max(
                0,
                manifest.durationMs > 0 ? Math.min(cue.tMs, manifest.durationMs) : cue.tMs,
              ),
            }))
            .sort((a, b) => a.tMs - b.tMs)
        : undefined;
      await database.db.transaction((tx) =>
        media.complete(proof, manifest.durationMs, tx, manifest.note, cues),
      );
    } catch (cause) {
      reportFailure("browser.recording-finish")(cause);
      if (staged) await media.removeObject?.(rec.id).catch(() => {});
      await interruptRecordings(eq(reviewMedia.id, rec.id), REC_UNAVAILABLE);
    }
  }

  const cleanupWatch = createWorkWatch<string>((id) => void closeSession(id).catch(() => {}));

  function closeSession(
    id: string,
    reason = "Recording interrupted. App observations and QA results are retained separately.",
  ) {
    const pending = closing.get(id);
    if (pending) return pending;
    closed.add(id);
    const active = sessions.get(id);
    if (active) active.state = "closed";
    const work = (async () => {
      await interruptRecordings(eq(reviewMedia.browserSessionId, id), reason);
      if (!active) return;
      await native.close(active).then(
        () => {
          if (sessions.get(id) === active) {
            sessions.delete(id);
            cleanupWatch.reset(id);
          }
        },
        () => cleanupWatch.retry(id),
      );
    })().finally(() => {
      if (closing.get(id) === work) closing.delete(id);
    });
    closing.set(id, work);
    return work;
  }

  const closeMatching = async (pred: (s: BrowserSession) => boolean) => {
    const ids = [...sessions.values()].filter(pred).map((s) => s.id);
    await runBounded(ids, 4, (id) => closeSession(id));
  };

  async function runToolCall(
    session: BrowserSession,
    call: BuildBrowserCall,
    signal?: AbortSignal,
  ): Promise<BuildBrowserResult> {
    if (call.name === "browser_open") await native.prepare(session, signal);
    const targetApp = call.name === "browser_open" ? call.arguments.app : session.app;
    const obsAbort = new AbortController();
    const inspectPromise =
      native.inspect && targetApp
        ? native.inspect(
            session,
            targetApp,
            signal ? AbortSignal.any([signal, obsAbort.signal]) : obsAbort.signal,
          )
        : undefined;
    void inspectPromise?.catch(() => {});
    const output = await runNativeOp(session, "browser-call", call, signal);
    signal?.throwIfAborted();
    const result = parseWorkerOutput(output.data);
    if (result.isError) {
      obsAbort.abort();
      return browserErrorResult(result.content);
    }
    if (call.name === "browser_open")
      [session.app, session.pagePath] = [call.arguments.app, call.arguments.path ?? "/"];
    if (result.page) session.pagePath = result.page;
    const baseContext = inspectPromise ? await inspectPromise : result.structuredContent;
    if (!baseContext)
      throw new CommandError("conflict", "Browser returned an invalid observation schema");
    recordFocusCue(session, call.name, result);
    const finalResult = buildBrowserResult(session, result.content, baseContext, {
      ...(result.recordingTimeMs !== undefined && { recordingTimeMs: result.recordingTimeMs }),
      ...(result.region && { region: result.region }),
    });
    if (call.name === "browser_open") await beginRecording(session);
    return finalResult;
  }

  return {
    async prepare(turnID: string) {
      const id = sessionIdForTurn(turnID);
      const run = activeRuns.get(turnID);
      if (!run) {
        const row = await personalTurn(turnID, turnID);
        if (!row || !parseSpecSystemContract(row.spec?.systemContract)?.apps.length)
          throw new CommandError(
            "unavailable",
            "Personal Coding has no declared Apps available for browser inspection",
          );
        await closing.get(id);
        if (sessions.get(id)?.state === "closed") {
          await closeSession(id);
          if (sessions.has(id))
            throw new CommandError("unavailable", "Personal Coding browser is closing");
        }
        closed.delete(id);
        const session = sessions.get(id) ?? makeSession(id, turnID, turnID, turnID, row.sessionID);
        sessions.set(id, session);
        return {
          sessionID: id,
          attemptID: turnID,
          runtimeEndpoint: substrateKabiroURL(
            `/internal/build-browser/${turnID}/${turnID}`,
            native,
          ),
          runtimeBearer: runtimeBuildBrowserToken(secret, turnID),
        };
      }
      if (!run?.changeId || !run.attemptId || !run.sessionId || closed.has(id))
        throw new CommandError("conflict", "Browser requires the current admitted Build execution");
      const [ws] = await database.db
        .select({ id: workspace.id })
        .from(workspace)
        .where(eq(workspace.id, run.attemptId))
        .limit(1);
      if (!ws)
        throw new CommandError("conflict", "Browser requires the current admitted Build execution");
      const session = makeSession(id, turnID, run.changeId, ws.id, run.sessionId);
      sessions.set(id, session);
      return {
        sessionID: session.id,
        attemptID: session.attemptID,
        runtimeEndpoint: substrateKabiroURL(
          `/internal/build-browser/${session.attemptID}/${turnID}`,
          native,
        ),
        runtimeBearer: runtimeBuildBrowserToken(secret, session.attemptID),
      };
    },
    async authorizeRuntime(
      attemptID: string,
      turnID: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ): Promise<{ session: BrowserSession } | null> {
      const id = sessionIdForTurn(turnID);
      const run = activeRuns.get(turnID);
      if (!run) return authorizePersonalBrowser(attemptID, turnID, authorization);
      if (purpose !== "facade" && closed.has(id)) return null;
      if (
        !run.changeId ||
        !run.sessionId ||
        run.attemptId !== attemptID ||
        activeRuns.byChange(run.changeId)?.id !== turnID ||
        !timingSafeEqualString(
          authorization,
          `Bearer ${runtimeBuildBrowserToken(secret, attemptID, 1)}`,
        )
      )
        return null;
      const [ws] = await database.db
        .select({ id: workspace.id })
        .from(workspace)
        .where(and(eq(workspace.id, attemptID), eq(workspace.ticketId, run.changeId)))
        .limit(1);
      if (!ws) return null;
      const existing = sessions.get(id);
      if (existing) return { session: existing };
      const state: "active" | "closed" = closed.has(id) ? "closed" : "active";
      const session = makeSession(id, run.id, run.changeId, attemptID, run.sessionId, state);
      if (state === "active") sessions.set(id, session);
      return { session };
    },
    async call(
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
        if (
          call.name === "browser_http_observations" &&
          native.httpObservations &&
          native.inspect
        ) {
          if (!session.app)
            throw new CommandError("conflict", "Open a declared App before inspecting it");
          const page = native.httpObservations(session, session.app, call.arguments.after ?? 0);
          const ctx = await native.inspect(session, session.app, signal);
          signal?.throwIfAborted();
          return buildBrowserResult(session, [{ type: "text", text: JSON.stringify(page) }], ctx);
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
    },
    async finishTurnRecording(turnID: string, signal?: AbortSignal) {
      const active = sessions.get(sessionIdForTurn(turnID));
      if (active?.state === "active") await finishRecording(active, signal).catch(() => {});
    },
    closeTurn: (turnID: string) =>
      closeSession(
        sessionIdForTurn(turnID),
        "Recording interrupted. No App actions were repeated.",
      ),
    closeChange: (changeID: string) => closeMatching((s) => s.changeID === changeID),
    async recover(attemptID?: string) {
      await closeMatching((s) =>
        attemptID === undefined ? true : s.attemptID === attemptID && s.state === "closed",
      );
      await native.recover?.(attemptID);
    },
    close: cleanupWatch.close,
  };
}
