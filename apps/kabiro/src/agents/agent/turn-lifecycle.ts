import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  AgentActivity,
  AgentAdmission,
  AgentBrowser,
  RenewExecution,
  readCurrentChange,
} from "./controller-types";
import { bounded, readableError } from "./native-errors";
import {
  type createOpenCodeClient,
  type readOpenCodeWorkspace,
  syncOpenCodeInputGuidance,
} from "./opencode-adapter";
import { connectOpenCodeBrowser, connectOpenCodeSources } from "./opencode-helpers";

export type AgentIntent = Awaited<ReturnType<AgentAdmission["intent"]>>;
export type CurrentChange = Awaited<ReturnType<typeof readCurrentChange>>;
export type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
export type OpenCodeLocation = Awaited<ReturnType<typeof readOpenCodeWorkspace>>["location"];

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
  readonly created: number;
  readonly completed?: number;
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
  if (!assistant?.completed) return { state: "pending" as const };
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

const messageID = z.string().regex(/^msg_/).max(200);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const terminalOutcomeInput = z
  .object({
    version: z.literal(1),
    turnID: z.uuid(),
    attemptID: z.uuid(),
    sessionID: z.string().min(1).max(200),
    promptID: messageID,
    promptDigest: digest,
    assistantID: messageID,
    assistantDigest: digest,
    completed: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    modelRequestEpoch: z.string().regex(/^(0|[1-9][0-9]*)$/),
    shells: z
      .array(
        z
          .object({ id: z.string().min(1).max(200), sessionID: z.string().min(1).max(200) })
          .strict(),
      )
      .max(1_000),
    outcome: z.discriminatedUnion("state", [
      z
        .object({ state: z.literal("succeeded"), summary: z.string().max(2_000).optional() })
        .strict(),
      z.object({ state: z.literal("failed"), error: z.string().max(2_000) }).strict(),
    ]),
  })
  .strict()
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 8_192)
  .refine((value) => new Set(value.shells.map((shell) => shell.id)).size === value.shells.length);
export type TerminalOutcome = z.infer<typeof terminalOutcomeInput>;
export type TerminalInput = {
  turnID: string;
  changeID: string;
  attemptID: string | null;
  sessionID: string;
  promptID: string;
  text: string;
  criteria: number;
};
type Message = {
  id: string;
  type: string;
  time: { created: number; completed?: number };
  text?: string;
  finish?: string;
  error?: unknown;
  content?: readonly { type: string; text?: string }[];
};

function fingerprint(value: unknown) {
  // Native in-memory and restored JSON can have different property order.
  const encoded = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : item,
  );
  return createHash("sha256").update(encoded).digest("hex");
}

function assistantFingerprint(message: Message) {
  return fingerprint({
    id: message.id,
    created: message.time.created,
    completed: message.time.completed,
    finish: message.finish,
    error: message.error,
    content: message.content,
  });
}

function inputInterval(input: TerminalInput, messages: readonly Message[]) {
  const index = messages.findIndex(
    (message) => message.type === "user" && message.id === input.promptID,
  );
  if (index < 0 || messages[index]?.text !== input.text)
    throw new Error("Recorded terminal input is not identifiable; no inference was repeated");
  const interval = messages.slice(0, index);
  if (interval.some((message) => message.type === "user"))
    throw new Error("A newer native user input prevents terminal cleanup and submission");
  return interval;
}

export function readTerminalOutcome(value: unknown, input: TerminalInput) {
  if (value === null) return null;
  const checkpoint = terminalOutcomeInput.parse(value);
  if (
    checkpoint.turnID !== input.turnID ||
    checkpoint.attemptID !== input.attemptID ||
    checkpoint.sessionID !== input.sessionID ||
    checkpoint.promptID !== input.promptID ||
    checkpoint.promptDigest !== fingerprint(input.text)
  )
    throw new Error("Terminal checkpoint does not match the recorded input and runtime");
  return checkpoint;
}

// Capture only an actually observed terminal assistant, never successful text
// alone. The relay epoch is sampled before native work/history and compared
// under the same Turn lock that serializes provider dispatch.
export function captureTerminalOutcome(
  input: TerminalInput,
  messages: readonly Message[],
  work: {
    sessionsRunning: boolean;
    unknownShell: boolean;
    shells: readonly { id: string; metadata: { sessionID?: string | undefined } }[];
  },
  modelRequestEpoch: string,
) {
  if (work.sessionsRunning || work.unknownShell) return null;
  const outcome = classifyAgentTurn(
    messages.map((message) => ({
      id: message.id,
      type: message.type,
      created: message.time.created,
      ...(message.type === "assistant"
        ? {
            completed: message.time.completed,
            finish: message.finish,
            error: message.error,
            content: message.content,
          }
        : {}),
    })),
    input.promptID,
    false,
  );
  if (outcome.state === "pending") return null;
  const assistant = inputInterval(input, messages).find((message) => message.type === "assistant");
  if (!assistant?.time.completed) throw new Error("Terminal assistant identity is unavailable");
  return terminalOutcomeInput.parse({
    version: 1,
    turnID: input.turnID,
    attemptID: input.attemptID,
    sessionID: input.sessionID,
    promptID: input.promptID,
    promptDigest: fingerprint(input.text),
    assistantID: assistant.id,
    assistantDigest: assistantFingerprint(assistant),
    completed: assistant.time.completed,
    modelRequestEpoch,
    shells: work.shells.map((shell) => ({ id: shell.id, sessionID: shell.metadata.sessionID })),
    outcome:
      outcome.state === "failed"
        ? { state: "failed", error: bounded(readableError(outcome.error), 2_000) }
        : outcome,
  });
}

// A checkpoint is not a blanket exception for aborted messages. Its original
// native terminal evidence must remain intact after this exact input, with
// no intervening user input. Later cleanup attempts cannot replace that proof.
export function validateTerminalMessages(
  checkpoint: TerminalOutcome,
  input: TerminalInput,
  messages: readonly Message[],
) {
  readTerminalOutcome(checkpoint, input);
  const assistant = inputInterval(input, messages).find(
    (message) => message.id === checkpoint.assistantID,
  );
  if (
    assistant?.type !== "assistant" ||
    assistant.time.completed !== checkpoint.completed ||
    assistantFingerprint(assistant) !== checkpoint.assistantDigest
  )
    throw new Error("The recorded native terminal assistant changed or is unavailable");
  return checkpoint.outcome.state === "failed"
    ? { state: "failed" as const, error: checkpoint.outcome.error }
    : {
        state: "succeeded" as const,
        ...(checkpoint.outcome.summary !== undefined
          ? { summary: checkpoint.outcome.summary }
          : {}),
      };
}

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
  isReview: boolean;
}): Promise<void> {
  const { browser, client, turnID, ownerToken, isReview } = params;
  const browserGrant = await browser?.prepare(turnID, ownerToken);
  if (!browserGrant) return;
  await connectOpenCodeBrowser(client, browserGrant.runtimeEndpoint, browserGrant.runtimeBearer);
  if (!isReview)
    await connectOpenCodeSources(client, browserGrant.runtimeEndpoint, browserGrant.runtimeBearer);
}
