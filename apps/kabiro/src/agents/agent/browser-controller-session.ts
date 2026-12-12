import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { agentTurn, type BuildBrowserSessionRecord, runtimeAttempt } from "#db/schema";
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

export type BrowserSessionState = "intended" | "active" | "closing" | "closed";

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

type BrowserSessionPhase =
  | { state: "intended"; session: BrowserSession; isReopened: boolean }
  | { state: "active"; session: BrowserSession }
  | { state: "closing"; session: BrowserSession }
  | { state: "closed"; session: BrowserSession };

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

export const LIVE_BROWSER_STATES: BrowserSessionState[] = ["intended", "active"];
export const LIVE_RECORDING_STATES: Array<"intended" | "recording"> = ["intended", "recording"];

export const READ_ONLY_OBSERVATION_CALLS = new Set<BuildBrowserCall["name"]>([
  "browser_snapshot",
  "browser_console",
  "browser_screenshot",
  "browser_wait",
  "browser_http_observations",
]);

export const classifyBrowserSession = (session: BrowserSession): BrowserSessionPhase =>
  session.state === "intended"
    ? { state: "intended", session, isReopened: session.ordinal > 1 }
    : { state: session.state, session };

const isLiveBrowserPhase = (phase: BrowserSessionPhase): boolean =>
  phase.state === "intended" || phase.state === "active";

const isSessionUsableForPurpose = (
  phase: BrowserSessionPhase,
  purpose: BrowserAuthorizationPurpose,
): boolean =>
  purpose === "facade" ||
  isLiveBrowserPhase(phase) ||
  (purpose === "reopen" && phase.state === "closed");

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

// Exact static Connector failures only. Never forward arbitrary runtime,
// registry, parser or tool output as a user-facing diagnostic.
const safeBrowserFailures = new Set([
  "browser App is not declared in this Workspace",
  "browser operation does not match its admitted execution scope",
  "browser execution lease is expired or exceeds its bound",
  "browser control connection ended",
  "browser session does not belong to the active execution owner",
  "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
  "browser session already ended; open a fresh browser session",
  "browser session is no longer active",
  "browser renewal does not own this execution",
  "Browser no longer owns this Build execution",
  "Browser execution authority is expiring",
  "Browser requires live Build authority",
  "Browser Build authority changed before dispatch",
  "Browser returned an invalid observation schema",
  "browser container operation was not confirmed",
  "browser primary container inspection was not confirmed",
  "browser primary container no longer owns this Workspace generation",
  "browser container did not retain its exact isolation boundary",
  "browser create outcome could not be recovered by its persisted identity",
  "browser socket/configuration directory unavailable",
  "browser socket directory ownership unavailable",
  "browser App proxy startup exceeded its authority",
  "browser App proxy did not become ready within five seconds",
  "browser tool process failed to start",
  "browser tool outcome is unavailable; do not repeat a UI mutation without checking the App",
  "browser tool exceeded its execution authority or deadline",
  "browser execution authority ended",
  "browser MCP did not report the pinned upstream version",
  "browser MCP initialization was not confirmed",
  "browser App page identity unavailable",
  "browser did not retain the declared App page identity",
  "browser observation exceeds its bounds or has unsupported content",
  "browser checkout context is unavailable",
  "browser checkout mount does not match the assigned shared workspace",
  "browser checkout HEAD could not be established",
  "browser checkout modification state is unavailable",
  "browser screenshot publication was not confirmed",
  "Browser tools preparation was stopped",
  "Browser tools could not prepare the approved image: Sandbox storage is exhausted; release unused compute or retired storage before retrying this work",
  "Browser tools could not prepare the approved image; check registry connectivity and CA trust, then restart the Workspace",
  "Browser tools could not prepare the approved image; check Registry availability and approved access before retrying this work",
  "Browser observation does not match this execution scope",
  "Native Browser Resume is unconfirmed; its RPC was not repeated",
  "Native Browser Resume is unconfirmed",
  "Native Browser identity was not confirmed",
  "Native Browser TLS connection was not confirmed",
  "Native Browser operation timed out; do not replay it",
  "Native Browser operation timed out",
  "Native Browser connection ended; do not replay unknown operations",
  "Native Browser connection ended",
  "Native Browser running identity is unconfirmed",
  "Native Browser Create outcome is unknown; do not repeat it",
  "Native Browser protocol was not confirmed",
  "Native Browser frame could not be sent",
  "Native Browser response is invalid; do not replay unknown operations",
  "Native Browser request was cancelled; do not replay unknown operations",
  "Native Browser dispatch was not confirmed",
  "Compute allowance is occupied. Existing work and source editing remain available.",
]);

// An unknown renewal acknowledgement does not confirm authority loss. Only the
// existing ownership heartbeat may try again, through fresh dispatch validation.
// Confirmed Connector errors and all App calls keep their fail-closed behavior.
const transientRenewalFailures = new Set([
  "Runtime parent operation timed out",
  "Runtime parent is not ready",
  "Runtime parent connection changed before dispatch",
  "Runtime parent operation could not be sent",
  "Runtime channel disconnected",
  "Native Browser Resume is unconfirmed; its RPC was not repeated",
  "Native Browser Resume is unconfirmed",
  "Native Browser identity was not confirmed",
  "Native Browser TLS connection was not confirmed",
  "Native Browser operation timed out; do not replay it",
  "Native Browser operation timed out",
  "Native Browser connection ended; do not replay unknown operations",
  "Native Browser connection ended",
  "Native Browser frame could not be sent",
]);

const reopenableFailures = new Set([
  "browser execution authority ended",
  "browser session is no longer active",
  "browser control connection ended",
  "browser session already ended; open a fresh browser session",
  "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
  // A bounded tool wait does not revoke the admitted Build. Its UI outcome is
  // unknown, so only confirmed cleanup plus a new browser_open may recover it.
  // The new browser must still observe a snapshot before another App action.
  "browser tool exceeded its execution authority or deadline",
]);

const nativeBrowserTransientPrefixes = [
  "Native Browser Resume is unconfirmed",
  "Native Browser identity was not confirmed",
  "Native Browser TLS connection was not confirmed",
  "Native Browser operation timed out",
  "Native Browser connection ended",
  "Native Browser frame could not be sent",
];

const nativeBrowserReopenablePrefixes = [
  ...nativeBrowserTransientPrefixes,
  "Native Browser running identity is unconfirmed",
  "Native Browser Create outcome is unknown",
  "Native Browser protocol was not confirmed",
  "Native Browser response is invalid",
  "Native Browser request was cancelled",
  "Native Browser dispatch was not confirmed",
];

export function reopenableBrowserFailure(cause: unknown): boolean {
  if (cause instanceof RuntimeParentOperationError) {
    return reopenableFailures.has(cause.message);
  }
  if (cause instanceof SubstrateRPCError || cause instanceof ComputeCapacityError) {
    return true;
  }
  if (!(cause instanceof Error)) return false;
  return (
    cause.message === "Runtime channel disconnected" ||
    nativeBrowserReopenablePrefixes.some((prefix) => cause.message.startsWith(prefix))
  );
}

export function isTransientRenewalFailure(cause: unknown): boolean {
  if (cause instanceof RuntimeParentOperationError) return false;
  if (cause instanceof SubstrateRPCError) {
    return cause.code === "Unavailable" || cause.code === "DeadlineExceeded";
  }
  if (cause instanceof ComputeCapacityError) return true;
  if (!(cause instanceof Error)) return false;
  return (
    transientRenewalFailures.has(cause.message) ||
    nativeBrowserTransientPrefixes.some((prefix) => cause.message.startsWith(prefix))
  );
}

export function safeBrowserFailureMessage(cause: unknown): string | null {
  if (cause instanceof ComputeCapacityError) return cause.message;
  if (cause instanceof SubstrateRPCError)
    return "Native Browser compute operation was not confirmed";
  if (!(cause instanceof Error)) return null;
  if (safeBrowserFailures.has(cause.message)) return cause.message;
  if (
    !(cause instanceof RuntimeParentOperationError) &&
    cause.message.startsWith("Native Browser")
  ) {
    return cause.message;
  }
  return null;
}

export function toBrowserSession(
  attemptID: string,
  record: BuildBrowserSessionRecord,
): BrowserSession {
  return {
    id: record.id,
    ordinal: record.ordinal,
    turnID: record.turnId,
    changeID: record.changeId,
    attemptID,
    generation: Number(record.generation),
    agentSessionID: record.agentSessionId,
    ownerID: record.ownerId,
    state: record.state,
  };
}

export async function mutateBrowserSessionById(
  database: BrowserControllerDatabase,
  sessionID: string,
  mutate: (
    session: BuildBrowserSessionRecord,
    now: string,
  ) => BuildBrowserSessionRecord | undefined,
): Promise<{ attemptID: string; session: BuildBrowserSessionRecord } | undefined> {
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [row] = await db
      .select({
        id: runtimeAttempt.id,
        browserSessions: runtimeAttempt.browserSessions,
        now: query<Date>`clock_timestamp()`,
      })
      .from(runtimeAttempt)
      .where(
        query`${runtimeAttempt.browserSessions} @> jsonb_build_array(jsonb_build_object('id', ${sessionID}::text))`,
      )
      .for("no key update");
    if (!row) return undefined;
    const index = row.browserSessions.findIndex((item) => item.id === sessionID);
    if (index === -1) return undefined;
    const current = row.browserSessions[index];
    if (!current) return undefined;
    const updated = mutate(current, new Date(row.now).toISOString());
    if (!updated) return { attemptID: row.id, session: current };
    const next = [...row.browserSessions];
    next[index] = updated;
    await db
      .update(runtimeAttempt)
      .set({ browserSessions: next, updatedAt: query`clock_timestamp()` })
      .where(eq(runtimeAttempt.id, row.id));
    await notifyRuntimeAttemptById(db, row.id);
    return { attemptID: row.id, session: updated };
  });
}

export async function confirmBrowserSessionActive(
  database: BrowserControllerDatabase,
  sessionID: string,
  inspection: Record<string, unknown>,
) {
  await mutateBrowserSessionById(database, sessionID, (session, now) => {
    if (!LIVE_BROWSER_STATES.includes(session.state)) return undefined;
    return {
      ...session,
      state: "active",
      meta: {
        ...session.meta,
        createConfirmedAt: session.meta.createConfirmedAt ?? now,
        inspectionContext: inspection,
      },
    };
  });
}

export async function readBrowserSession(
  database: BrowserControllerDatabase,
  id: string,
): Promise<BrowserSession | undefined> {
  const [row] = await database.client<
    Array<{ attemptID: string; session: BuildBrowserSessionRecord }>
  >`
    SELECT attempt.id AS "attemptID", session
    FROM kabiro.runtime_attempt attempt
    CROSS JOIN LATERAL jsonb_array_elements(attempt.browser_sessions) AS session
    WHERE attempt.browser_sessions @> jsonb_build_array(jsonb_build_object('id', ${id}::text))
      AND session->>'id' = ${id}
    LIMIT 1`;
  return row ? toBrowserSession(row.attemptID, row.session) : undefined;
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
    WHERE attempt.id = ${session.attemptID}
      AND turn.owner_token = ${ownerToken}
      AND turn.owner_expires_at > clock_timestamp() AND turn.state IN ('dispatching', 'running')
      AND turn.coding_prompt_id IS NOT NULL
      AND turn.coding_runtime_attempt_id = attempt.id AND turn.change_id = change.id
      AND change.runtime_attempt_id = attempt.id AND attempt.state = 'ready'
      AND change.session_runtime_attempt_id = attempt.id AND change.session_active_turn_id = turn.id
      AND NOT change.session_stop_pending
      AND change.session_state IN ('starting', 'working')
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(attempt.browser_sessions) AS browser
        WHERE browser->>'id' = ${session.id}
          AND (browser->>'turnId')::uuid = turn.id
          AND (browser->>'changeId')::uuid = change.id
          AND browser->>'agentSessionId' = turn.coding_session_id
          AND browser->>'agentSessionId' = change.opencode_session_id
          AND (browser->>'generation')::bigint = attempt.generation
          AND (${purpose === "facade"} OR (browser->>'state') IN ('intended', 'active') OR
            (${purpose === "reopen"} AND (browser->>'state') = 'closed' AND COALESCE((browser->'meta'->>'reopenAllowed')::boolean, false)))
      )
    FOR NO KEY UPDATE OF attempt`;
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
  if (!session || !isLiveBrowserPhase(classifyBrowserSession(session))) {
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
        generation: runtimeAttempt.generation,
        browserSessions: runtimeAttempt.browserSessions,
        now: query<Date>`clock_timestamp()`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, turn.attemptID))
      .for("no key update");
    if (!attempt) return;
    const duplicate = attempt.browserSessions.some(
      (item) =>
        item.id === id ||
        (item.turnId === turnID &&
          item.ownerId === ownerID &&
          (item.ordinal === 1 || item.state !== "closed")),
    );
    if (duplicate) return;
    const next: BuildBrowserSessionRecord[] = [
      ...attempt.browserSessions,
      {
        id,
        turnId: turnID,
        changeId: turn.changeID,
        generation: attempt.generation,
        agentSessionId: turn.agentSessionID,
        ownerId: ownerID,
        ordinal: 1,
        state: "intended",
        createdAt: new Date(attempt.now).toISOString(),
        meta: {},
        native: null,
      },
    ];
    await db
      .update(runtimeAttempt)
      .set({ browserSessions: next, updatedAt: query`clock_timestamp()` })
      .where(eq(runtimeAttempt.id, attempt.id));
    await notifyRuntimeAttemptById(sql, attempt.id);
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
  if (!session || !isSessionUsableForPurpose(classifyBrowserSession(session), purpose)) {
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
      browserSessions: runtimeAttempt.browserSessions,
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
  const session = current.browserSessions
    .filter(
      (item) =>
        item.turnId === turnID &&
        Number(item.generation) === current.generation &&
        item.ownerId === ownerID,
    )
    .sort((a, b) => b.ordinal - a.ordinal)[0];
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
    const [attempt] = await db
      .select({
        browserSessions: runtimeAttempt.browserSessions,
        now: query<Date>`clock_timestamp()`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, previous.attemptID))
      .for("no key update");
    if (!attempt) return;
    const prev = attempt.browserSessions.find((item) => item.id === previous.id);
    if (
      prev?.state !== "closed" ||
      prev.meta.reopenAllowed !== true ||
      !prev.meta.cleanupConfirmedAt
    ) {
      return;
    }
    const conflict = attempt.browserSessions.some(
      (item) =>
        item.id === id ||
        (item.turnId === prev.turnId &&
          item.ownerId === prev.ownerId &&
          (item.ordinal === ordinal || item.state !== "closed")),
    );
    if (conflict) return;
    const next: BuildBrowserSessionRecord[] = [
      ...attempt.browserSessions,
      {
        id,
        turnId: prev.turnId,
        changeId: prev.changeId,
        generation: prev.generation,
        agentSessionId: prev.agentSessionId,
        ownerId: prev.ownerId,
        ordinal,
        state: "intended",
        createdAt: new Date(attempt.now).toISOString(),
        meta: {},
        native: null,
      },
    ];
    await db
      .update(runtimeAttempt)
      .set({ browserSessions: next, updatedAt: query`clock_timestamp()` })
      .where(eq(runtimeAttempt.id, previous.attemptID));
    await notifyRuntimeAttemptById(sql, previous.attemptID);
  });
  return requireLiveBrowserSession(
    ctx.database,
    allowed,
    id,
    "A fresh browser requires confirmed cleanup and current Build authority",
  );
}
