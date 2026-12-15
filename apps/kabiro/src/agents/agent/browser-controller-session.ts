import { createHash, createHmac } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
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
import { projectAuthorityIn } from "../../platform/access/authority";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import {
  type createAgentTurnStore,
  DISPATCHED_TURN_STATES,
  deterministicUuidV5,
  timingSafeEqualString,
} from "../turn-authority/api";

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
  | { name: "recording_chunk"; arguments: { offset: number; length?: number } };

export const LIVE_RECORDING_STATES: Array<"intended" | "recording"> = ["intended", "recording"];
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
const sessionCapability = (secret: string, id: string) =>
  createHmac("sha256", secret).update(`kabiro-build-browser-v1:${id}`).digest("hex");

export const buildBrowserOperationPayload = (
  session: BrowserSession,
  action: string,
  expiresAt: string,
  call?: BrowserOperationCall,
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
    expiresAt,
    call: call ?? { name: "", arguments: {} },
  }),
});

const TRANSIENT_NATIVE =
  /^Native Browser (?:Resume is unconfirmed|identity was not confirmed|TLS connection was not confirmed|operation timed out|connection ended|frame could not be sent)\b/;
const REOPENABLE_PARENT =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;

export function classifyBrowserFailure(cause: unknown): {
  category: "transient" | "reopenable" | "terminal";
  message: string | null;
} {
  if (cause instanceof ComputeCapacityError)
    return { category: "transient", message: cause.message };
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
    return REOPENABLE_PARENT.test(cause.message)
      ? { category: "reopenable", message: "Browser session ended; open a fresh browser session." }
      : { category: "terminal", message: null };
  }
  if (cause instanceof CommandError) return { category: "terminal", message: cause.message };
  if (cause instanceof Error) {
    if (cause.message.startsWith("Native Browser")) {
      return {
        category: TRANSIENT_NATIVE.test(cause.message) ? "transient" : "reopenable",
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

export const toBrowserSession = (
  r: Pick<typeof browserSession.$inferSelect, keyof typeof browserSessionColumns>,
): BrowserSession => ({
  id: r.id,
  ordinal: r.ordinal,
  turnID: r.turnId,
  changeID: r.changeId,
  attemptID: r.runtimeAttemptId,
  generation: Number(r.generation),
  agentSessionID: r.agentSessionId,
  ownerID: r.ownerId,
  state: r.state === "closed" ? "closed" : "active",
});

export async function authorizeBrowserLease(
  database: BrowserControllerDatabase,
  session: BrowserSession,
  ownerToken: string,
  allowClosed = false,
): Promise<string | null> {
  if (ownerIdentity(ownerToken) !== session.ownerID) return null;
  const [active] = await database.db
    .select({ projectId: agentTurn.projectId, userId: agentTurn.createdBy })
    .from(agentTurn)
    .innerJoin(change, eq(change.id, agentTurn.changeId))
    .innerJoin(browserSession, eq(browserSession.turnId, agentTurn.id))
    .where(
      and(
        eq(agentTurn.id, session.turnID),
        inArray(agentTurn.state, DISPATCHED_TURN_STATES),
        eq(change.sessionActiveTurnId, agentTurn.id),
        eq(browserSession.id, session.id),
        allowClosed ? undefined : eq(browserSession.state, "active"),
      ),
    )
    .limit(1);
  if (!active) return null;
  try {
    await database.client.begin((sql) => projectAuthorityIn(sql, active.userId, active.projectId));
  } catch (cause) {
    if (cause instanceof CommandError) return null;
    throw cause;
  }
  return new Date(Date.now() + 25_000).toISOString();
}

export async function prepareBrowserSession(
  secret: string,
  turns: BrowserTurnStore,
  turnID: string,
  ownerToken: string,
) {
  const ownerID = ownerIdentity(ownerToken);
  const id = deterministicUuidV5(`kabiro-browser-v1:${turnID}:${ownerID}`);
  let session: BrowserSession | undefined;
  let bindingIntent: unknown;
  const allowed = await turns.validateExecution(turnID, ownerToken, async (sql) => {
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
      .where(eq(runtimeAttempt.id, turn.attemptID));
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
    const row =
      inserted ??
      (
        await db
          .select(browserSessionColumns)
          .from(browserSession)
          .where(eq(browserSession.id, id))
          .limit(1)
      )[0];
    if (inserted) await notifyRuntimeAttemptById(sql, attempt.id);
    session = row ? toBrowserSession(row) : undefined;
    if (attempt.atespace !== null) bindingIntent = attempt.bindingIntent;
  });
  if (!allowed || session?.state !== "active") {
    throw new CommandError("conflict", "Browser requires the current admitted Build execution");
  }
  return {
    sessionID: session.id,
    bearer: sessionCapability(secret, session.id),
    runtimeEndpoint: substrateKabiroURL(
      `/internal/build-browser/${session.attemptID}/${turnID}`,
      bindingIntent,
    ),
    runtimeBearer: runtimeBuildBrowserToken(secret, session.attemptID, session.generation),
  };
}

export async function authorizeBrowserTarget(
  database: BrowserControllerDatabase,
  secret: string,
  target: { kind: "session"; id: string } | { kind: "runtime"; attemptID: string; turnID: string },
  authorization: string | null,
  allowClosed: boolean,
): Promise<{ session: BrowserSession; ownerToken: string; expiresAt?: string } | null> {
  const liveTurn = and(
    isNotNull(agentTurn.ownerToken),
    query`${agentTurn.ownerExpiresAt}>clock_timestamp()`,
    inArray(agentTurn.state, DISPATCHED_TURN_STATES),
  );
  let matched: { session: BrowserSession; ownerToken: string } | null = null;
  if (target.kind === "session") {
    if (!timingSafeEqualString(authorization, `Bearer ${sessionCapability(secret, target.id)}`))
      return null;
    const [row] = await database.db
      .select({
        session: browserSessionColumns,
        ownerToken: query<string>`${agentTurn.ownerToken}`,
      })
      .from(browserSession)
      .innerJoin(agentTurn, eq(agentTurn.id, browserSession.turnId))
      .where(and(eq(browserSession.id, target.id), liveTurn))
      .limit(1);
    if (row) matched = { session: toBrowserSession(row.session), ownerToken: row.ownerToken };
  } else {
    const rows = await database.db
      .select({
        generation: runtimeAttempt.generation,
        ownerToken: query<string>`${agentTurn.ownerToken}`,
        session: browserSessionColumns,
      })
      .from(runtimeAttempt)
      .innerJoin(agentTurn, eq(agentTurn.id, target.turnID))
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
          eq(runtimeAttempt.id, target.attemptID),
          eq(runtimeAttempt.state, "ready"),
          eq(runtimeAttempt.changeId, agentTurn.changeId),
          liveTurn,
        ),
      )
      .orderBy(desc(browserSession.ordinal));
    const hit = rows.find((r) => ownerIdentity(r.ownerToken) === r.session.ownerId);
    if (
      hit &&
      timingSafeEqualString(
        authorization,
        `Bearer ${runtimeBuildBrowserToken(secret, target.attemptID, hit.generation)}`,
      )
    ) {
      matched = { session: toBrowserSession(hit.session), ownerToken: hit.ownerToken };
    }
  }
  if (!matched || (!allowClosed && matched.session.state === "closed")) return null;
  const exp = await authorizeBrowserLease(
    database,
    matched.session,
    matched.ownerToken,
    allowClosed,
  ).catch(() => null);
  return exp ? { ...matched, expiresAt: exp } : null;
}
