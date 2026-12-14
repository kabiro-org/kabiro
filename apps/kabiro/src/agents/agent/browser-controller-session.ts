import { createHash, createHmac } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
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
import type { createSubstrateBrowsers } from "../../coding/runtime/api";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import {
  activeBuildTurnPredicate,
  assertActiveBuildTurnIn,
  DISPATCHED_TURN_STATES,
  deterministicUuidV5,
  timingSafeEqualString,
} from "../turn-authority/api";
import type { createAgentTurnStore } from "./turn-store";

export type BrowserControllerDatabase = ReturnType<typeof createDatabase>;
export type BrowserNativeClient = Pick<
  ReturnType<typeof createSubstrateBrowsers>,
  "prepare" | "operation" | "close"
>;
export type BrowserTurnStore = ReturnType<typeof createAgentTurnStore>;

export type BrowserSession = {
  id: string;
  ordinal: number;
  turnID: string;
  changeID: string;
  attemptID: string;
  generation: number;
  agentSessionID: string;
  ownerID: string;
  state: (typeof browserSession.$inferSelect)["state"];
};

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

type BrowserSessionRow = typeof browserSession.$inferSelect;

export const LIVE_RECORDING_STATES: Array<"intended" | "recording"> = ["intended", "recording"];
export const READ_ONLY_OBSERVATION_CALLS = new Set<BuildBrowserCall["name"]>([
  "browser_snapshot",
  "browser_console",
  "browser_screenshot",
  "browser_wait",
  "browser_http_observations",
]);
export const ACTIVE_BROWSER_ROW = and(
  eq(browserSession.state, "active"),
  query`(${browserSession.meta}->>'cleanupIntendedAt') IS NULL`,
);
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

export const ownerIdentity = (token: string) => createHash("sha256").update(token).digest("hex");
const browserIdentity = (turnID: string, ownerID: string) =>
  deterministicUuidV5(`kabiro-browser-v1:${turnID}:${ownerID}`);
const sessionCapability = (secret: string, id: string) =>
  createHmac("sha256", secret).update(`kabiro-build-browser-v1:${id}`).digest("hex");
const matchesBearer = (authorization: string | null, token: string): boolean =>
  timingSafeEqualString(authorization, `Bearer ${token}`);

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

const NATIVE_BROWSER_TRANSIENT_PATTERN =
  /^Native Browser (?:Resume is unconfirmed|identity was not confirmed|TLS connection was not confirmed|operation timed out|connection ended|frame could not be sent)\b/;
const RUNTIME_PARENT_REOPENABLE_PATTERN =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;

export function classifyBrowserFailure(cause: unknown): {
  category: "transient" | "reopenable" | "terminal";
  message: string | null;
} {
  if (cause instanceof ComputeCapacityError) {
    return { category: "transient", message: cause.message };
  }
  if (cause instanceof SubstrateRPCError) {
    const transient = cause.code === "Unavailable" || cause.code === "DeadlineExceeded";
    return {
      category: transient ? "transient" : "reopenable",
      message: "Native Browser compute operation was not confirmed",
    };
  }
  if (cause instanceof RuntimeParentOperationError) {
    return RUNTIME_PARENT_REOPENABLE_PATTERN.test(cause.message)
      ? { category: "reopenable", message: "Browser session ended; open a fresh browser session." }
      : { category: "terminal", message: null };
  }
  if (cause instanceof CommandError) return { category: "terminal", message: cause.message };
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

export function toBrowserSession(
  record: Pick<BrowserSessionRow, keyof typeof browserSessionColumns>,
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
      .select({ session: browserSession, now: query<Date>`clock_timestamp()` })
      .from(browserSession)
      .where(eq(browserSession.id, sessionID))
      .for("no key update");
    if (!row) return undefined;
    const updated = mutate(row.session, new Date(row.now).toISOString());
    if (!updated) return row.session;
    const [saved] = await db
      .update(browserSession)
      .set({ state: updated.state, meta: updated.meta, updatedAt: query`clock_timestamp()` })
      .where(eq(browserSession.id, row.session.id))
      .returning();
    await notifyRuntimeAttemptById(db, row.session.runtimeAttemptId);
    return saved ?? { ...row.session, state: updated.state, meta: updated.meta };
  });
}

function browserLeaseExpiryFromRemaining(remainingMS: number): string {
  const remaining = Math.min(25_000, remainingMS - 250);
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
  return browserLeaseExpiryFromRemaining(current.remainingMS);
}

/** Validates active build turn + browser session binding inside an already-authorized validateExecution tx. */
async function validateBrowserAuthorityIn(
  sql: DatabaseTransaction,
  session: BrowserSession,
  ownerToken: string,
  allowClosed = false,
): Promise<string> {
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
        allowClosed ? undefined : ACTIVE_BROWSER_ROW,
      ),
    )
    .for("share");
  if (!browser || ownerIdentity(ownerToken) !== session.ownerID) {
    throw new CommandError("conflict", "Browser no longer owns this Build execution");
  }
  return browserLeaseExpiryFromRemaining(current.leaseRemainingMS);
}

export async function withBrowserExecution<T>(
  turns: BrowserTurnStore,
  session: BrowserSession,
  ownerToken: string,
  run: (sql: DatabaseTransaction, expiresAt: string) => Promise<T>,
  allowClosed = false,
): Promise<{ allowed: true; value: T } | { allowed: false }> {
  let value!: T;
  const allowed = await turns.validateExecution(session.turnID, ownerToken, async (sql) => {
    const expiresAt = await validateBrowserAuthorityIn(sql, session, ownerToken, allowClosed);
    value = await run(sql, expiresAt);
  });
  return allowed ? { allowed: true, value } : { allowed: false };
}

const liveDispatchedTurn = () =>
  and(
    isNotNull(agentTurn.ownerToken),
    query`${agentTurn.ownerExpiresAt}>clock_timestamp()`,
    inArray(agentTurn.state, DISPATCHED_TURN_STATES),
  );

async function verifyAuthorizedBrowserSession(
  ctx: BrowserSessionContext,
  session: BrowserSession,
  ownerToken: string,
  allowClosed: boolean,
) {
  if (!allowClosed && session.state === "closed") return null;
  try {
    const res = await withBrowserExecution(
      ctx.turns,
      session,
      ownerToken,
      async () => true,
      allowClosed,
    );
    return res.allowed ? { session, ownerToken } : null;
  } catch {
    return null;
  }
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
        projectId: runtimeAttempt.projectId,
        generation: runtimeAttempt.generation,
        atespace: runtimeAttempt.atespace,
        bindingIntent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, turn.attemptID))
      .for("share");
    if (!attempt) return;
    const [inserted] = await db
      .insert(browserSession)
      .values({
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
      })
      .onConflictDoNothing()
      .returning(browserSessionColumns);
    if (inserted) {
      await notifyRuntimeAttemptById(sql, attempt.id);
      session = toBrowserSession(inserted);
    } else {
      const [existing] = await db
        .select(browserSessionColumns)
        .from(browserSession)
        .where(eq(browserSession.id, id))
        .limit(1);
      session = existing ? toBrowserSession(existing) : undefined;
    }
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
  allowClosed = false,
) {
  if (!matchesBearer(authorization, sessionCapability(ctx.secret, id))) return null;
  const [row] = await ctx.database.db
    .select({ session: browserSessionColumns, ownerToken: query<string>`${agentTurn.ownerToken}` })
    .from(browserSession)
    .innerJoin(agentTurn, eq(agentTurn.id, browserSession.turnId))
    .where(and(eq(browserSession.id, id), liveDispatchedTurn()))
    .limit(1);
  if (!row || ownerIdentity(row.ownerToken) !== row.session.ownerId) return null;
  return verifyAuthorizedBrowserSession(
    ctx,
    toBrowserSession(row.session),
    row.ownerToken,
    allowClosed,
  );
}

export async function authorizeRuntimeBrowser(
  ctx: BrowserSessionContext,
  attemptID: string,
  turnID: string,
  authorization: string | null,
  allowClosed = false,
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
        liveDispatchedTurn(),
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
    allowClosed,
  );
}
