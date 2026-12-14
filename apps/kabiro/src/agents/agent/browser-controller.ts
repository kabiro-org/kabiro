import { setTimeout as delay } from "node:timers/promises";
import { and, desc, eq, inArray, isNotNull, ne, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { browserSession, candidateReview, reviewMedia } from "#db/schema";
import {
  type BuildBrowserResult,
  buildBrowserCallInput,
  buildBrowserResultInput,
  type DesktopCall,
  desktopCallInput,
} from "#domain/agent-execution";
import { createReviewMedia, maximumRecordingBytes } from "../../coding/review/api";
import type { BrowserExecutionAuthority } from "../../coding/runtime/api";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import {
  ACTIVE_BROWSER_ROW,
  authorizeBrowserSession,
  authorizeRuntimeBrowser,
  type BrowserAction,
  type BrowserControllerDatabase,
  type BrowserNativeClient,
  type BrowserOperationCall,
  type BrowserSession,
  browserSessionColumns,
  buildBrowserOperationPayload,
  classifyBrowserFailure,
  LIVE_RECORDING_STATES,
  mutateBrowserSessionById,
  ownerIdentity,
  prepareBrowserSession,
  READ_ONLY_OBSERVATION_CALLS,
  readBrowserLeaseExpiry,
  toBrowserSession,
  withBrowserExecution,
} from "./browser-controller-session";
import { createAgentTurnStore } from "./turn-store";

type RecordingInterruptTarget =
  | { kind: "recording"; id: string }
  | { kind: "session"; sessionID: string }
  | { kind: "turn"; turnID: string };

const recordingManifestInput = z.object({
  bytes: z.number().int().positive().max(maximumRecordingBytes),
  durationMs: z.number().int().nonnegative(),
  note: z.literal("Unchanged frames shortened.").optional(),
});
const recordingPendingInput = z.strictObject({ state: z.literal("pending") });
const recordingChunkInput = z.object({ offset: z.number().int(), data: z.string().max(65_536) });

export function createBuildBrowserController(
  database: BrowserControllerDatabase,
  secret: string,
  native: BrowserNativeClient,
  media = createReviewMedia(database),
) {
  const turns = createAgentTurnStore(database);
  const renewing = new Set<string>();
  const closing = new Map<string, Promise<void>>();
  const dispatchedCalls = new Map<string, Set<string>>();
  const needsObservation = new Set<string>();
  const sessionCtx = { database, secret, turns, native };

  async function interruptRecordings(target: RecordingInterruptTarget, reason: string) {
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
    for (const changeId of new Set(interrupted.map((row) => row.changeId))) {
      await notifyChangeById(database.db, changeId).catch(() => {});
    }
  }

  function executionAuthority(
    session: BrowserSession,
    ownerToken: string,
  ): BrowserExecutionAuthority {
    return async (send) => {
      const res = await withBrowserExecution(
        turns,
        session,
        ownerToken,
        async (_sql, expiresAt) => {
          send(expiresAt);
          return true;
        },
      );
      if (!res.allowed) {
        throw new CommandError("conflict", "Browser Build authority changed before dispatch");
      }
    };
  }

  async function dispatch(
    session: BrowserSession,
    ownerToken: string,
    action: BrowserAction,
    call?: BrowserOperationCall,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (action === "browser-call" && call?.name === "browser_open") {
      await native.prepare(session, executionAuthority(session, ownerToken), signal);
    }
    const expiresAt = await readBrowserLeaseExpiry(database, session, ownerToken);
    const payload = buildBrowserOperationPayload(session, action, expiresAt, call);
    return native.operation(session, payload, async (send) => {
      const res = await withBrowserExecution(turns, session, ownerToken, async () => {
        if (Date.parse(expiresAt) - Date.now() < 1_000) {
          throw new CommandError(
            "conflict",
            "Browser dispatch lease expired while awaiting authority",
          );
        }
        signal?.throwIfAborted();
        send();
      });
      if (!res.allowed) {
        throw new CommandError("conflict", "Browser Build authority changed before dispatch");
      }
    });
  }

  async function beginRecording(session: BrowserSession, ownerToken: string) {
    let id: string | undefined;
    try {
      const res = await withBrowserExecution(turns, session, ownerToken, async (sql) => {
        const db = drizzleTransaction(sql);
        const [review] = await db
          .select({
            id: candidateReview.id,
            changeId: candidateReview.changeId,
            commitSha: candidateReview.commitSha,
          })
          .from(candidateReview)
          .where(eq(candidateReview.turnId, session.turnID))
          .limit(1);
        if (!review) return false;
        const [intent] = await db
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
        if (intent?.state === "intended") {
          id = intent.id;
          await notifyChangeById(sql, intent.changeId);
        }
        return Boolean(id);
      });
      if (!res.allowed || !res.value || !id) return;
      const output = await dispatch(session, ownerToken, "browser-recording-start");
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
      for (;;) {
        const output = await dispatch(
          session,
          ownerToken,
          "browser-recording-finish",
          undefined,
          finishSignal,
        );
        const value: unknown = JSON.parse(output.data ?? "");
        if (recordingPendingInput.safeParse(value).success) {
          await delay(500, undefined, { signal: finishSignal });
          continue;
        }
        manifest = recordingManifestInput.parse(value);
        break;
      }
      const refreshLease = async () => {
        const res = await withBrowserExecution(
          turns,
          session,
          ownerToken,
          async (_sql, exp) => exp,
        );
        if (!res.allowed || !res.value) {
          throw new CommandError(
            "conflict",
            "Browser Build authority changed before recording read",
          );
        }
        return res.value;
      };
      let chunkExpiresAt = await refreshLease();
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < manifest.bytes; offset += 49_152) {
        signal?.throwIfAborted();
        if (Date.parse(chunkExpiresAt) - Date.now() < 2_000) chunkExpiresAt = await refreshLease();
        const payload = buildBrowserOperationPayload(
          session,
          "browser-recording-chunk",
          chunkExpiresAt,
          { name: "recording_chunk", arguments: { offset } },
        );
        const output = await native.operation(session, payload, async (send) => {
          signal?.throwIfAborted();
          send();
        });
        const chunk = recordingChunkInput.parse(JSON.parse(output.data ?? ""));
        const bytes = Buffer.from(chunk.data, "base64");
        if (
          chunk.offset !== offset ||
          bytes.byteLength !== Math.min(49_152, manifest.bytes - offset)
        ) {
          throw new Error("Recording chunk did not match its manifest");
        }
        chunks.push(bytes);
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.readUInt32BE(0) !== 0x1a45dfa3) throw new Error("Recording is not WebM");
      const proof = await media.stage(recording.id, bytes);
      signal?.throwIfAborted();
      await withBrowserExecution(turns, session, ownerToken, async (sql) => {
        await media.complete(proof, manifest.durationMs, sql, manifest.note);
      });
    } catch (cause) {
      reportFailure("browser.recording-finish")(cause);
      await interruptRecordings(
        { kind: "recording", id: recording.id },
        "QA recording unavailable. App observations and review results are separate.",
      );
    }
  }

  async function closeSession(id: string, cause?: unknown) {
    const previous = closing.get(id);
    if (previous) return previous;
    const failure = classifyBrowserFailure(cause);
    const summary = failure.message ? `Inspection ended: ${failure.message}` : null;
    const work = (async () => {
      const fenced = await mutateBrowserSessionById(database, id, (current, now) =>
        current.state === "closed" || current.meta.cleanupIntendedAt
          ? undefined
          : {
              state: current.state,
              meta: {
                ...current.meta,
                cleanupIntendedAt: now,
                outcomeSummary: current.meta.outcomeSummary ?? summary ?? null,
              },
            },
      );
      if (!fenced || fenced.state === "closed") return;
      await interruptRecordings(
        { kind: "session", sessionID: id },
        "Recording interrupted. App observations and QA results are retained separately.",
      );
      needsObservation.delete(id);
      try {
        await native.close(toBrowserSession(fenced));
        await mutateBrowserSessionById(database, id, (current, now) =>
          current.state === "closed"
            ? undefined
            : {
                state: "closed",
                meta: {
                  ...current.meta,
                  cleanupIntendedAt: current.meta.cleanupIntendedAt ?? now,
                  outcomeSummary:
                    current.meta.outcomeSummary ??
                    "Original native Browser Actor and template deletion confirmed",
                },
              },
        );
      } catch {
        // Leave state non-closed with cleanupIntendedAt set so reconcileCleanup retries.
      }
    })();
    closing.set(id, work);
    try {
      await work;
    } finally {
      closing.delete(id);
    }
  }

  async function closeSessionsWhere(where: ReturnType<typeof and> | ReturnType<typeof ne>) {
    const sessions = await database.db
      .select({ id: browserSession.id })
      .from(browserSession)
      .where(where);
    await Promise.all(sessions.map(({ id }) => closeSession(id)));
    return sessions.length > 0;
  }

  function claimCallSlot(session: BrowserSession, requestID: string | number, callName: string) {
    const callKey = `${session.turnID}:${session.ownerID}`;
    const calls = dispatchedCalls.get(callKey) ?? new Set<string>();
    dispatchedCalls.set(callKey, calls);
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
    if (needsObservation.has(session.id) && !READ_ONLY_OBSERVATION_CALLS.has(callName as never)) {
      throw new CommandError(
        "conflict",
        "Inspect a fresh browser_snapshot after the failed interaction before issuing another UI action. Do not replay an unconfirmed mutation.",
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
  ): Promise<BuildBrowserResult> {
    const call = buildBrowserCallInput.parse(input);
    const [reported] = await database.db
      .select({ id: candidateReview.id })
      .from(candidateReview)
      .where(and(eq(candidateReview.turnId, session.turnID), isNotNull(candidateReview.result)));
    if (reported) {
      throw new CommandError(
        "conflict",
        "Review report is already recorded. Finish this review without further App actions.",
      );
    }
    if (session.state === "closed") {
      throw new CommandError(
        "conflict",
        "The browser session ended. Start a new authorized turn to continue inspection.",
      );
    }
    claimCallSlot(session, requestID, call.name);
    try {
      const output = await dispatch(session, ownerToken, "browser-call", call, signal);
      signal?.throwIfAborted();
      if (!output.data) throw new CommandError("conflict", "Browser result unavailable");
      const parsed = buildBrowserResultInput.safeParse(JSON.parse(output.data));
      if (!parsed.success) {
        throw new CommandError("conflict", "Browser returned an invalid observation schema");
      }
      const result = parsed.data;
      if (result.isError) {
        needsObservation.add(session.id);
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
      let newlyConfirmed = false;
      await mutateBrowserSessionById(database, session.id, (current, now) => {
        if (current.state === "closed") return undefined;
        newlyConfirmed = !current.meta.createConfirmedAt;
        return {
          state: "active",
          meta: {
            ...current.meta,
            createConfirmedAt: current.meta.createConfirmedAt ?? now,
            inspectionContext: inspection,
          },
        };
      });
      if (call.name === "browser_snapshot") needsObservation.delete(session.id);
      if (call.name === "browser_open" || newlyConfirmed) await beginRecording(session, ownerToken);
      return { ...result, structuredContent: inspection };
    } catch (cause) {
      await closeSession(session.id, cause);
      const failure = classifyBrowserFailure(cause);
      const reason = failure.message ? `: ${failure.message}` : "";
      throw new CommandError(
        "conflict",
        `Browser inspection was not confirmed${reason}. Do not replay a UI mutation without checking the App; start a new authorized turn if its browser has ended.`,
      );
    }
  }

  return {
    prepare: (turnID: string, ownerToken: string) =>
      prepareBrowserSession(sessionCtx, turnID, ownerToken),
    authorize: (
      id: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) => authorizeBrowserSession(sessionCtx, id, authorization, purpose === "facade"),
    authorizeRuntime: (
      attemptID: string,
      turnID: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) =>
      authorizeRuntimeBrowser(sessionCtx, attemptID, turnID, authorization, purpose === "facade"),
    call: executeCall,

    async callDesktop(
      session: BrowserSession,
      ownerToken: string,
      input: DesktopCall,
      signal?: AbortSignal,
    ): Promise<BuildBrowserResult> {
      const output = await dispatch(
        session,
        ownerToken,
        "desktop-call",
        desktopCallInput.parse(input),
        signal,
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
      if (renewing.has(turnID)) return;
      renewing.add(turnID);
      try {
        const [row] = await database.db
          .select(browserSessionColumns)
          .from(browserSession)
          .where(
            and(
              eq(browserSession.turnId, turnID),
              eq(browserSession.ownerId, ownerIdentity(ownerToken)),
              ACTIVE_BROWSER_ROW,
            ),
          )
          .limit(1);
        if (!row) return;
        const current = toBrowserSession(row);
        try {
          await dispatch(current, ownerToken, "browser-renew");
        } catch (cause) {
          if (classifyBrowserFailure(cause).category !== "transient") {
            await closeSession(current.id, cause);
          }
        }
      } finally {
        renewing.delete(turnID);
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
      for (const session of sessions) dispatchedCalls.delete(`${turnID}:${session.ownerID}`);
    },

    closeChange: async (changeID: string) => {
      await closeSessionsWhere(
        and(eq(browserSession.changeId, changeID), ne(browserSession.state, "closed")),
      );
    },
    reconcileCleanup: () =>
      closeSessionsWhere(
        and(
          ne(browserSession.state, "closed"),
          query`(${browserSession.meta}->>'cleanupIntendedAt') IS NOT NULL`,
        ),
      ),
    recover: async (attemptID?: string) => {
      await closeSessionsWhere(
        attemptID === undefined
          ? ne(browserSession.state, "closed")
          : and(
              eq(browserSession.runtimeAttemptId, attemptID),
              ne(browserSession.state, "closed"),
              query`(${browserSession.meta}->>'cleanupIntendedAt') IS NOT NULL`,
            ),
      );
    },
  };
}
