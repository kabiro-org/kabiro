import { and, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, change, reviewMedia, runtimeAttempt, verification } from "#db/schema";
import {
  type BuildBrowserCall,
  type BuildBrowserResult,
  buildBrowserCallInput,
  buildBrowserResultInput,
} from "#domain/agent-execution";
import { type ReviewCue, reviewCueSchema } from "#domain/review";
import {
  RuntimeParentOperationError,
  runtimeBuildBrowserToken,
  substrateKabiroURL,
} from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createReviewMedia, maximumRecordingBytes } from "../../coding/review/api";
import type { createSubstrateBrowsers } from "../../coding/runtime/api";
import { createWorkWatch } from "../../shared/run-bounded";
import { reportFailure } from "../../platform/server/failure-log";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  createAgentTurnStore,
  DISPATCHED_TURN_STATES,
  deterministicUuidV5,
  timingSafeEqualString,
} from "../turn-authority/api";

type BrowserNativeClient = Pick<
  ReturnType<typeof createSubstrateBrowsers>,
  "prepare" | "operation" | "close"
> &
  Partial<
    Pick<
      ReturnType<typeof createSubstrateBrowsers>,
      "openRecordingStream" | "downloadRecording" | "inspect" | "httpObservations"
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
};
type BrowserAction = "browser-call" | "browser-recording-start" | "browser-recording-finish";
type SessionRuntimeState = {
  app: string;
  pagePath: string;
  snapshotLabels: Map<string, string>;
  cues: ReviewCue[];
};

const LIVE_RECORDING_STATES: Array<"intended" | "recording"> = ["intended", "recording"];
const REOPENABLE_PARENT =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;
const CUE_LABEL_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "treeitem",
  "heading",
]);
const SNAPSHOT_LINE = /^\s*-?\s*([A-Za-z]+)\s+"((?:[^"\\]|\\.)*)"[^\n]*\[ref=(@?e[0-9]{1,8})\]/;
const browserSessionIdForTurn = (turnID: string) =>
  deterministicUuidV5(`kabiro-browser-v1:${turnID}`);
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
  structuredContent: buildBrowserResultInput.shape.structuredContent,
});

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

const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
const sanitizeCueLabel = (raw: string) =>
  raw.trim().replace(/\s+/g, " ").slice(0, 60).trim() || undefined;
const normalizeRef = (uid: string) => (uid.startsWith("@") ? uid : `@${uid}`);

function extractSnapshotLabels(content: BuildBrowserResult["content"]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const item of content) {
    if (item.type !== "text" || !item.text) continue;
    for (const line of item.text.split("\n")) {
      if (labels.size >= 512) return labels;
      const [, role, text, ref] = SNAPSHOT_LINE.exec(line) ?? [];
      if (!role || text === undefined || !ref || !CUE_LABEL_ROLES.has(role.toLowerCase())) continue;
      const label = sanitizeCueLabel(text.replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
      if (label) labels.set(normalizeRef(ref), label);
    }
  }
  return labels;
}

function recordObservationCue(
  state: SessionRuntimeState,
  call: BuildBrowserCall,
  content: BuildBrowserResult["content"],
  tMs: number | undefined,
) {
  if (call.name === "browser_snapshot") {
    const parsed = extractSnapshotLabels(content);
    if (parsed.size > 0) state.snapshotLabels = parsed;
    return;
  }
  if (call.name === "browser_open") state.snapshotLabels.clear();
  if (tMs === undefined || state.cues.length >= 256) return;
  const push = (cue: ReviewCue) => {
    const parsed = reviewCueSchema.safeParse(cue);
    if (parsed.success) state.cues.push(parsed.data);
  };
  if (call.name === "browser_open") {
    const label = sanitizeCueLabel(state.pagePath);
    push({ tMs, kind: "navigate", ...(label ? { label } : {}) });
  } else if (call.name === "browser_click" || call.name === "browser_fill") {
    const label = state.snapshotLabels.get(normalizeRef(call.arguments.uid));
    push({
      tMs,
      kind: call.name === "browser_fill" ? "fill" : "click",
      ...(label ? { label } : {}),
    });
  } else if (call.name === "browser_press_key") {
    const label = sanitizeCueLabel(call.arguments.key);
    if (label) push({ tMs, kind: "key", label });
  } else if (call.name === "browser_resize") {
    push({
      tMs,
      kind: "viewport",
      region: {
        x: 0,
        y: 0,
        width: round4(Math.min(1, call.arguments.width / 1280)),
        height: round4(Math.min(1, call.arguments.height / 720)),
      },
    });
  }
}

function verifyWebMStream(
  body: ReadableStream<Uint8Array>,
  expectedBytes: number,
): ReadableStream<Uint8Array> {
  const header = new Uint8Array(4);
  let headerFilled = 0;
  let seenBytes = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seenBytes += chunk.byteLength;
        if (seenBytes > expectedBytes)
          return controller.error(new CommandError("conflict", "Recording exceeds declared size"));
        if (headerFilled < 4) {
          const take = Math.min(4 - headerFilled, chunk.byteLength);
          header.set(chunk.subarray(0, take), headerFilled);
          headerFilled += take;
          if (headerFilled < 4) return;
          const magic =
            (((header[0] ?? 0) << 24) |
              ((header[1] ?? 0) << 16) |
              ((header[2] ?? 0) << 8) |
              (header[3] ?? 0)) >>>
            0;
          if (magic !== 0x1a45dfa3)
            return controller.error(new CommandError("conflict", "Recording is not WebM"));
          controller.enqueue(header.slice());
          if (take < chunk.byteLength) controller.enqueue(chunk.subarray(take));
          return;
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (headerFilled < 4 || seenBytes !== expectedBytes)
          controller.error(new CommandError("conflict", "Recording is not WebM"));
      },
    }),
  );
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
  const turns = createAgentTurnStore(database);
  const sessionStates = new Map<string, SessionRuntimeState>();
  const sessions = new Map<string, BrowserSession>();
  const pendingCleanup = new Map<string, BrowserSession>();
  const closedSessionIDs = new Set<string>();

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
      .returning({ changeId: reviewMedia.changeId })
      .catch(() => []);
    for (const changeId of new Set(interrupted.map((r) => r.changeId)))
      await notifyChangeById(database.db, changeId).catch(() => {});
  }

  async function dispatch(
    session: BrowserSession,
    action: BrowserAction,
    call?: BuildBrowserCall,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (action === "browser-call" && call?.name === "browser_open")
      await native.prepare(session, signal);
    return native.operation(session, buildOperationPayload(session, action, call), signal);
  }

  async function beginRecording(session: BrowserSession) {
    let id: string | undefined;
    try {
      const [review] = await database.db
        .select({
          id: verification.reviewId,
          changeId: verification.changeId,
          commitSha: verification.commitSha,
        })
        .from(verification)
        .where(eq(verification.reviewTurnId, session.turnID))
        .limit(1);
      if (!review?.id) return;
      const [intent] = await database.db
        .insert(reviewMedia)
        .values({
          id: session.id,
          changeId: review.changeId,
          reviewId: review.id,
          browserSessionId: session.id,
          kind: "recording",
          commitSha: review.commitSha,
          runtimeAttemptId: session.attemptID,
          state: "intended",
        })
        .onConflictDoNothing()
        .returning({
          id: reviewMedia.id,
          state: reviewMedia.state,
          changeId: reviewMedia.changeId,
        });
      if (intent?.state !== "intended") return;
      id = intent.id;
      await notifyChangeById(database.db, intent.changeId);
      const output = await dispatch(session, "browser-recording-start");
      const started = z
        .object({ startedAt: z.iso.datetime() })
        .parse(JSON.parse(output.data ?? ""));
      const [recording] = await database.db
        .update(reviewMedia)
        .set({ state: "recording", createdAt: query`${started.startedAt}::timestamptz` })
        .where(and(eq(reviewMedia.id, id), eq(reviewMedia.state, "intended")))
        .returning({ changeId: reviewMedia.changeId });
      if (recording) await notifyChangeById(database.db, recording.changeId);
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
      const output = await dispatch(session, "browser-recording-finish", undefined, finishSignal);
      const manifest = recordingManifestInput.parse(JSON.parse(output.data ?? ""));
      let proof: { id: string; bytes: number };
      if (native.openRecordingStream && media.stageStream) {
        const opened = await native.openRecordingStream(session, manifest.bytes, finishSignal);
        if (opened.contentLength !== undefined && opened.contentLength !== manifest.bytes) {
          await opened.body.cancel().catch(() => {});
          throw new Error("Recording size does not match manifest");
        }
        const verified = verifyWebMStream(opened.body, manifest.bytes);
        proof = await media.stageStream(recording.id, verified, manifest.bytes, finishSignal);
      } else {
        if (!native.downloadRecording)
          throw new Error("Native Browser recording download is unavailable");
        const bytes = await native.downloadRecording(session, manifest.bytes, finishSignal);
        if (bytes.byteLength !== manifest.bytes || bytes.readUInt32BE(0) !== 0x1a45dfa3)
          throw new Error("Recording is not WebM");
        proof = await media.stage(recording.id, bytes);
      }
      signal?.throwIfAborted();
      const rawCues = sessionStates.get(session.id)?.cues ?? [];
      const cues = rawCues.length
        ? rawCues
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
      await interruptRecordings(
        { kind: "recording", id: recording.id },
        "QA recording unavailable. App observations and review results are separate.",
      );
    }
  }

  const cleanupWatch = createWorkWatch<string>((id) => void closeSession(id).catch(() => {}));

  async function closeSession(id: string) {
    sessionStates.delete(id);
    closedSessionIDs.add(id);
    const active = sessions.get(id) ?? pendingCleanup.get(id);
    if (!active) return;
    const closed: BrowserSession = { ...active, state: "closed" };
    sessions.delete(id);
    pendingCleanup.set(id, closed);
    await interruptRecordings(
      { kind: "session", sessionID: id },
      "Recording interrupted. App observations and QA results are retained separately.",
    );
    await native.close(closed).then(
      () => {
        pendingCleanup.delete(id);
        cleanupWatch.reset(id);
      },
      () => cleanupWatch.retry(id),
    );
  }

  async function closeMatching(predicate: (session: BrowserSession) => boolean) {
    const ids = new Set<string>();
    for (const [id, session] of sessions) if (predicate(session)) ids.add(id);
    for (const [id, session] of pendingCleanup) if (predicate(session)) ids.add(id);
    await runBounded([...ids], 4, (id) => closeSession(id));
    return ids.size > 0;
  }

  function updateSessionState(
    sessionId: string,
    call: BuildBrowserCall,
    result: z.infer<typeof workerResultInput>,
    fallbackApp: string,
  ) {
    const state = sessionStates.get(sessionId) ?? {
      app: fallbackApp,
      pagePath: "/",
      snapshotLabels: new Map<string, string>(),
      cues: [],
    };
    if (call.name === "browser_open") {
      state.app = call.arguments.app;
      state.pagePath = call.arguments.path ?? "/";
    }
    if (result.page) state.pagePath = result.page;
    sessionStates.set(sessionId, state);
    recordObservationCue(state, call, result.content, result.recordingTimeMs);
    return state;
  }

  async function runToolCall(
    session: BrowserSession,
    call: BuildBrowserCall,
    signal?: AbortSignal,
  ): Promise<BuildBrowserResult> {
    if (call.name === "browser_open") await native.prepare(session, signal);
    const targetApp =
      call.name === "browser_open" ? call.arguments.app : sessionStates.get(session.id)?.app;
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

    const state = updateSessionState(session.id, call, result, targetApp ?? "");
    const baseContext = inspectPromise ? await inspectPromise : result.structuredContent;
    if (!baseContext)
      throw new CommandError("conflict", "Browser returned an invalid observation schema");
    const finalResult = buildBrowserResultInput.parse({
      content: result.content,
      structuredContent: {
        ...baseContext,
        changeId: session.changeID,
        ...(state.pagePath ? { page: state.pagePath } : {}),
        ...(result.recordingTimeMs !== undefined
          ? { recordingTimeMs: result.recordingTimeMs }
          : {}),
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
    const [reported] = await database.db
      .select({ id: verification.reviewId })
      .from(verification)
      .where(
        and(eq(verification.reviewTurnId, session.turnID), isNotNull(verification.reviewResult)),
      );
    if (reported)
      throw new CommandError(
        "conflict",
        "Review report is already recorded. Finish this review without further App actions.",
      );
    if (session.state === "closed")
      throw new CommandError(
        "conflict",
        "The browser session ended. Start a new authorized turn to continue inspection.",
      );
    try {
      if (call.name === "browser_http_observations" && native.httpObservations && native.inspect) {
        const existing = sessionStates.get(session.id);
        if (!existing?.app)
          throw new CommandError("conflict", "Open a declared App before inspecting it");
        const page = native.httpObservations(session, existing.app, call.arguments.after ?? 0);
        const ctx = await native.inspect(session, existing.app, signal);
        signal?.throwIfAborted();
        return buildBrowserResultInput.parse({
          content: [{ type: "text", text: JSON.stringify(page) }],
          structuredContent: {
            ...ctx,
            changeId: session.changeID,
            ...(existing.pagePath ? { page: existing.pagePath } : {}),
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
      let session: BrowserSession | undefined;
      let runtimeConfig: unknown;
      const allowed = await turns.validateExecution(turnID, async (db) => {
        const [turn] = await db
          .select({
            changeID: agentTurn.changeId,
            attemptID: agentTurn.codingRuntimeAttemptId,
            agentSessionID: agentTurn.codingSessionId,
            promptID: agentTurn.codingPromptId,
          })
          .from(agentTurn)
          .where(eq(agentTurn.id, turnID));
        if (!turn) throw new CommandError("conflict", "Build admission was not found");
        if (!turn.promptID || !turn.attemptID || !turn.changeID || !turn.agentSessionID) return;
        const [attempt] = await db
          .select({
            id: runtimeAttempt.id,
            generation: runtimeAttempt.generation,
            runtimeConfig: runtimeAttempt.spec,
          })
          .from(runtimeAttempt)
          .where(eq(runtimeAttempt.id, turn.attemptID));
        if (!attempt) return;
        const next: BrowserSession = {
          id,
          ordinal: 1,
          turnID,
          changeID: turn.changeID,
          attemptID: attempt.id,
          generation: Number(attempt.generation),
          agentSessionID: turn.agentSessionID,
          ownerID: turnID,
          state: closedSessionIDs.has(id) ? "closed" : "active",
        };
        if (next.state === "active") sessions.set(id, next);
        session = next;
        runtimeConfig = attempt.runtimeConfig;
      });
      if (!allowed || session?.state !== "active")
        throw new CommandError("conflict", "Browser requires the current admitted Build execution");
      return {
        sessionID: session.id,
        attemptID: session.attemptID,
        runtimeEndpoint: substrateKabiroURL(
          `/internal/build-browser/${session.attemptID}/${turnID}`,
          runtimeConfig,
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
      if (purpose !== "facade" && closedSessionIDs.has(id)) return null;
      const [row] = await database.db
        .select({
          turnId: agentTurn.id,
          changeId: agentTurn.changeId,
          agentSessionId: agentTurn.codingSessionId,
          generation: runtimeAttempt.generation,
        })
        .from(agentTurn)
        .innerJoin(change, eq(change.id, agentTurn.changeId))
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, agentTurn.codingRuntimeAttemptId))
        .where(
          and(
            eq(change.sessionActiveTurnId, agentTurn.id),
            inArray(agentTurn.state, DISPATCHED_TURN_STATES),
            eq(runtimeAttempt.id, attemptID),
            eq(runtimeAttempt.state, "ready"),
            eq(runtimeAttempt.changeId, agentTurn.changeId),
            eq(agentTurn.id, turnID),
          ),
        )
        .limit(1);
      if (
        !row?.changeId ||
        !row.agentSessionId ||
        !timingSafeEqualString(
          authorization,
          `Bearer ${runtimeBuildBrowserToken(secret, attemptID, Number(row.generation))}`,
        )
      )
        return null;
      const state: "active" | "closed" = closedSessionIDs.has(id) ? "closed" : "active";
      const session: BrowserSession = {
        id,
        ordinal: 1,
        turnID: row.turnId,
        changeID: row.changeId,
        attemptID,
        generation: Number(row.generation),
        agentSessionID: row.agentSessionId,
        ownerID: row.turnId,
        state,
      };
      if (state === "active" && !sessions.has(id)) sessions.set(id, session);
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
      closedSessionIDs.add(browserSessionIdForTurn(turnID));
      await interruptRecordings(
        { kind: "turn", turnID },
        "Recording interrupted. No App actions were repeated.",
      );
      await closeMatching((s) => s.turnID === turnID);
    },
    closeChange: async (changeID: string) => {
      await closeMatching((s) => s.changeID === changeID);
    },
    reconcileCleanup: () => closeMatching((s) => pendingCleanup.has(s.id)),
    recover: async (attemptID?: string) => {
      await closeMatching((s) =>
        attemptID === undefined ? true : s.attemptID === attemptID && pendingCleanup.has(s.id),
      );
    },
    close: cleanupWatch.close,
  };
}
