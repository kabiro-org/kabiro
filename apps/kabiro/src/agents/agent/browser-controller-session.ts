import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, or, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { agentTurn, browserSession, change, runtimeAttempt } from "#db/schema";
import type { BuildBrowserCall, DesktopCall } from "#domain/agent-execution";
import {
  RuntimeParentOperationError,
  runtimeBuildBrowserToken,
  substrateKabiroURL,
} from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import type { createReviewMedia } from "../../coding/review/api";
import type { createSubstrateBrowsers } from "../../coding/runtime/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import {
  activeBuildTurnPredicate,
  assertActiveBuildTurnIn,
  DISPATCHED_TURN_STATES,
} from "../turn-authority/api";
import type { createAgentTurnStore } from "./turn-store";

export type BrowserControllerDatabase = ReturnType<typeof createDatabase>;
export type BrowserNativeClient = Pick<
  ReturnType<typeof createSubstrateBrowsers>,
  "prepare" | "operation" | "close"
>;
export type BrowserTurnStore = ReturnType<typeof createAgentTurnStore>;
export type BrowserMediaStore = ReturnType<typeof createReviewMedia>;

type BrowserSessionState = (typeof browserSession.$inferSelect)["state"];

export type BrowserSession = {
  id: string;
  ordinal: number;
  turnID: string;
  changeID: string;
  attemptID: string;
  generation: number;
  agentSessionID: string;
  ownerID: string;
  state: BrowserSessionState;
};

type BrowserAuthorizationPurpose = "active" | "reopen" | "facade";

export type BrowserAction =
  | "browser-call"
  | "desktop-call"
  | "browser-renew"
  | "browser-recording-start"
  | "browser-recording-finish"
  | "browser-recording-chunk";

export type BrowserOperationCall =
  | BuildBrowserCall
  | DesktopCall
  | { name: "recording_chunk"; arguments: { offset: number } };

export type BrowserSessionContext = {
  database: BrowserControllerDatabase;
  secret: string;
  turns: BrowserTurnStore;
  native: BrowserNativeClient;
};

export const LIVE_RECORDING_STATES: Array<"intended" | "recording"> = ["intended", "recording"];

export const READ_ONLY_OBSERVATION_CALLS = new Set<BuildBrowserCall["name"]>([
  "browser_snapshot",
  "browser_console",
  "browser_screenshot",
  "browser_wait",
  "browser_http_observations",
]);

const isSessionUsableForPurpose = (
  state: BrowserSessionState,
  purpose: BrowserAuthorizationPurpose,
): boolean =>
  purpose === "facade" || state !== "closed" || (purpose === "reopen" && state === "closed");

export const ownerIdentity = (token: string) => createHash("sha256").update(token).digest("hex");

function browserIdentity(turnID: string, ownerID: string, ordinal = 1) {
  const key = `kabiro-browser-v1:${turnID}:${ownerID}${ordinal > 1 ? `:${ordinal}` : ""}`;
  const hex = createHash("sha256").update(key).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const sessionCapability = (secret: string, id: string) =>
  createHmac("sha256", secret).update(`kabiro-build-browser-v1:${id}`).digest("hex");

function matchesBearer(authorization: string | null, token: string): boolean {
  if (!authorization) return false;
  const expected = `Bearer ${token}`;
  return (
    Buffer.byteLength(authorization) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(authorization), Buffer.from(expected))
  );
}

export function buildBrowserOperationPayload(
  session: BrowserSession,
  action: string,
  expiresAt: string,
  call?: BrowserOperationCall,
) {
  return {
    operationId: crypto.randomUUID(),
    action,
    runtimeAttemptId: session.attemptID,
    generation: session.generation,
    data: JSON.stringify({
      sessionId: session.id,
      turnId: session.turnID,
      agentSessionId: session.agentSessionID,
      ownerId: session.ownerID,
      expiresAt,
      call: call ?? { name: "", arguments: {} },
    }),
  };
}

type BrowserFailureCategory = "transient" | "reopenable" | "terminal";

type ClassifiedBrowserFailure = {
  category: BrowserFailureCategory;
  message: string | null;
};

const NATIVE_BROWSER_TRANSIENT_PATTERN =
  /^Native Browser (?:Resume is unconfirmed|identity was not confirmed|TLS connection was not confirmed|operation timed out|connection ended|frame could not be sent)\b/;

const RUNTIME_PARENT_REOPENABLE_PATTERN =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;

// Classify browser failures by error type into transient / reopenable / terminal.
// Never forward arbitrary untrusted runtime, registry, parser, or tool output.
export function classifyBrowserFailure(cause: unknown): ClassifiedBrowserFailure {
  if (cause instanceof ComputeCapacityError) {
    return { category: "transient", message: cause.message };
  }
  if (cause instanceof SubstrateRPCError) {
    return {
      category:
        cause.code === "Unavailable" || cause.code === "DeadlineExceeded"
          ? "transient"
          : "reopenable",
      message: "Native Browser compute operation was not confirmed",
    };
  }
  if (cause instanceof RuntimeParentOperationError) {
    return RUNTIME_PARENT_REOPENABLE_PATTERN.test(cause.message)
      ? { category: "reopenable", message: "Browser session ended; open a fresh browser session." }
      : { category: "terminal", message: null };
  }
  if (cause instanceof CommandError) {
    return { category: "terminal", message: cause.message };
  }
  if (cause instanceof Error) {
    if (cause.message.startsWith("Native Browser")) {
      return {
        category: NATIVE_BROWSER_TRANSIENT_PATTERN.test(cause.message) ? "transient" : "reopenable",
        message: cause.message,
      };
    }
    if (
      cause.message === "Runtime channel disconnected" ||
      cause.message.startsWith("Runtime parent ")
    ) {
      return { category: "transient", message: null };
    }
  }
  return { category: "terminal", message: null };
}

export const reopenableBrowserFailure = (cause: unknown): boolean =>
  classifyBrowserFailure(cause).category !== "terminal";

export const isTransientRenewalFailure = (cause: unknown): boolean =>
  classifyBrowserFailure(cause).category === "transient";

export const safeBrowserFailureMessage = (cause: unknown): string | null =>
  classifyBrowserFailure(cause).message;

type BrowserSessionRow = typeof browserSession.$inferSelect;

export const browserSessionColumns = {
  id: browserSession.id,
  ordinal: browserSession.ordinal,
  turnId: browserSession.turnId,
  changeId: browserSession.changeId,
  runtimeAttemptId: browserSession.runtimeAttemptId,
  generation: browserSession.generation,
  agentSessionId: browserSession.agentSessionId,
  ownerId: browserSession.ownerId,
  state: browserSession.state,
} as const;

export function toBrowserSession(
  record: Pick<
    BrowserSessionRow,
    | "id"
    | "ordinal"
    | "turnId"
    | "changeId"
    | "runtimeAttemptId"
    | "generation"
    | "agentSessionId"
    | "ownerId"
    | "state"
  >,
): BrowserSession {
  return {
    id: record.id,
    ordinal: record.ordinal,
    turnID: record.turnId,
    changeID: record.changeId,
    attemptID: record.runtimeAttemptId,
    generation: Number(record.generation),
    agentSessionID: record.agentSessionId,
    ownerID: record.ownerId,
    state: record.state === "closed" ? "closed" : "active",
  };
}

export async function mutateBrowserSessionById(
  database: BrowserControllerDatabase,
  sessionID: string,
  mutate: (
    session: BrowserSessionRow,
    now: string,
  ) => Pick<BrowserSessionRow, "state" | "meta"> | undefined,
): Promise<BrowserSessionRow | undefined> {
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [row] = await db
      .select({
        session: browserSession,
        now: query<Date>`clock_timestamp()`,
      })
      .from(browserSession)
      .where(eq(browserSession.id, sessionID))
      .for("no key update");
    if (!row) return undefined;
    const current = row.session;
    const updated = mutate(current, new Date(row.now).toISOString());
    if (!updated) return current;
    const [saved] = await db
      .update(browserSession)
      .set({
        state: updated.state,
        meta: updated.meta,
        updatedAt: query`clock_timestamp()`,
      })
      .where(eq(browserSession.id, current.id))
      .returning();
    await notifyRuntimeAttemptById(db, current.runtimeAttemptId);
    return saved ?? { ...current, state: updated.state, meta: updated.meta };
  });
}

export async function confirmBrowserSessionActive(
  database: BrowserControllerDatabase,
  sessionID: string,
  inspection: Record<string, unknown>,
): Promise<boolean> {
  let newlyConfirmed = false;
  await mutateBrowserSessionById(database, sessionID, (session, now) => {
    if (session.state === "closed") return undefined;
    newlyConfirmed = !session.meta.createConfirmedAt;
    return {
      state: "active",
      meta: {
        ...session.meta,
        createConfirmedAt: session.meta.createConfirmedAt ?? now,
        inspectionContext: inspection,
      },
    };
  });
  return newlyConfirmed;
}

const ACTIVE_BROWSER_ROW = and(
  eq(browserSession.state, "active"),
  query`(${browserSession.meta}->>'cleanupIntendedAt') IS NULL`,
);

function browserLeaseExpiryFromRemaining(remainingMS: number, elapsedMS: number): string {
  const remaining = Math.min(25_000, remainingMS - elapsedMS - 250);
  if (remaining < 1_000) {
    throw new CommandError("conflict", "Browser execution authority is expiring");
  }
  return new Date(Date.now() + remaining).toISOString();
}

export async function readBrowserLeaseExpiry(
  database: BrowserControllerDatabase,
  session: BrowserSession,
  ownerToken: string,
): Promise<string> {
  const started = performance.now();
  const [current] = await database.db
    .select({
      remainingMS: query<number>`EXTRACT(EPOCH FROM (${agentTurn.ownerExpiresAt} - clock_timestamp()))::float8 * 1000`,
    })
    .from(agentTurn)
    .innerJoin(change, eq(change.id, agentTurn.changeId))
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, agentTurn.codingRuntimeAttemptId))
    .where(
      activeBuildTurnPredicate({
        turnID: session.turnID,
        changeID: session.changeID,
        attemptID: session.attemptID,
        sessionID: session.agentSessionID,
        ownerToken,
        turnStates: DISPATCHED_TURN_STATES,
        sessionStates: ["starting", "working"],
      }),
    );
  if (!current || ownerIdentity(ownerToken) !== session.ownerID) {
    throw new CommandError("conflict", "Browser requires live Build authority");
  }
  return browserLeaseExpiryFromRemaining(current.remainingMS, performance.now() - started);
}

export async function validateBrowserAuthorityIn(
  sql: DatabaseTransaction,
  session: BrowserSession,
  ownerToken: string,
  purpose: BrowserAuthorizationPurpose = "active",
) {
  const started = performance.now();
  const current = await assertActiveBuildTurnIn(sql, {
    turnID: session.turnID,
    changeID: session.changeID,
    attemptID: session.attemptID,
    sessionID: session.agentSessionID,
    ownerToken,
    turnStates: DISPATCHED_TURN_STATES,
    sessionStates: ["starting", "working"],
    lock: "no-key-update-attempt",
    errorMessage: "Browser no longer owns this Build execution",
  });
  const purposeFilter =
    purpose === "facade"
      ? undefined
      : purpose === "reopen"
        ? or(
            ACTIVE_BROWSER_ROW,
            and(
              eq(browserSession.state, "closed"),
              query`COALESCE((${browserSession.meta}->>'reopenAllowed')::boolean, false)`,
            ),
          )
        : ACTIVE_BROWSER_ROW;
  const [browser] = await drizzleTransaction(sql)
    .select({ id: browserSession.id })
    .from(browserSession)
    .where(
      and(
        eq(browserSession.id, session.id),
        eq(browserSession.runtimeAttemptId, session.attemptID),
        eq(browserSession.turnId, session.turnID),
        eq(browserSession.changeId, session.changeID),
        eq(browserSession.agentSessionId, session.agentSessionID),
        eq(browserSession.generation, current.attemptGeneration),
        purposeFilter,
      ),
    )
    .for("share");
  if (!browser || ownerIdentity(ownerToken) !== session.ownerID) {
    throw new CommandError("conflict", "Browser no longer owns this Build execution");
  }
  await projectAuthorityIn(sql, current.userID, current.projectID);
  return browserLeaseExpiryFromRemaining(current.leaseRemainingMS, performance.now() - started);
}

async function verifyAuthorizedBrowserSession(
  ctx: BrowserSessionContext,
  session: BrowserSession,
  ownerToken: string,
  purpose: BrowserAuthorizationPurpose,
) {
  if (!isSessionUsableForPurpose(session.state, purpose)) return null;
  try {
    const allowed = await ctx.turns.validateExecution(session.turnID, ownerToken, async (sql) => {
      await validateBrowserAuthorityIn(sql, session, ownerToken, purpose);
    });
    return allowed ? { session, ownerToken } : null;
  } catch {
    return null;
  }
}

async function insertOrReadBrowserSessionIn(
  sql: DatabaseTransaction,
  values: typeof browserSession.$inferInsert,
): Promise<BrowserSession | undefined> {
  const db = drizzleTransaction(sql);
  const [inserted] = await db
    .insert(browserSession)
    .values(values)
    .onConflictDoNothing()
    .returning(browserSessionColumns);
  if (inserted) {
    await notifyRuntimeAttemptById(sql, values.runtimeAttemptId);
    return toBrowserSession(inserted);
  }
  const [existing] = await db
    .select(browserSessionColumns)
    .from(browserSession)
    .where(eq(browserSession.id, values.id))
    .limit(1);
  return existing ? toBrowserSession(existing) : undefined;
}

export async function prepareBrowserSession(
  ctx: BrowserSessionContext,
  turnID: string,
  ownerToken: string,
) {
  const ownerID = ownerIdentity(ownerToken);
  const id = browserIdentity(turnID, ownerID);
  let session: BrowserSession | undefined;
  let bindingIntent: unknown;
  const allowed = await ctx.turns.validateExecution(turnID, ownerToken, async (sql) => {
    const db = drizzleTransaction(sql);
    const [turn] = await db
      .select({
        projectID: agentTurn.projectId,
        userID: agentTurn.createdBy,
        changeID: agentTurn.changeId,
        attemptID: agentTurn.codingRuntimeAttemptId,
        agentSessionID: agentTurn.codingSessionId,
        promptID: agentTurn.codingPromptId,
      })
      .from(agentTurn)
      .where(eq(agentTurn.id, turnID));
    if (!turn) throw new CommandError("conflict", "Build admission was not found");
    await projectAuthorityIn(sql, turn.userID, turn.projectID);
    if (!turn.promptID || !turn.attemptID || !turn.changeID || !turn.agentSessionID) return;
    const [attempt] = await db
      .select({
        id: runtimeAttempt.id,
        projectId: runtimeAttempt.projectId,
        generation: runtimeAttempt.generation,
        atespace: runtimeAttempt.atespace,
        bindingIntent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, turn.attemptID))
      .for("share");
    if (!attempt) return;
    session = await insertOrReadBrowserSessionIn(sql, {
      id,
      runtimeAttemptId: attempt.id,
      projectId: attempt.projectId,
      turnId: turnID,
      changeId: turn.changeID,
      generation: attempt.generation,
      agentSessionId: turn.agentSessionID,
      ownerId: ownerID,
      ordinal: 1,
      state: "active",
      meta: {},
      native: null,
    });
    if (attempt.atespace !== null) bindingIntent = attempt.bindingIntent;
  });
  if (!allowed || session?.state !== "active") {
    throw new CommandError("conflict", "Browser requires the current admitted Build execution");
  }
  return {
    sessionID: session.id,
    bearer: sessionCapability(ctx.secret, session.id),
    runtimeEndpoint: substrateKabiroURL(
      `/internal/build-browser/${session.attemptID}/${turnID}`,
      bindingIntent,
    ),
    runtimeBearer: runtimeBuildBrowserToken(ctx.secret, session.attemptID, session.generation),
  };
}

export async function authorizeBrowserSession(
  ctx: BrowserSessionContext,
  id: string,
  authorization: string | null,
  purpose: BrowserAuthorizationPurpose = "active",
) {
  if (!matchesBearer(authorization, sessionCapability(ctx.secret, id))) return null;
  const [row] = await ctx.database.db
    .select({
      session: browserSessionColumns,
      ownerToken: query<string>`${agentTurn.ownerToken}`,
    })
    .from(browserSession)
    .innerJoin(agentTurn, eq(agentTurn.id, browserSession.turnId))
    .where(
      and(
        eq(browserSession.id, id),
        isNotNull(agentTurn.ownerToken),
        query`${agentTurn.ownerExpiresAt}>clock_timestamp()`,
        inArray(agentTurn.state, DISPATCHED_TURN_STATES),
      ),
    )
    .limit(1);
  if (!row || ownerIdentity(row.ownerToken) !== row.session.ownerId) return null;
  return verifyAuthorizedBrowserSession(
    ctx,
    toBrowserSession(row.session),
    row.ownerToken,
    purpose,
  );
}

export async function authorizeRuntimeBrowser(
  ctx: BrowserSessionContext,
  attemptID: string,
  turnID: string,
  authorization: string | null,
  purpose: "browser" | "facade" = "browser",
) {
  const rows = await ctx.database.db
    .select({
      generation: runtimeAttempt.generation,
      ownerToken: query<string>`${agentTurn.ownerToken}`,
      session: browserSessionColumns,
    })
    .from(runtimeAttempt)
    .innerJoin(agentTurn, eq(agentTurn.id, turnID))
    .innerJoin(
      browserSession,
      and(
        eq(browserSession.runtimeAttemptId, runtimeAttempt.id),
        eq(browserSession.turnId, agentTurn.id),
        eq(browserSession.generation, runtimeAttempt.generation),
      ),
    )
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.state, "ready"),
        eq(runtimeAttempt.changeId, agentTurn.changeId),
        inArray(agentTurn.state, DISPATCHED_TURN_STATES),
        isNotNull(agentTurn.ownerToken),
        query`${agentTurn.ownerExpiresAt}>clock_timestamp()`,
      ),
    )
    .orderBy(desc(browserSession.ordinal));
  const match = rows.find((row) => ownerIdentity(row.ownerToken) === row.session.ownerId);
  if (
    !match ||
    !matchesBearer(authorization, runtimeBuildBrowserToken(ctx.secret, attemptID, match.generation))
  ) {
    return null;
  }
  return verifyAuthorizedBrowserSession(
    ctx,
    toBrowserSession(match.session),
    match.ownerToken,
    purpose === "facade" ? "facade" : "reopen",
  );
}

export async function reopenBrowserSession(
  ctx: BrowserSessionContext,
  previous: BrowserSession,
  ownerToken: string,
) {
  const ordinal = previous.ordinal + 1;
  const id = browserIdentity(previous.turnID, previous.ownerID, ordinal);
  let session: BrowserSession | undefined;
  const allowed = await ctx.turns.validateExecution(previous.turnID, ownerToken, async (sql) => {
    await validateBrowserAuthorityIn(sql, previous, ownerToken, "reopen");
    const db = drizzleTransaction(sql);
    const [prev] = await db
      .select()
      .from(browserSession)
      .where(
        and(
          eq(browserSession.id, previous.id),
          eq(browserSession.runtimeAttemptId, previous.attemptID),
        ),
      )
      .for("no key update");
    if (
      prev?.state !== "closed" ||
      prev.meta.reopenAllowed !== true ||
      !prev.meta.cleanupConfirmedAt
    ) {
      return;
    }
    session = await insertOrReadBrowserSessionIn(sql, {
      id,
      runtimeAttemptId: prev.runtimeAttemptId,
      projectId: prev.projectId,
      turnId: prev.turnId,
      changeId: prev.changeId,
      generation: prev.generation,
      agentSessionId: prev.agentSessionId,
      ownerId: prev.ownerId,
      ordinal,
      state: "active",
      meta: {},
      native: null,
    });
  });
  if (!allowed || session?.state !== "active") {
    throw new CommandError(
      "conflict",
      "A fresh browser requires confirmed cleanup and current Build authority",
    );
  }
  return session;
}
