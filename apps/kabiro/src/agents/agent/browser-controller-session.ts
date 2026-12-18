import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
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

const liveTurnFilter = () => inArray(agentTurn.state, DISPATCHED_TURN_STATES);

export const leaseExpiry = () => new Date(Date.now() + 25_000).toISOString();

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

const REOPENABLE_PARENT =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;

export function classifyBrowserFailure(cause: unknown): string | null {
  if (cause instanceof ComputeCapacityError) return cause.message;
  if (cause instanceof SubstrateRPCError)
    return "Native Browser compute operation was not confirmed";
  if (cause instanceof RuntimeParentOperationError)
    return REOPENABLE_PARENT.test(cause.message)
      ? "Browser session ended; open a fresh browser session."
      : null;
  if (cause instanceof CommandError) return cause.message;
  if (cause instanceof Error && cause.message.startsWith("Native Browser")) return cause.message;
  return null;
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

export async function prepareBrowserSession(
  secret: string,
  turns: BrowserTurnStore,
  turnID: string,
) {
  const ownerID = createHash("sha256").update(turnID).digest("hex");
  const id = deterministicUuidV5(`kabiro-browser-v1:${turnID}`);
  let session: BrowserSession | undefined;
  let runtimeConfig: unknown;
  const allowed = await turns.validateExecution(turnID, async (tx) => {
    const [turn] = await tx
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
    const [attempt] = await tx
      .select({
        id: runtimeAttempt.id,
        projectId: runtimeAttempt.projectId,
        generation: runtimeAttempt.generation,
        atespace: runtimeAttempt.atespace,
        runtimeConfig: query<unknown>`NULLIF(${runtimeAttempt.provisionIntent}->'configuration', 'null'::jsonb)`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, turn.attemptID));
    if (!attempt) return;
    const [inserted] = await tx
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
        outcomeSummary: null,
        native: null,
      })
      .onConflictDoNothing()
      .returning(browserSessionColumns);
    const row =
      inserted ??
      (
        await tx
          .select(browserSessionColumns)
          .from(browserSession)
          .where(eq(browserSession.id, id))
          .limit(1)
      )[0];
    if (inserted) await notifyRuntimeAttemptById(tx, attempt.id);
    session = row ? toBrowserSession(row) : undefined;
    if (attempt.atespace !== null) runtimeConfig = attempt.runtimeConfig;
  });
  if (!allowed || session?.state !== "active") {
    throw new CommandError("conflict", "Browser requires the current admitted Build execution");
  }
  return {
    sessionID: session.id,
    attemptID: session.attemptID,
    runtimeEndpoint: substrateKabiroURL(
      `/internal/build-browser/${session.attemptID}/${turnID}`,
      runtimeConfig,
    ),
    runtimeBearer: runtimeBuildBrowserToken(secret, session.attemptID, session.generation),
  };
}

export async function authorizeBrowserTarget(
  database: BrowserControllerDatabase,
  secret: string,
  target: { attemptID: string; turnID: string },
  authorization: string | null,
  allowClosed: boolean,
): Promise<{ session: BrowserSession; expiresAt?: string } | null> {
  const [row] = await database.db
    .select({
      session: browserSessionColumns,
      generation: runtimeAttempt.generation,
    })
    .from(browserSession)
    .innerJoin(agentTurn, eq(agentTurn.id, browserSession.turnId))
    .innerJoin(change, eq(change.id, agentTurn.changeId))
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, browserSession.runtimeAttemptId))
    .where(
      and(
        eq(change.sessionActiveTurnId, agentTurn.id),
        liveTurnFilter(),
        allowClosed ? undefined : eq(browserSession.state, "active"),
        eq(runtimeAttempt.id, target.attemptID),
        eq(runtimeAttempt.state, "ready"),
        eq(runtimeAttempt.changeId, agentTurn.changeId),
        eq(agentTurn.id, target.turnID),
        eq(browserSession.generation, runtimeAttempt.generation),
      ),
    )
    .orderBy(desc(browserSession.ordinal), desc(browserSession.createdAt))
    .limit(1);
  if (
    !row ||
    !timingSafeEqualString(
      authorization,
      `Bearer ${runtimeBuildBrowserToken(secret, target.attemptID, row.generation)}`,
    )
  ) {
    return null;
  }
  return {
    session: toBrowserSession(row.session),
    expiresAt: leaseExpiry(),
  };
}
