import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { agentTurn, browserSession, runtimeAttempt } from "#db/schema";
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

async function readBrowserSession(
  database: BrowserControllerDatabase,
  id: string,
): Promise<BrowserSession | undefined> {
  const [row] = await database.db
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
    .where(eq(browserSession.id, id))
    .limit(1);
  return row ? toBrowserSession(row) : undefined;
}

export async function validateBrowserAuthorityIn(
  sql: DatabaseTransaction,
  session: BrowserSession,
  ownerToken: string,
  purpose: BrowserAuthorizationPurpose = "active",
) {
  const started = performance.now();
  const [current] = await sql<Array<{ remainingMS: number; projectID: string; userID: string }>>`
    SELECT turn.project_id AS "projectID", turn.created_by AS "userID",
      EXTRACT(EPOCH FROM (turn.owner_expires_at - clock_timestamp()))::float8 * 1000 AS "remainingMS"
    FROM kabiro.runtime_attempt attempt
    JOIN kabiro.agent_turn turn ON turn.id = ${session.turnID}
    JOIN kabiro.change change ON change.id = ${session.changeID}
    JOIN kabiro.browser_session browser ON browser.id = ${session.id}
      AND browser.runtime_attempt_id = attempt.id
    WHERE attempt.id = ${session.attemptID}
      AND turn.owner_token = ${ownerToken}
      AND turn.owner_expires_at > clock_timestamp() AND turn.state IN ('dispatching', 'running')
      AND turn.coding_prompt_id IS NOT NULL
      AND turn.coding_runtime_attempt_id = attempt.id AND turn.change_id = change.id
      AND change.runtime_attempt_id = attempt.id AND attempt.state = 'ready'
      AND change.session_runtime_attempt_id = attempt.id AND change.session_active_turn_id = turn.id
      AND NOT change.session_stop_pending
      AND change.session_state IN ('starting', 'working')
      AND browser.turn_id = turn.id
      AND browser.change_id = change.id
      AND browser.agent_session_id = turn.coding_session_id
      AND browser.agent_session_id = change.opencode_session_id
      AND browser.generation = attempt.generation
      AND (${purpose === "facade"} OR (browser.state = 'active' AND (browser.meta->>'cleanupIntendedAt') IS NULL) OR
        (${purpose === "reopen"} AND browser.state = 'closed' AND COALESCE((browser.meta->>'reopenAllowed')::boolean, false)))
    FOR NO KEY UPDATE OF attempt
    FOR SHARE OF browser`;
  if (!current || ownerIdentity(ownerToken) !== session.ownerID) {
    throw new CommandError("conflict", "Browser no longer owns this Build execution");
  }
  await projectAuthorityIn(sql, current.userID, current.projectID);
  const remaining = Math.min(25_000, current.remainingMS - (performance.now() - started) - 250);
  if (remaining < 1_000) {
    throw new CommandError("conflict", "Browser execution authority is expiring");
  }
  return new Date(Date.now() + remaining).toISOString();
}

async function requireLiveBrowserSession(
  database: BrowserControllerDatabase,
  allowed: boolean,
  id: string,
  conflictMessage: string,
): Promise<BrowserSession> {
  const session = allowed ? await readBrowserSession(database, id) : undefined;
  if (session?.state !== "active") {
    throw new CommandError("conflict", conflictMessage);
  }
  return session;
}

export async function prepareBrowserSession(
  ctx: BrowserSessionContext,
  turnID: string,
  ownerToken: string,
) {
  const ownerID = ownerIdentity(ownerToken);
  const id = browserIdentity(turnID, ownerID);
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
      .returning({ id: browserSession.id });
    if (inserted) await notifyRuntimeAttemptById(sql, attempt.id);
  });
  const session = await requireLiveBrowserSession(
    ctx.database,
    allowed,
    id,
    "Browser requires the current admitted Build execution",
  );
  const [binding] = await ctx.database.db
    .select({
      intent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
    })
    .from(runtimeAttempt)
    .where(and(eq(runtimeAttempt.id, session.attemptID), isNotNull(runtimeAttempt.atespace)));
  return {
    sessionID: session.id,
    bearer: sessionCapability(ctx.secret, session.id),
    runtimeEndpoint: substrateKabiroURL(
      `/internal/build-browser/${session.attemptID}/${turnID}`,
      binding?.intent,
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
  const session = await readBrowserSession(ctx.database, id);
  if (!session || !isSessionUsableForPurpose(session.state, purpose)) {
    return null;
  }
  const [owner] = await ctx.database.db
    .select({ token: query<string>`${agentTurn.ownerToken}` })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.id, session.turnID),
        isNotNull(agentTurn.ownerToken),
        query`${agentTurn.ownerExpiresAt}>clock_timestamp()`,
        inArray(agentTurn.state, ["dispatching", "running"]),
      ),
    );
  if (!owner || ownerIdentity(owner.token) !== session.ownerID) return null;
  try {
    const allowed = await ctx.turns.validateExecution(session.turnID, owner.token, async (sql) => {
      await validateBrowserAuthorityIn(sql, session, owner.token, purpose);
    });
    return allowed ? { session, ownerToken: owner.token } : null;
  } catch {
    return null;
  }
}

export async function authorizeRuntimeBrowser(
  ctx: BrowserSessionContext,
  attemptID: string,
  turnID: string,
  authorization: string | null,
  purpose: "browser" | "facade" = "browser",
) {
  const [current] = await ctx.database.db
    .select({
      generation: runtimeAttempt.generation,
      ownerToken: query<string>`${agentTurn.ownerToken}`,
    })
    .from(runtimeAttempt)
    .innerJoin(agentTurn, eq(agentTurn.id, turnID))
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.state, "ready"),
        eq(runtimeAttempt.changeId, agentTurn.changeId),
        inArray(agentTurn.state, ["dispatching", "running"]),
        isNotNull(agentTurn.ownerToken),
        query`${agentTurn.ownerExpiresAt}>clock_timestamp()`,
      ),
    );
  if (!current) return null;
  if (
    !matchesBearer(
      authorization,
      runtimeBuildBrowserToken(ctx.secret, attemptID, current.generation),
    )
  ) {
    return null;
  }
  const ownerID = ownerIdentity(current.ownerToken);
  const [session] = await ctx.database.db
    .select({ id: browserSession.id })
    .from(browserSession)
    .where(
      and(
        eq(browserSession.runtimeAttemptId, attemptID),
        eq(browserSession.turnId, turnID),
        eq(browserSession.generation, current.generation),
        eq(browserSession.ownerId, ownerID),
      ),
    )
    .orderBy(desc(browserSession.ordinal))
    .limit(1);
  return session
    ? authorizeBrowserSession(
        ctx,
        session.id,
        `Bearer ${sessionCapability(ctx.secret, session.id)}`,
        purpose === "facade" ? "facade" : "reopen",
      )
    : null;
}

export async function reopenBrowserSession(
  ctx: BrowserSessionContext,
  previous: BrowserSession,
  ownerToken: string,
) {
  const ordinal = previous.ordinal + 1;
  const id = browserIdentity(previous.turnID, previous.ownerID, ordinal);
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
    const [inserted] = await db
      .insert(browserSession)
      .values({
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
      })
      .onConflictDoNothing()
      .returning({ id: browserSession.id });
    if (inserted) await notifyRuntimeAttemptById(sql, previous.attemptID);
  });
  return requireLiveBrowserSession(
    ctx.database,
    allowed,
    id,
    "A fresh browser requires confirmed cleanup and current Build authority",
  );
}
