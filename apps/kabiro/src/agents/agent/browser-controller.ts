import { setTimeout as delay } from "node:timers/promises";
import { and, desc, eq, inArray, isNotNull, ne, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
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
import { CommandError } from "../../shared/command-error";
import {
  authorizeBrowserSession,
  authorizeRuntimeBrowser,
  type BrowserAction,
  type BrowserControllerDatabase,
  type BrowserMediaStore,
  type BrowserNativeClient,
  type BrowserOperationCall,
  type BrowserSession,
  type BrowserSessionContext,
  type BrowserTurnStore,
  buildBrowserOperationPayload,
  classifyBrowserFailure,
  confirmBrowserSessionActive,
  LIVE_RECORDING_STATES,
  mutateBrowserSessionById,
  ownerIdentity,
  prepareBrowserSession,
  READ_ONLY_OBSERVATION_CALLS,
  reopenBrowserSession,
  toBrowserSession,
  validateBrowserAuthorityIn,
} from "./browser-controller-session";
import { createAgentTurnStore } from "./turn-store";

type RecordingInterruptTarget =
  | { kind: "recording"; id: string }
  | { kind: "session"; sessionID: string }
  | { kind: "turn"; turnID: string };

type BrowserDispatchFn = (
  session: BrowserSession,
  ownerToken: string,
  action: BrowserAction,
  call?: BrowserOperationCall,
  signal?: AbortSignal,
) => ReturnType<BrowserNativeClient["operation"]>;

type BrowserMediaContext = {
  database: BrowserControllerDatabase;
  turns: BrowserTurnStore;
  media: BrowserMediaStore;
  validateCurrentIn: (
    sql: DatabaseTransaction,
    session: BrowserSession,
    ownerToken: string,
  ) => Promise<string>;
  dispatch: BrowserDispatchFn;
};

const recordingManifestInput = z.object({
  bytes: z.number().int().positive().max(maximumRecordingBytes),
  durationMs: z.number().int().nonnegative(),
  note: z.literal("Unchanged frames shortened.").optional(),
});

const recordingPendingInput = z.strictObject({ state: z.literal("pending") });
const recordingChunkInput = z.object({
  offset: z.number().int(),
  data: z.string().max(65_536),
});

async function interruptRecordings(
  database: BrowserControllerDatabase,
  target: RecordingInterruptTarget,
  reason: string,
) {
  const scopeFilter =
    target.kind === "recording"
      ? eq(reviewMedia.id, target.id)
      : target.kind === "session"
        ? eq(reviewMedia.browserSessionId, target.sessionID)
        : query`${reviewMedia.browserSessionId} IN (
            SELECT id
            FROM kabiro.browser_session
            WHERE turn_id = ${target.turnID}
          )`;
  const interrupted = await database.db
    .update(reviewMedia)
    .set({ state: "unavailable", reason })
    .where(and(scopeFilter, inArray(reviewMedia.state, LIVE_RECORDING_STATES)))
    .returning({ changeId: reviewMedia.changeId })
    .catch(() => []);
  for (const changeId of new Set(interrupted.map((row) => row.changeId))) {
    await notifyChangeById(database.db, changeId).catch(() => {
      // Best-effort invalidation after recording interruption.
    });
  }
}

async function insertRecordingIntent(
  ctx: BrowserMediaContext,
  session: BrowserSession,
  ownerToken: string,
): Promise<string | undefined> {
  let id: string | undefined;
  const allowed = await ctx.turns.validateExecution(session.turnID, ownerToken, async (sql) => {
    await ctx.validateCurrentIn(sql, session, ownerToken);
    const db = drizzleTransaction(sql);
    const [intent] = await db
      .insert(reviewMedia)
      .select(
        db
          .select({
            id: query<string>`${session.id}::uuid`.as("id"),
            changeId: candidateReview.changeId,
            reviewId: candidateReview.id,
            browserSessionId: query<string>`${session.id}::uuid`.as("browser_session_id"),
            createdBy: query<null>`NULL::uuid`.as("created_by"),
            kind: query<string>`'recording'::text`.as("kind"),
            commitSha: candidateReview.commitSha,
            runtimeAttemptId: query<string>`${session.attemptID}::uuid`.as("runtime_attempt_id"),
            sourceContext: query<null>`NULL::jsonb`.as("source_context"),
            state: query<string>`'intended'::text`.as("state"),
            byteLength: query<null>`NULL::integer`.as("byte_length"),
            sha256: query<null>`NULL::text`.as("sha256"),
            durationMs: query<null>`NULL::integer`.as("duration_ms"),
            reason: query<null>`NULL::text`.as("reason"),
            createdAt: query<Date>`clock_timestamp()`.as("created_at"),
            completedAt: query<null>`NULL::timestamptz`.as("completed_at"),
            deletedAt: query<null>`NULL::timestamptz`.as("deleted_at"),
          })
          .from(candidateReview)
          .where(eq(candidateReview.turnId, session.turnID)),
      )
      .onConflictDoNothing()
      .returning({
        id: reviewMedia.id,
        state: reviewMedia.state,
        changeId: reviewMedia.changeId,
      });
    if (intent && intent.state === "intended") {
      id = intent.id;
      await notifyChangeById(sql, intent.changeId);
    }
  });
  return allowed ? id : undefined;
}

async function publishRecordingMedia(
  ctx: BrowserMediaContext,
  session: BrowserSession,
  ownerToken: string,
  id: string,
  bytes: Uint8Array,
  durationMs: number,
  signal?: AbortSignal,
  note?: "Unchanged frames shortened.",
) {
  // Slow state-volume I/O must not hold the turn lock and starve its
  // ownership heartbeat. Publication is a separate, short fenced commit.
  const proof = await ctx.media.stage(id, bytes);
  signal?.throwIfAborted();
  await ctx.turns.validateExecution(session.turnID, ownerToken, async (sql) => {
    await ctx.validateCurrentIn(sql, session, ownerToken);
    await ctx.media.complete(proof, durationMs, sql, note);
  });
}

async function beginBrowserRecording(
  ctx: BrowserMediaContext,
  session: BrowserSession,
  ownerToken: string,
) {
  // Persist the fixed recording identity before asking upstream to create it.
  // Only independent review sessions record; implementation never does.
  let id: string | undefined;
  try {
    id = await insertRecordingIntent(ctx, session, ownerToken);
    if (!id) return;
    const output = await ctx.dispatch(session, ownerToken, "browser-recording-start");
    const started = z.object({ startedAt: z.iso.datetime() }).parse(JSON.parse(output.data ?? ""));
    const [recording] = await ctx.database.db
      .update(reviewMedia)
      .set({ state: "recording", createdAt: query`${started.startedAt}::timestamptz` })
      .where(and(eq(reviewMedia.id, id), eq(reviewMedia.state, "intended")))
      .returning({ changeId: reviewMedia.changeId });
    if (recording) await notifyChangeById(ctx.database.db, recording.changeId);
  } catch {
    if (id) {
      await interruptRecordings(
        ctx.database,
        { kind: "recording", id },
        "QA recording unavailable. App observations and review results are separate.",
      );
    }
    // Never turn a successful browser action into a retriable failure just
    // because recording was unavailable.
  }
}

async function finishBrowserRecording(
  ctx: BrowserMediaContext,
  session: BrowserSession,
  ownerToken: string,
  signal?: AbortSignal,
) {
  const [recording] = await ctx.database.db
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
    let manifest: z.infer<typeof recordingManifestInput>;
    for (;;) {
      const output = await ctx.dispatch(
        session,
        ownerToken,
        "browser-recording-finish",
        undefined,
        signal,
      );
      const value: unknown = JSON.parse(output.data ?? "");
      if (recordingPendingInput.safeParse(value).success) {
        await delay(500, undefined, { signal });
        continue;
      }
      manifest = recordingManifestInput.parse(value);
      break;
    }
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < manifest.bytes; offset += 49_152) {
      const output = await ctx.dispatch(
        session,
        ownerToken,
        "browser-recording-chunk",
        { name: "recording_chunk", arguments: { offset } },
        signal,
      );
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
    await publishRecordingMedia(
      ctx,
      session,
      ownerToken,
      recording.id,
      bytes,
      manifest.durationMs,
      signal,
      manifest.note,
    );
  } catch {
    await interruptRecordings(
      ctx.database,
      { kind: "recording", id: recording.id },
      "QA recording unavailable. App observations and review results are separate.",
    );
  }
}

function createBrowserCallGuard() {
  const dispatchedCalls = new Map<string, Set<string>>();
  // Browser recovery closes old sessions on process restart. Losing this
  // ephemeral observation barrier never permits reusing an old browser.
  const needsObservation = new Set<string>();

  return {
    claimCallSlot(session: BrowserSession, requestID: string | number) {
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
      return { record: () => calls.add(identity) };
    },
    requiresObservation: (sessionID: string) => needsObservation.has(sessionID),
    markNeedsObservation: (sessionID: string) => needsObservation.add(sessionID),
    clearObservation: (sessionID: string) => needsObservation.delete(sessionID),
    clearTurnOwner: (turnID: string, ownerID: string) =>
      dispatchedCalls.delete(`${turnID}:${ownerID}`),
  };
}

type BrowserCallGuard = ReturnType<typeof createBrowserCallGuard>;

function executionAuthority(
  ctx: BrowserSessionContext,
  session: BrowserSession,
  ownerToken: string,
): BrowserExecutionAuthority {
  return async (send) => {
    let dispatched = false;
    const allowed = await ctx.turns.validateExecution(session.turnID, ownerToken, async (sql) => {
      const expiresAt = await validateBrowserAuthorityIn(sql, session, ownerToken);
      send(expiresAt);
      dispatched = true;
    });
    if (!allowed || !dispatched) {
      throw new CommandError("conflict", "Browser Build authority changed before dispatch");
    }
  };
}

async function resolveLiveBrowserLease(
  ctx: BrowserSessionContext,
  session: BrowserSession,
  ownerToken: string,
): Promise<string> {
  let expiresAt: string | undefined;
  const admitted = await ctx.turns.validateExecution(session.turnID, ownerToken, async (sql) => {
    expiresAt = await validateBrowserAuthorityIn(sql, session, ownerToken);
  });
  if (!admitted || !expiresAt) {
    throw new CommandError("conflict", "Browser requires live Build authority");
  }
  return expiresAt;
}

async function dispatchBrowserOperation(
  ctx: BrowserSessionContext,
  session: BrowserSession,
  ownerToken: string,
  action: BrowserAction,
  call?: BrowserOperationCall,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  let expiresAt = await resolveLiveBrowserLease(ctx, session, ownerToken);
  if (action === "browser-call" && call?.name === "browser_open") {
    await ctx.native.prepare(session, executionAuthority(ctx, session, ownerToken), signal);
    // Cold native allocation/image pulls are not part of a tool's short lease.
    // Obtain that lease only after the original Actor/control connection is ready.
    expiresAt = await resolveLiveBrowserLease(ctx, session, ownerToken);
  }
  const payload = buildBrowserOperationPayload(session, action, expiresAt, call);
  return ctx.native.operation(session, payload, async (send) => {
    const allowed = await ctx.turns.validateExecution(session.turnID, ownerToken, async (sql) => {
      await validateBrowserAuthorityIn(sql, session, ownerToken);
      if (Date.parse(expiresAt) - Date.now() < 1_000) {
        throw new CommandError(
          "conflict",
          "Browser dispatch lease expired while awaiting authority",
        );
      }
      signal?.throwIfAborted();
      // Recheck Stop/current scope at the actual frame send, then release the
      // transaction before awaiting the browser. The lease cannot be extended
      // by a delayed frame or an unconfirmed outcome.
      send();
    });
    if (!allowed) {
      throw new CommandError("conflict", "Browser Build authority changed before dispatch");
    }
  });
}

type BrowserActionContext = BrowserSessionContext & {
  media: BrowserMediaStore;
  guard: BrowserCallGuard;
  closeSession: (id: string, cause?: unknown) => Promise<void>;
};

async function executeBrowserCall(
  ctx: BrowserActionContext,
  initialSession: BrowserSession,
  ownerToken: string,
  input: unknown,
  requestID: string | number,
  signal?: AbortSignal,
): Promise<BuildBrowserResult> {
  const call = buildBrowserCallInput.parse(input);
  const [reported] = await ctx.database.db
    .select({ id: candidateReview.id })
    .from(candidateReview)
    .where(
      and(eq(candidateReview.turnId, initialSession.turnID), isNotNull(candidateReview.result)),
    );
  if (reported) {
    throw new CommandError(
      "conflict",
      "Review report is already recorded. Finish this review without further App actions.",
    );
  }
  const slot = ctx.guard.claimCallSlot(initialSession, requestID);
  let session = initialSession;
  let reopened = false;
  if (session.state === "closed") {
    if (call.name !== "browser_open") {
      throw new CommandError(
        "conflict",
        "The previous browser ended. Use browser_open to start a fresh inspection, then inspect browser_snapshot. Never replay an unconfirmed App action.",
      );
    }
    slot.record();
    session = await reopenBrowserSession(ctx, session, ownerToken);
    reopened = true;
  }
  if (ctx.guard.requiresObservation(session.id) && !READ_ONLY_OBSERVATION_CALLS.has(call.name)) {
    throw new CommandError(
      "conflict",
      "Inspect a fresh browser_snapshot after the failed interaction before issuing another UI action. Do not replay an unconfirmed mutation.",
    );
  }
  slot.record();
  try {
    const output = await dispatchBrowserOperation(
      ctx,
      session,
      ownerToken,
      "browser-call",
      call,
      signal,
    );
    signal?.throwIfAborted();
    if (!output.data) throw new CommandError("conflict", "Browser result unavailable");
    const parsed = buildBrowserResultInput.safeParse(JSON.parse(output.data));
    if (!parsed.success) {
      throw new CommandError("conflict", "Browser returned an invalid observation schema");
    }
    const result = parsed.data;
    if (result.isError) {
      ctx.guard.markNeedsObservation(session.id);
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
      throw new CommandError("conflict", "Browser observation does not match this execution scope");
    }
    const inspection = { ...context, changeId: session.changeID };
    const newlyConfirmed = await confirmBrowserSessionActive(ctx.database, session.id, inspection);
    const freshInspection =
      (reopened || (session.ordinal > 1 && newlyConfirmed)) && call.name === "browser_open";
    if (call.name === "browser_snapshot") ctx.guard.clearObservation(session.id);
    if (freshInspection) ctx.guard.markNeedsObservation(session.id);
    if (call.name === "browser_open" || newlyConfirmed) {
      await beginBrowserRecording(
        {
          database: ctx.database,
          turns: ctx.turns,
          media: ctx.media,
          validateCurrentIn: validateBrowserAuthorityIn,
          dispatch: (target, token, action, opCall, opSignal) =>
            dispatchBrowserOperation(ctx, target, token, action, opCall, opSignal),
        },
        session,
        ownerToken,
      );
    }
    return {
      ...result,
      structuredContent: inspection,
      ...(freshInspection
        ? {
            content: [
              ...result.content,
              {
                type: "text" as const,
                text: "Kabiro opened a fresh browser after confirmed cleanup. Previous cookies and UI state were not restored. Inspect browser_snapshot before another action; do not replay any unconfirmed mutation.",
              },
            ],
          }
        : {}),
    };
  } catch (cause) {
    await ctx.closeSession(session.id, cause);
    const failure = classifyBrowserFailure(cause);
    const reason = failure.message ? `: ${failure.message}` : "";
    throw new CommandError(
      "conflict",
      `Browser inspection was not confirmed${reason}. Do not replay a UI mutation without checking the App; ${
        failure.category !== "terminal"
          ? "after exact cleanup is confirmed, use browser_open for a fresh browser and inspect browser_snapshot before another action."
          : "start a new authorized turn if its browser has ended."
      }`,
    );
  }
}

async function renewTurnBrowser(
  ctx: BrowserActionContext,
  renewing: Set<string>,
  turnID: string,
  ownerToken: string,
) {
  if (renewing.has(turnID)) return;
  renewing.add(turnID);
  try {
    const ownerID = ownerIdentity(ownerToken);
    const [row] = await ctx.database.db
      .select({
        id: browserSession.id,
        ordinal: browserSession.ordinal,
        turnId: browserSession.turnId,
        changeId: browserSession.changeId,
        runtimeAttemptId: browserSession.runtimeAttemptId,
        generation: browserSession.generation,
        agentSessionId: browserSession.agentSessionId,
        ownerId: browserSession.ownerId,
        state: browserSession.state,
      })
      .from(browserSession)
      .where(
        and(
          eq(browserSession.turnId, turnID),
          eq(browserSession.ownerId, ownerID),
          eq(browserSession.state, "active"),
          query`(${browserSession.meta}->>'cleanupIntendedAt') IS NULL`,
        ),
      )
      .limit(1);
    if (!row) return;
    const current = toBrowserSession(row);
    try {
      await dispatchBrowserOperation(ctx, current, ownerToken, "browser-renew");
    } catch (cause) {
      if (classifyBrowserFailure(cause).category === "transient") return;
      await ctx.closeSession(current.id, cause);
    }
  } finally {
    renewing.delete(turnID);
  }
}

export function createBuildBrowserController(
  database: BrowserControllerDatabase,
  secret: string,
  native: BrowserNativeClient,
  media = createReviewMedia(database),
) {
  const turns = createAgentTurnStore(database);
  const renewing = new Set<string>();
  const closing = new Map<string, Promise<void>>();
  const guard = createBrowserCallGuard();
  const sessionCtx = { database, secret, turns, native };

  async function closeSession(id: string, cause?: unknown) {
    const previous = closing.get(id);
    if (previous) return previous;
    const failure = classifyBrowserFailure(cause);
    const summary = failure.message ? `Inspection ended: ${failure.message}` : null;
    const reopenAllowed = failure.category !== "terminal";
    const resolveOutcomeSummary = (
      current: { meta: { outcomeSummary?: string | null } },
      fallback: string,
    ) =>
      typeof current.meta.outcomeSummary === "string" &&
      current.meta.outcomeSummary.startsWith("Inspection ended: ")
        ? current.meta.outcomeSummary
        : fallback;
    const work = (async () => {
      const fenced = await mutateBrowserSessionById(database, id, (current, now) => {
        if (current.state === "closed" || current.meta.cleanupIntendedAt) return undefined;
        return {
          state: current.state,
          meta: {
            ...current.meta,
            reopenAllowed: current.meta.reopenAllowed ?? reopenAllowed,
            cleanupIntendedAt: now,
            outcomeSummary: current.meta.outcomeSummary ?? summary ?? null,
          },
        };
      });
      if (!fenced || fenced.state === "closed") return;
      const session = toBrowserSession(fenced);
      await interruptRecordings(
        database,
        { kind: "session", sessionID: id },
        "Recording interrupted. App observations and QA results are retained separately.",
      );
      guard.clearObservation(id);
      try {
        await native.close(session);
        await mutateBrowserSessionById(database, id, (current, now) => {
          if (current.state === "closed") return undefined;
          return {
            state: "closed",
            meta: {
              ...current.meta,
              reopenAllowed: current.meta.reopenAllowed ?? reopenAllowed,
              cleanupIntendedAt: current.meta.cleanupIntendedAt ?? now,
              cleanupConfirmedAt: now,
              outcomeSummary: resolveOutcomeSummary(
                current,
                "Original native Browser Actor and template deletion confirmed",
              ),
            },
          };
        });
      } catch {
        // Parent teardown or a disconnected control socket is not native absence;
        // retain the row as non-closed with cleanupIntendedAt for reconciliation.
        await mutateBrowserSessionById(database, id, (current, now) => {
          if (current.state === "closed") return undefined;
          return {
            state: "active",
            meta: {
              ...current.meta,
              reopenAllowed: current.meta.reopenAllowed ?? reopenAllowed,
              cleanupIntendedAt: current.meta.cleanupIntendedAt ?? now,
              outcomeSummary: resolveOutcomeSummary(
                current,
                "Native Browser cleanup is unconfirmed; retain its original identity for cleanup",
              ),
            },
          };
        });
      }
    })();
    closing.set(id, work);
    try {
      await work;
    } finally {
      closing.delete(id);
    }
  }

  async function closeMatchingSessions(ids: Promise<Array<{ id: string }>>) {
    const sessions = await ids;
    await Promise.all(sessions.map(({ id }) => closeSession(id)));
  }

  const actionCtx = { ...sessionCtx, media, guard, closeSession };
  const mediaCtx: BrowserMediaContext = {
    database,
    turns,
    media,
    validateCurrentIn: validateBrowserAuthorityIn,
    dispatch: (session, ownerToken, action, call, signal) =>
      dispatchBrowserOperation(sessionCtx, session, ownerToken, action, call, signal),
  };

  return {
    prepare: (turnID: string, ownerToken: string) =>
      prepareBrowserSession(sessionCtx, turnID, ownerToken),
    authorize: (
      id: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) =>
      authorizeBrowserSession(
        sessionCtx,
        id,
        authorization,
        purpose === "facade" ? "facade" : "active",
      ),
    authorizeRuntime: (
      attemptID: string,
      turnID: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ) => authorizeRuntimeBrowser(sessionCtx, attemptID, turnID, authorization, purpose),
    call: (
      session: BrowserSession,
      ownerToken: string,
      input: unknown,
      requestID: string | number,
      signal?: AbortSignal,
    ): Promise<BuildBrowserResult> =>
      executeBrowserCall(actionCtx, session, ownerToken, input, requestID, signal),

    async callDesktop(
      session: BrowserSession,
      ownerToken: string,
      input: DesktopCall,
      signal?: AbortSignal,
    ): Promise<BuildBrowserResult> {
      const parsed = desktopCallInput.parse(input);
      const output = await dispatchBrowserOperation(
        sessionCtx,
        session,
        ownerToken,
        "desktop-call",
        parsed,
        signal,
      );
      return { content: [{ type: "text", text: (output.data ?? "{}").slice(0, 32_768) }] };
    },

    async finishRecording(session: BrowserSession, ownerToken: string, signal?: AbortSignal) {
      await finishBrowserRecording(mediaCtx, session, ownerToken, signal);
    },

    async finishTurnRecording(turnID: string, ownerToken: string, signal?: AbortSignal) {
      try {
        const ownerID = ownerIdentity(ownerToken);
        const [latest] = await database.db
          .select({
            id: browserSession.id,
            ordinal: browserSession.ordinal,
            turnId: browserSession.turnId,
            changeId: browserSession.changeId,
            runtimeAttemptId: browserSession.runtimeAttemptId,
            generation: browserSession.generation,
            agentSessionId: browserSession.agentSessionId,
            ownerId: browserSession.ownerId,
            state: browserSession.state,
          })
          .from(browserSession)
          .where(
            and(
              eq(browserSession.turnId, turnID),
              eq(browserSession.ownerId, ownerID),
              eq(browserSession.state, "active"),
            ),
          )
          .orderBy(desc(browserSession.ordinal))
          .limit(1);
        if (latest) {
          await this.finishRecording(toBrowserSession(latest), ownerToken, signal);
        }
      } catch {
        // Media failure must not change the QA verdict or block exact cleanup.
      }
    },

    renewTurn: (turnID: string, ownerToken: string) =>
      renewTurnBrowser(actionCtx, renewing, turnID, ownerToken),

    async closeTurn(turnID: string) {
      await interruptRecordings(
        database,
        { kind: "turn", turnID },
        "Recording interrupted. No App actions were repeated.",
      );
      const sessions = await database.db
        .select({ id: browserSession.id, ownerID: browserSession.ownerId })
        .from(browserSession)
        .where(eq(browserSession.turnId, turnID));
      await Promise.all(sessions.map(({ id }) => closeSession(id)));
      for (const session of sessions) guard.clearTurnOwner(turnID, session.ownerID);
    },

    closeChange: (changeID: string) =>
      closeMatchingSessions(
        database.db
          .select({ id: browserSession.id })
          .from(browserSession)
          .where(and(eq(browserSession.changeId, changeID), ne(browserSession.state, "closed"))),
      ),
    reconcileCleanup: () =>
      closeMatchingSessions(
        database.db
          .select({ id: browserSession.id })
          .from(browserSession)
          .where(
            and(
              ne(browserSession.state, "closed"),
              query`(${browserSession.meta}->>'cleanupIntendedAt') IS NOT NULL`,
            ),
          ),
      ),
    recover: (attemptID?: string) =>
      closeMatchingSessions(
        attemptID === undefined
          ? database.db
              .select({ id: browserSession.id })
              .from(browserSession)
              .where(ne(browserSession.state, "closed"))
          : database.db
              .select({ id: browserSession.id })
              .from(browserSession)
              .where(
                and(
                  eq(browserSession.runtimeAttemptId, attemptID),
                  ne(browserSession.state, "closed"),
                  query`(${browserSession.meta}->>'cleanupIntendedAt') IS NOT NULL`,
                ),
              ),
      ),
  };
}
