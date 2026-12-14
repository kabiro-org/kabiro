import { startLeaseRenewal } from "../turn-authority/api";
import type {
  AgentActivity,
  AgentAdmission,
  AgentBrowser,
  RenewExecution,
  readCurrentChange,
} from "./controller-types";
import { type createOpenCodeClient, syncOpenCodeInputGuidance } from "./opencode-adapter";
import { connectOpenCodeBrowser, connectOpenCodeSources } from "./opencode-helpers";

export type AgentIntent = Awaited<ReturnType<AgentAdmission["intent"]>>;
export type CurrentChange = Awaited<ReturnType<typeof readCurrentChange>>;
export type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;

export function buildGoalInstructions(criteria: number) {
  if (!Number.isSafeInteger(criteria) || criteria < 1 || criteria > 100)
    throw new Error("Build goal requires between 1 and 100 approved criteria");
  return [
    `Kabiro Build goal v1: criteria=${criteria}`,
    "Your goal is to satisfy the approved specification and the current correction request in this checkout. Treat every approved acceptance criterion as part of that goal, without adding unrelated work.",
    "Before editing, read the checkout's root and applicable nested AGENTS.md files with your normal tools. Project configuration discovery is disabled; absent automatic instructions are not proof that the repository has none.",
    "Use your native planning tools when useful to keep track of implementation and verification. Continue using native tools until the work and normal repository checks are finished or a genuine blocker prevents progress. Do not invent a turn time or token limit.",
    "Do not narrate every tool call or repeat the plan. Human updates should report a meaningful result, changed approach or real blocker. Do not add generated status reports, checklists or implementation diaries to the repository unless requested. Documentation changes belong in existing maintained documents and only when behavior or necessary guidance changed.",
    "Before finishing, inspect the current diff and actual component integration. An unused module or a test environment override that hides failures does not satisfy the goal. Fix findings within the approved scope and rerun the affected checks.",
    "For UI changes exercise the changed workflow in the declared App using Kabiro's browser. A landing or sign-in screen alone does not verify a feature behind it. Use exactly owned synthetic accounts and records, check required account transitions, empty/error states, keyboard behavior and narrow layout, inspect the console and read a screenshot of the changed screen.",
    "If blocked, preserve the checkout and clearly describe the actual blocker and unfinished work. Do not claim checks or browser observations that did not happen.",
    "Kabiro may prepare integration against an exact main commit in this checkout. Only when its correction request identifies both commits and the existing conflicts may you resolve those files within approved scope. This is file editing, not merge authority. Do not start or abort a Git merge, rebase, change branches, commit or push; preserve the recorded MERGE_HEAD for Kabiro.",
    "Finish with an ordinary concise summary of what changed, what you actually tested, and anything unfinished. No JSON completion form is required. Your native final answer ends this attempt; it is not a progress checkpoint.",
    "Do not commit, push, approve or merge. Kabiro submits changed source for independent exact-commit Verification after native execution settles. Submission is not acceptance of the goal or human Delivery approval.",
  ].join("\n");
}

type TurnMessage = {
  readonly id: string;
  readonly type: string;
  readonly created?: number;
  readonly completed?: number;
  readonly time?: { readonly created: number; readonly completed?: number };
  readonly finish?: string;
  readonly error?: unknown;
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
};

export function classifyAgentTurn(
  messages: readonly TurnMessage[],
  activeMessageID: string | null,
  sessionRunning: boolean,
) {
  if (!activeMessageID) return { state: "pending" as const };
  const userIndex = messages.findIndex(
    (message) => message.type === "user" && message.id === activeMessageID,
  );
  if (userIndex < 0 || sessionRunning) return { state: "pending" as const };
  // The pinned API returns newest-first messages. Only the interval after this
  // exact input belongs to it; timestamps can tie and are not causal identity.
  const interval = messages.slice(0, userIndex);
  if (interval.some((message) => message.type === "user")) return { state: "pending" as const };
  const assistant = interval.find((message) => message.type === "assistant");
  if (!(assistant?.completed ?? assistant?.time?.completed)) return { state: "pending" as const };
  if (assistant.error || assistant.finish === "error") {
    return { state: "failed" as const, error: assistant.error };
  }
  if (assistant.finish === "stop") {
    return { state: "succeeded" as const };
  }
  if (["length", "content-filter", "unknown"].includes(assistant.finish ?? "")) {
    return {
      state: "failed" as const,
      error: `OpenCode stopped with ${assistant.finish}`,
    };
  }
  return { state: "pending" as const };
}

export function startExecutionRenewal(
  activity: Pick<AgentActivity, "isClosed">,
  renewExecution: RenewExecution,
  turnID: string,
  ownerToken: string,
  intervalMS = 10_000,
): () => Promise<void> {
  return startLeaseRenewal({
    renew: () => renewExecution(turnID, ownerToken),
    intervalMS,
    shouldSkip: () => activity.isClosed(),
  });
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

async function syncOpenCodeTurnGuidance(
  client: OpenCodeClient,
  intent: AgentIntent,
  isReview: boolean,
): Promise<void> {
  await Promise.all([
    syncOpenCodeInputGuidance(client, intent),
    ...(isReview
      ? [
          client.session.instructions.entry.put({
            sessionID: intent.sessionID,
            key: "kabiro-review-policy",
            value: intent.text,
          }),
        ]
      : []),
  ]);
}

async function connectTurnBrowserAndSources(params: {
  browser: AgentBrowser | undefined;
  client: OpenCodeClient;
  turnID: string;
  ownerToken: string;
  isReview: boolean;
}): Promise<void> {
  const { browser, client, turnID, ownerToken, isReview } = params;
  const browserGrant = await browser?.prepare(turnID, ownerToken);
  if (!browserGrant) return;
  await Promise.all([
    connectOpenCodeBrowser(client, browserGrant.runtimeEndpoint, browserGrant.runtimeBearer),
    ...(isReview
      ? []
      : [connectOpenCodeSources(client, browserGrant.runtimeEndpoint, browserGrant.runtimeBearer)]),
  ]);
}

export async function prepareOpenCodeTurnSession(params: {
  client: OpenCodeClient;
  intent: AgentIntent;
  browser: AgentBrowser | undefined;
  turnID: string;
  ownerToken: string;
  isReview: boolean;
  confirmSession: () => Promise<void>;
  afterConfirm?: () => Promise<void>;
}): Promise<void> {
  await params.confirmSession();
  await Promise.all([
    syncOpenCodeTurnGuidance(params.client, params.intent, params.isReview),
    connectTurnBrowserAndSources({
      browser: params.browser,
      client: params.client,
      turnID: params.turnID,
      ownerToken: params.ownerToken,
      isReview: params.isReview,
    }),
    params.afterConfirm?.(),
  ]);
}
