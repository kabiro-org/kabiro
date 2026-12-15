import { setTimeout as delay } from "node:timers/promises";
import { and, desc, eq, inArray, isNotNull, ne, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { notifyChangeById, notifyRuntimeAttemptById } from "#db/invalidation";
import { browserSession, candidateReview, reviewMedia } from "#db/schema";
import {
  type BuildBrowserResult,
  buildBrowserCallInput,
  buildBrowserResultInput,
  type DesktopCall,
  desktopCallInput,
} from "#domain/agent-execution";
import { reviewCueSchema } from "#domain/review";
import { createReviewMedia, maximumRecordingBytes } from "../../coding/review/api";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createAgentTurnStore } from "../turn-authority/api";
import {
  authorizeBrowserLease,
  authorizeBrowserTarget,
  type BrowserAction,
  type BrowserControllerDatabase,
  type BrowserNativeClient,
  type BrowserOperationCall,
  type BrowserSession,
  browserSessionColumns,
  buildBrowserOperationPayload,
  classifyBrowserFailure,
  LIVE_RECORDING_STATES,
  ownerIdentity,
  prepareBrowserSession,
  toBrowserSession,
} from "./browser-controller-session";

const recordingManifestInput = z.object({
  bytes: z.number().int().positive().max(maximumRecordingBytes),
  durationMs: z.number().int().nonnegative(),
  note: z.literal("Unchanged frames shortened.").optional(),
  cues: z.unknown().optional(),
});

function parseRecordingCues(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  const valid = raw.flatMap((entry) => {
    const parsed = reviewCueSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  return valid.length > 0 ? valid.slice(0, 256) : undefined;
}
const MAX_RECORDING_CHUNK_BYTES = 524_288;
const recordingPendingInput = z.strictObject({ state: z.literal("pending") });
const recordingChunkInput = z.object({ offset: z.number().int(), data: z.string().max(720_000) });
const CLOSED_NEEDS_NATIVE_CLEANUP = and(
  eq(browserSession.state, "closed"),
  query`(${browserSession.native} IS NOT NULL AND (${browserSession.native}->>'state') IS DISTINCT FROM 'closed')`,
);
const NEEDS_CLEANUP = or(
  ne(browserSession.state, "closed"),
  query`(${browserSession.native} IS NOT NULL AND (${browserSession.native}->>'state') IS DISTINCT FROM 'closed')`,
);

export function createBuildBrowserController(
  database: BrowserControllerDatabase,
  secret: string,
  native: BrowserNativeClient,
  media = createReviewMedia(database),
) {
  const turns = createAgentTurnStore(database);
  const turnCalls = new Map<string, Set<string>>();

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
          : query`${reviewMedia.browserSessionId} IN (SELECT id FROM kabiro.browser_session WHERE turn_id = ${target.turnID})`;
    const interrupted = await database.db
      .update(reviewMedia)
      .set({ state: "unavailable", reason })
      .where(and(scopeFilter, inArray(reviewMedia.state, LIVE_RECORDING_STATES)))
      .returning({ changeId: reviewMedia.changeId })
      .catch(() => []);
    for (const changeId of new Set(interrupted.map((r) => r.changeId))) {
      await notifyChangeById(database.db, changeId).catch(() => {});
    }
  }

  async function dispatch(
    session: BrowserSession,
    ownerToken: string,
    action: BrowserAction,
    call?: BrowserOperationCall,
    signal?: AbortSignal,
    authorizedExpiresAt?: string,
  ) {
    signal?.throwIfAborted();
    const exp = authorizedExpiresAt ?? (await authorizeBrowserLease(database, session, ownerToken));
    if (!exp) throw new CommandError("conflict", "Browser Build authority changed before dispatch");
    if (action === "browser-call" && call?.name === "browser_open") {
      await native.prepare(session, signal);
    }
    return native.operation(session, buildBrowserOperationPayload(session, action, exp, call));
  }

  async function beginRecording(
    session: BrowserSession,
    ownerToken: string,
    authorizedExpiresAt?: string,
  ) {
    let id: string | undefined;
    try {
      const [review] = await database.db
        .select({
          id: candidateReview.id,
          changeId: candidateReview.changeId,
          commitSha: candidateReview.commitSha,
        })
        .from(candidateReview)
        .where(eq(candidateReview.turnId, session.turnID))
        .limit(1);
      if (!review) return;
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
      const output = await dispatch(
        session,
        ownerToken,
        "browser-recording-start",
        undefined,
        undefined,
        authorizedExpiresAt,
      );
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
      if (id) {
        await interruptRecordings(
          { kind: "recording", id },
          "QA recording unavailable. App observations and review results are separate.",
        );
      }
    }
  }

  async function finishRecording(
    session: BrowserSession,
    ownerToken: string,
    signal?: AbortSignal,
  ) {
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
      let manifest: z.infer<typeof recordingManifestInput>;
      for (let wait = 50; ; wait = Math.min(wait * 2, 250)) {
        const startedAt = Date.now();
        const output = await dispatch(
          session,
          ownerToken,
          "browser-recording-finish",
          undefined,
          finishSignal,
        );
        const value: unknown = JSON.parse(output.data ?? "");
        if (!recordingPendingInput.safeParse(value).success) {
          manifest = recordingManifestInput.parse(value);
          break;
        }
        const remaining = wait - (Date.now() - startedAt);
        if (remaining > 0) await delay(remaining, undefined, { signal: finishSignal });
      }
      const exp = new Date(Date.now() + 25_000).toISOString();
      const fetchChunk = async (offset: number, length: number) => {
        signal?.throwIfAborted();
        const payload = buildBrowserOperationPayload(session, "browser-recording-chunk", exp, {
          name: "recording_chunk",
          arguments: { offset, length },
        });
        const output = await native.operation(session, payload);
        const chunk = recordingChunkInput.parse(JSON.parse(output.data ?? ""));
        if (chunk.offset !== offset) throw new Error("Recording chunk did not match its manifest");
        return Buffer.from(chunk.data, "base64");
      };
      const first = await fetchChunk(0, MAX_RECORDING_CHUNK_BYTES);
      const chunkSize = first.byteLength;
      if (
        chunkSize <= 0 ||
        chunkSize > manifest.bytes ||
        (chunkSize < manifest.bytes && chunkSize > MAX_RECORDING_CHUNK_BYTES)
      ) {
        throw new Error("Recording chunk did not match its manifest");
      }
      const total = Math.ceil(manifest.bytes / chunkSize);
      const chunks = new Array<Buffer>(total);
      chunks[0] = first;
      if (total > 1) {
        await runBounded(
          Array.from({ length: total - 1 }, (_, i) => i + 1),
          6,
          async (index) => {
            const offset = index * chunkSize;
            const part = await fetchChunk(offset, chunkSize);
            if (part.byteLength !== Math.min(chunkSize, manifest.bytes - offset)) {
              throw new Error("Recording chunk did not match its manifest");
            }
            chunks[index] = part;
          },
        );
      }
      const bytes = Buffer.concat(chunks, manifest.bytes);
      if (bytes.readUInt32BE(0) !== 0x1a45dfa3) throw new Error("Recording is not WebM");
      const proof = await media.stage(recording.id, bytes);
      signal?.throwIfAborted();
      const cues = parseRecordingCues(manifest.cues);
      await database.client.begin((sql) =>
        media.complete(proof, manifest.durationMs, sql, manifest.note, cues),
      );
    } catch (cause) {
      reportFailure("browser.recording-finish")(cause);
      await interruptRecordings(
        { kind: "recording", id: recording.id },
        "QA recording unavailable. App observations and review results are separate.",
      );
    }
  }

  async function closeSession(id: string, cause?: unknown) {
    const failure = classifyBrowserFailure(cause);
    const summary =
      (failure.message ? `Inspection ended: ${failure.message}` : null) ??
      "Original native Browser Actor and template deletion confirmed";
    const [row] = await database.db
      .update(browserSession)
      .set({
        state: "closed",
        meta: query`${browserSession.meta} || jsonb_build_object('outcomeSummary', COALESCE(${browserSession.meta}->>'outcomeSummary', ${summary}::text))`,
        updatedAt: query`clock_timestamp()`,
      })
      .where(and(eq(browserSession.id, id), NEEDS_CLEANUP))
      .returning(browserSessionColumns);
    if (!row) return;
    await notifyRuntimeAttemptById(database.db, row.runtimeAttemptId);
    await interruptRecordings(
      { kind: "session", sessionID: id },
      "Recording interrupted. App observations and QA results are retained separately.",
    );
    await native.close(toBrowserSession(row)).catch(() => {});
  }

  async function closeSessionsWhere(where: ReturnType<typeof and> | typeof NEEDS_CLEANUP) {
    const sessions = await database.db
      .select({ id: browserSession.id })
      .from(browserSession)
      .where(where);
    await Promise.all(sessions.map(({ id }) => closeSession(id)));
    return sessions.length > 0;
  }

  function claimCallSlot(session: BrowserSession, requestID: string | number) {
    const callKey = `${session.turnID}:${session.ownerID}`;
    const calls = turnCalls.get(callKey) ?? new Set<string>();
    turnCalls.set(callKey, calls);
    const identity = `${typeof requestID}:${requestID}`;
    if (calls.has(identity)) {
      throw new CommandError(
        "conflict",
        "This browser request was already dispatched. Check the App before issuing a new UI mutation.",
      );
    }
    if (calls.size >= 128) {
      throw new CommandError(
        "conflict",
        "This turn reached its 128 browser-call limit. Continue in a new authorized turn.",
      );
    }
    calls.add(identity);
  }

  async function executeCall(
    session: BrowserSession,
    ownerToken: string,
    input: unknown,
    requestID: string | number,
    signal?: AbortSignal,
    authorizedExpiresAt?: string,
  ): Promise<BuildBrowserResult> {
    const call = buildBrowserCallInput.parse(input);
    const [reported] = await database.db
      .select({ id: candidateReview.id })
      .from(candidateReview)
      .where(and(eq(candidateReview.turnId, session.turnID), isNotNull(candidateReview.result)));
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
    claimCallSlot(session, requestID);
    try {
      const output = await dispatch(
        session,
        ownerToken,
        "browser-call",
        call,
        signal,
        authorizedExpiresAt,
      );
      signal?.throwIfAborted();
      if (!output.data) throw new CommandError("conflict", "Browser result unavailable");
      const parsed = buildBrowserResultInput.safeParse(JSON.parse(output.data));
      if (!parsed.success)
        throw new CommandError("conflict", "Browser returned an invalid observation schema");
      const result = parsed.data;
      if (result.isError) {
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
      const context = result.structuredContent;
      if (
        !context ||
        context.sessionId !== session.id ||
        context.turnId !== session.turnID ||
        context.runtimeAttemptId !== session.attemptID ||
        context.generation !== session.generation
      ) {
        throw new CommandError(
          "conflict",
          "Browser observation does not match this execution scope",
        );
      }
      const inspection = { ...context, changeId: session.changeID };
      const [updated] = await database.db
        .update(browserSession)
        .set({
          state: "active",
          meta: query`${browserSession.meta} || jsonb_build_object('inspectionContext', ${JSON.stringify(inspection)}::jsonb)`,
          updatedAt: query`clock_timestamp()`,
        })
        .where(and(eq(browserSession.id, session.id), ne(browserSession.state, "closed")))
        .returning({ id: browserSession.id });
      if (updated) await notifyRuntimeAttemptById(database.db, session.attemptID);
      if (call.name === "browser_open")
        await beginRecording(session, ownerToken, authorizedExpiresAt);
      return { ...result, structuredContent: inspection };
    } catch (cause) {
      await closeSession(session.id, cause);
      const failure = classifyBrowserFailure(cause);
      throw new CommandError(
        "conflict",
        `Browser inspection was not confirmed${failure.message ? `: ${failure.message}` : ""}. Do not replay a UI mutation without checking the App; start a new authorized turn if its browser has ended.`,
      );
    }
  }

  return {
    prepare: (turnID: string, ownerToken: string) =>
      prepareBrowserSession(secret, turns, turnID, ownerToken),
    authorize: (
      id: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) =>
      authorizeBrowserTarget(
        database,
        secret,
        { kind: "session", id },
        authorization,
        purpose === "facade",
      ),
    authorizeRuntime: (
      attemptID: string,
      turnID: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) =>
      authorizeBrowserTarget(
        database,
        secret,
        { kind: "runtime", attemptID, turnID },
        authorization,
        purpose === "facade",
      ),
    call: executeCall,
    async callDesktop(
      session: BrowserSession,
      ownerToken: string,
      input: DesktopCall,
      signal?: AbortSignal,
      authorizedExpiresAt?: string,
    ): Promise<BuildBrowserResult> {
      const output = await dispatch(
        session,
        ownerToken,
        "desktop-call",
        desktopCallInput.parse(input),
        signal,
        authorizedExpiresAt,
      );
      return { content: [{ type: "text", text: (output.data ?? "{}").slice(0, 32_768) }] };
    },
    finishRecording,
    async finishTurnRecording(turnID: string, ownerToken: string, signal?: AbortSignal) {
      try {
        const [latest] = await database.db
          .select(browserSessionColumns)
          .from(browserSession)
          .where(
            and(
              eq(browserSession.turnId, turnID),
              eq(browserSession.ownerId, ownerIdentity(ownerToken)),
              eq(browserSession.state, "active"),
            ),
          )
          .orderBy(desc(browserSession.ordinal))
          .limit(1);
        if (latest) await finishRecording(toBrowserSession(latest), ownerToken, signal);
      } catch {
        // Media failure must not change the QA verdict or block exact cleanup.
      }
    },
    async renewTurn(turnID: string, ownerToken: string) {
      const [row] = await database.db
        .select(browserSessionColumns)
        .from(browserSession)
        .where(
          and(
            eq(browserSession.turnId, turnID),
            eq(browserSession.ownerId, ownerIdentity(ownerToken)),
            eq(browserSession.state, "active"),
          ),
        )
        .limit(1);
      if (!row) return;
      const current = toBrowserSession(row);
      try {
        await dispatch(current, ownerToken, "browser-renew");
      } catch (cause) {
        if (classifyBrowserFailure(cause).category !== "transient")
          await closeSession(current.id, cause);
      }
    },
    async closeTurn(turnID: string) {
      await interruptRecordings(
        { kind: "turn", turnID },
        "Recording interrupted. No App actions were repeated.",
      );
      const sessions = await database.db
        .select({ id: browserSession.id, ownerID: browserSession.ownerId })
        .from(browserSession)
        .where(eq(browserSession.turnId, turnID));
      await Promise.all(sessions.map(({ id }) => closeSession(id)));
      for (const session of sessions) turnCalls.delete(`${turnID}:${session.ownerID}`);
    },
    closeChange: async (changeID: string) => {
      await closeSessionsWhere(and(eq(browserSession.changeId, changeID), NEEDS_CLEANUP));
    },
    reconcileCleanup: () => closeSessionsWhere(CLOSED_NEEDS_NATIVE_CLEANUP),
    recover: async (attemptID?: string) => {
      await closeSessionsWhere(
        attemptID === undefined
          ? NEEDS_CLEANUP
          : and(eq(browserSession.runtimeAttemptId, attemptID), CLOSED_NEEDS_NATIVE_CLEANUP),
      );
    },
  };
}
