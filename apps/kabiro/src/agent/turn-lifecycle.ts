import { and, eq, sql as expression, type SQL } from "drizzle-orm";
import { operation } from "#db/schema";
import type {
  AgentActivity,
  AgentAdmission,
  AgentBrowser,
  RenewExecution,
  readCurrentChange,
} from "./controller-types";
import {
  type createOpenCodeClient,
  type readOpenCodeWorkspace,
  syncOpenCodeInputGuidance,
} from "./opencode-adapter";
import { connectOpenCodeBrowser, connectOpenCodeSources } from "./opencode-browser";

export type AgentIntent = Awaited<ReturnType<AgentAdmission["intent"]>>;
export type CurrentChange = Awaited<ReturnType<typeof readCurrentChange>>;
export type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
export type OpenCodeLocation = Awaited<ReturnType<typeof readOpenCodeWorkspace>>["location"];

export function startExecutionRenewal(
  activity: Pick<AgentActivity, "isClosed">,
  renewExecution: RenewExecution,
  turnID: string,
  ownerToken: string,
  intervalMS = 10_000,
): () => Promise<void> {
  let pendingRenewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (activity.isClosed() || pendingRenewal) return;
    pendingRenewal = renewExecution(turnID, ownerToken)
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        pendingRenewal = undefined;
      });
  }, intervalMS);
  return async () => {
    clearInterval(timer);
    await pendingRenewal;
  };
}

export function assertOpenCodeSessionMatches(
  session: {
    id: string;
    location: { directory: string };
    model?: { providerID?: string; id?: string } | null;
  },
  expected: { sessionID: string; directory: string; modelID: string },
  errorMessage: string,
): void {
  if (
    session.id !== expected.sessionID ||
    session.location.directory !== expected.directory ||
    session.model?.providerID !== "kabiro" ||
    session.model.id !== expected.modelID
  ) {
    throw new Error(errorMessage);
  }
}

export async function syncOpenCodeTurnGuidance(
  client: OpenCodeClient,
  intent: AgentIntent,
  isReview: boolean,
): Promise<void> {
  await syncOpenCodeInputGuidance(client, intent);
  if (isReview)
    await client.session.instructions.entry.put({
      sessionID: intent.sessionID,
      key: "kabiro-review-policy",
      value: intent.text,
    });
}

export async function connectTurnBrowserAndSources(params: {
  browser: AgentBrowser | undefined;
  client: OpenCodeClient;
  turnID: string;
  ownerToken: string;
  browserTransport: AgentIntent["browserTransport"];
  isReview: boolean;
}): Promise<void> {
  const { browser, client, turnID, ownerToken, browserTransport, isReview } = params;
  const browserGrant = await browser?.prepare(turnID, ownerToken);
  if (browserTransport === "mcp" && browserGrant)
    await connectOpenCodeBrowser(client, browserGrant.runtimeEndpoint, browserGrant.runtimeBearer);
  if (!isReview && browserGrant)
    await connectOpenCodeSources(client, browserGrant.runtimeEndpoint, browserGrant.runtimeBearer);
}

export function activeCodingPausePredicate(scopeId?: string | SQL) {
  return and(
    eq(operation.kind, "usage.coding_pause"),
    eq(operation.scopeType, "agent_turn"),
    scopeId !== undefined ? eq(operation.scopeId, scopeId) : undefined,
    eq(operation.state, "paused"),
    expression`(${operation.payload}->>'resumedByTurnId') IS NULL`,
  );
}
