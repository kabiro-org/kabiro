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
import {
  RuntimeParentOperationError,
  runtimeBuildBrowserToken,
  substrateKabiroURL,
} from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createReviewMedia, maximumRecordingBytes } from "../../coding/review/api";
import type { createSubstrateBrowsers } from "../../coding/runtime/api";
import { reportFailure } from "../../platform/server/failure-log";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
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

const LIVE_RECORDING_STATES: Array<"intended" | "recording"> = ["intended", "recording"];
const REOPENABLE_PARENT =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;
const sessionIdForTurn = (turnID: string) => deterministicUuidV5(`kabiro-browser-v1:${turnID}`);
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
  structuredContent: buildBrowserResultInput.shape.structuredContent,
});

const opPayload = (s: BrowserSession, action: BrowserAction, call?: BuildBrowserCall) => ({
  operationId: crypto.randomUUID(),
  action,
  runtimeAttemptId: s.attemptID,
  generation: s.generation,
  data: JSON.stringify({
    sessionId: s.id,
    turnId: s.turnID,
    agentSessionId: s.agentSessionID,
    ownerId: s.ownerID,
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
  return cause instanceof Error && cause.message.startsWith("Native Browser")
    ? cause.message
    : null;
}

function verifyWebMStream(body: ReadableStream<Uint8Array>, expectedBytes: number) {
  const hdr = new Uint8Array(4);
  let [filled, seen] = [0, 0];
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        seen += chunk.byteLength;
        if (seen > expectedBytes)
          return ctrl.error(new CommandError("conflict", "Recording exceeds declared size"));
        if (filled < 4) {
          const take = Math.min(4 - filled, chunk.byteLength);
          hdr.set(chunk.subarray(0, take), filled);
          filled += take;
          if (filled < 4) return;
          if (new DataView(hdr.buffer).getUint32(0) !== 0x1a45dfa3)
            return ctrl.error(new CommandError("conflict", "Recording is not WebM"));
          ctrl.enqueue(hdr.slice());
          if (take < chunk.byteLength) ctrl.enqueue(chunk.subarray(take));
          return;
        }
        ctrl.enqueue(chunk);
      },
      flush(ctrl) {
        if (filled < 4 || seen !== expectedBytes)
          ctrl.error(new CommandError("conflict", "Recording is not WebM"));
      },
    }),
  );
}

export function createBuildBrowserController(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  native: BrowserNativeClient,
  media = createReviewMedia(database),
) {
  const turns = createAgentTurnStore(database);
  const states = new Map<string, { app: string; pagePath: string }>();
  const sessions = new Map<string, BrowserSession>();
  const pendingCleanup = new Map<string, BrowserSession>();
  const closedIDs = new Set<string>();

  const makeSession = (
    p: Omit<BrowserSession, "ordinal" | "ownerID" | "state">,
  ): BrowserSession => ({
    ...p,
    ordinal: 1,
    ownerID: p.turnID,
    state: closedIDs.has(p.id) ? "closed" : "active",
  });

  async function interruptRecordings(
    target:
      | { kind: "recording"; id: string }
      | { kind: "session"; sessionID: string }
      | { kind: "turn"; turnID: string },
    reason: string,
  ) {
    const filter =
      target.kind === "recording"
        ? eq(reviewMedia.id, target.id)
        : eq(
            reviewMedia.browserSessionId,
            target.kind === "session" ? target.sessionID : sessionIdForTurn(target.turnID),
          );
    const rows = await database.db
      .update(reviewMedia)
      .set({ state: "unavailable", reason })
      .where(and(filter, inArray(reviewMedia.state, LIVE_RECORDING_STATES)))
      .returning({ changeId: reviewMedia.changeId })
      .catch(() => []);
    for (const cid of new Set(rows.map((r) => r.changeId)))
      await notifyChangeById(database.db, cid).catch(() => {});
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
      const out = await native.operation(session, opPayload(session, "browser-recording-start"));
      const started = z.object({ startedAt: z.iso.datetime() }).parse(JSON.parse(out.data ?? ""));
      const [rec] = await database.db
        .update(reviewMedia)
        .set({ state: "recording", createdAt: query`${started.startedAt}::timestamptz` })
        .where(and(eq(reviewMedia.id, id), eq(reviewMedia.state, "intended")))
        .returning({ changeId: reviewMedia.changeId });
      if (rec) await notifyChangeById(database.db, rec.changeId);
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
    try {
      const sig = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(45_000)])
        : AbortSignal.timeout(45_000);
      const out = await native.operation(
        session,
        opPayload(session, "browser-recording-finish"),
        sig,
      );
      const manifest = manifestSchema.parse(JSON.parse(out.data ?? ""));
      let proof: { id: string; bytes: number };
      if (native.openRecordingStream && media.stageStream) {
        const opened = await native.openRecordingStream(session, manifest.bytes, sig);
        if (opened.contentLength !== undefined && opened.contentLength !== manifest.bytes) {
          await opened.body.cancel().catch(() => {});
          throw new Error("Recording size does not match manifest");
        }
        proof = await media.stageStream(
          rec.id,
          verifyWebMStream(opened.body, manifest.bytes),
          manifest.bytes,
          sig,
        );
      } else {
        if (!native.downloadRecording)
          throw new Error("Native Browser recording download is unavailable");
        const bytes = await native.downloadRecording(session, manifest.bytes, sig);
        if (bytes.byteLength !== manifest.bytes || bytes.readUInt32BE(0) !== 0x1a45dfa3)
          throw new Error("Recording is not WebM");
        proof = await media.stage(rec.id, bytes);
      }
      signal?.throwIfAborted();
      await database.db.transaction((tx) =>
        media.complete(proof, manifest.durationMs, tx, manifest.note),
      );
    } catch (cause) {
      reportFailure("browser.recording-finish")(cause);
      await interruptRecordings(
        { kind: "recording", id: rec.id },
        "QA recording unavailable. App observations and review results are separate.",
      );
    }
  }

  const cleanupWatch = createWorkWatch<string>((id) => void closeSession(id).catch(() => {}));

  async function closeSession(id: string) {
    states.delete(id);
    closedIDs.add(id);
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

  async function closeMatching(pred: (s: BrowserSession) => boolean) {
    const ids = new Set<string>();
    for (const [id, s] of sessions) if (pred(s)) ids.add(id);
    for (const [id, s] of pendingCleanup) if (pred(s)) ids.add(id);
    await runBounded([...ids], 4, closeSession);
    return ids.size > 0;
  }

  const parseWorker = (data: string | undefined) => {
    if (!data) throw new CommandError("conflict", "Browser result unavailable");
    const parsed = workerResultSchema.safeParse(JSON.parse(data));
    if (!parsed.success)
      throw new CommandError("conflict", "Browser returned an invalid observation schema");
    return parsed.data;
  };

  const recordState = (
    id: string,
    call: BuildBrowserCall,
    page: string | undefined,
    fallbackApp: string,
  ) => {
    const prev = states.get(id) ?? { app: fallbackApp, pagePath: "/" };
    const next = {
      app: call.name === "browser_open" ? call.arguments.app : prev.app,
      pagePath:
        page ?? (call.name === "browser_open" ? (call.arguments.path ?? "/") : prev.pagePath),
    };
    states.set(id, next);
    return next;
  };

  async function runToolCall(
    session: BrowserSession,
    call: BuildBrowserCall,
    signal?: AbortSignal,
  ): Promise<BuildBrowserResult> {
    if (call.name === "browser_open") await native.prepare(session, signal);
    const targetApp =
      call.name === "browser_open" ? call.arguments.app : states.get(session.id)?.app;
    const obsAbort = new AbortController();
    const obsSig = signal ? AbortSignal.any([signal, obsAbort.signal]) : obsAbort.signal;
    const inspectP =
      native.inspect && targetApp ? native.inspect(session, targetApp, obsSig) : undefined;
    void inspectP?.catch(() => {});

    const out = await native.operation(session, opPayload(session, "browser-call", call), signal);
    signal?.throwIfAborted();
    const result = parseWorker(out.data);
    if (result.isError) {
      obsAbort.abort();
      return {
        isError: true,
        content: [
          ...result.content.filter((i) => i.type === "text").slice(0, 15),
          {
            type: "text",
            text: "Inspect a fresh browser_snapshot before issuing another UI action. The existing browser remains available for observation, but no successful inspection is claimed by this error. Do not repeat navigation or replay an unconfirmed mutation.",
          },
        ],
      };
    }

    const next = recordState(session.id, call, result.page, targetApp ?? "");
    const baseCtx = inspectP ? await inspectP : result.structuredContent;
    if (!baseCtx)
      throw new CommandError("conflict", "Browser returned an invalid observation schema");
    const finalResult = buildBrowserResultInput.parse({
      content: result.content,
      structuredContent: {
        ...baseCtx,
        changeId: session.changeID,
        ...(next.pagePath ? { page: next.pagePath } : {}),
        ...(result.recordingTimeMs !== undefined
          ? { recordingTimeMs: result.recordingTimeMs }
          : {}),
      },
    });
    if (call.name === "browser_open") await beginRecording(session);
    return finalResult;
  }

  return {
    async prepare(turnID: string) {
      const id = sessionIdForTurn(turnID);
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
        const [att] = await db
          .select({
            id: runtimeAttempt.id,
            generation: runtimeAttempt.generation,
            spec: runtimeAttempt.spec,
          })
          .from(runtimeAttempt)
          .where(eq(runtimeAttempt.id, turn.attemptID));
        if (!att) return;
        session = makeSession({
          id,
          turnID,
          changeID: turn.changeID,
          attemptID: att.id,
          generation: Number(att.generation),
          agentSessionID: turn.agentSessionID,
        });
        if (session.state === "active") sessions.set(id, session);
        runtimeConfig = att.spec;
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
    ) {
      const id = sessionIdForTurn(turnID);
      if (purpose !== "facade" && closedIDs.has(id)) return null;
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
      const session = makeSession({
        id,
        turnID: row.turnId,
        changeID: row.changeId,
        attemptID,
        generation: Number(row.generation),
        agentSessionID: row.agentSessionId,
      });
      if (session.state === "active" && !sessions.has(id)) sessions.set(id, session);
      return { session };
    },

    async call(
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
        if (
          call.name === "browser_http_observations" &&
          native.httpObservations &&
          native.inspect
        ) {
          const cur = states.get(session.id);
          if (!cur?.app)
            throw new CommandError("conflict", "Open a declared App before inspecting it");
          const page = native.httpObservations(session, cur.app, call.arguments.after ?? 0);
          const ctx = await native.inspect(session, cur.app, signal);
          signal?.throwIfAborted();
          return buildBrowserResultInput.parse({
            content: [{ type: "text", text: JSON.stringify(page) }],
            structuredContent: {
              ...ctx,
              changeId: session.changeID,
              ...(cur.pagePath ? { page: cur.pagePath } : {}),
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
    },

    async finishTurnRecording(turnID: string, signal?: AbortSignal) {
      const active = sessions.get(sessionIdForTurn(turnID));
      if (active?.state === "active") await finishRecording(active, signal).catch(() => {});
    },
    async closeTurn(turnID: string) {
      closedIDs.add(sessionIdForTurn(turnID));
      await interruptRecordings(
        { kind: "turn", turnID },
        "Recording interrupted. No App actions were repeated.",
      );
      await closeMatching((s) => s.turnID === turnID);
    },
    closeChange: async (changeID: string) =>
      void (await closeMatching((s) => s.changeID === changeID)),
    reconcileCleanup: () => closeMatching((s) => pendingCleanup.has(s.id)),
    recover: async (attemptID?: string) =>
      void (await closeMatching(
        (s) => attemptID === undefined || (s.attemptID === attemptID && pendingCleanup.has(s.id)),
      )),
    close: cleanupWatch.close,
  };
}
