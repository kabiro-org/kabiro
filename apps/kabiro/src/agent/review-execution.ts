import { createHash } from "node:crypto";
import { and, asc, desc, eq, lte, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { reviewExecutionArgumentsInput } from "#domain/conversation/candidate-review";
import type { createDatabase } from "#db/client";
import { changeCommitOperation, runtimeAttempt } from "#db/schema";
import { environmentManifest, environmentMetadata } from "#domain/project/environment";
import type { EnvironmentSecrets } from "../environments/api";
import type { RuntimeHub } from "../runtime/api";
import { createOpenCodeClient, listOpenCodeSessionTree } from "./opencode-adapter";

type Database = ReturnType<typeof createDatabase>;
type Scope = { id: string; changeID: string; commitSHA: string; attemptID: string };
export type ExecutionRead = z.output<typeof reviewExecutionArgumentsInput>;
const sensitiveName =
  /password|passwd|secret|token|authorization|cookie|credential|(?:^|_)pass(?:$|_)|(?:^|_)key(?:$|_)|private.?key|api.?key|subscription.?key|access.?key/i;
const limits =
  "Kabiro receipts and retained, runtime-owned native history, not an exhaustive external-network, tamper-proof or out-of-band write audit. Native outputs, reasoning and prompts are withheld. Redacted, missing or truncated inputs remain unknown. Receipts do not replace immutable-source or actual App checks.";

// Redact the complete value before pagination, including a secret crossing a
// returned chunk boundary. Do not copy native tool outputs or reasoning.
export function sanitizeExecutionInput(value: unknown, secrets: readonly string[]) {
  const protectedValues = [...new Set(secrets.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );
  let redacted = false;
  let omitted = false;
  let nodes = 0;
  const mask = () => {
    redacted = true;
    return "<REDACTED>";
  };
  const text = (input: string) => {
    let result = input;
    for (const secret of protectedValues)
      result = result
        .split("<REDACTED>")
        .map((part) => (part.includes(secret) ? part.split(secret).join(mask()) : part))
        .join("<REDACTED>");
    result = result
      .replace(
        /\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{10,})\b/g,
        mask,
      )
      .replace(/\b(?:Bearer|Basic)\s+[^\s"'\\]+/gi, mask)
      .replace(
        /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi,
        (_, prefix: string) => `${prefix}${mask()}@`,
      )
      .replace(
        /(["']?[A-Za-z0-9_-]*(?:password|passwd|secret|token|credential|api[_-]?key|subscription[_-]?key|authorization|cookie)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[^\s;,&]+)/gi,
        (_, prefix: string) => `${prefix}${mask()}`,
      );
    return result;
  };
  const visit = (item: unknown, depth: number): unknown => {
    if (depth > 12 || ++nodes > 10_000) {
      omitted = true;
      return "[oversized or nested input omitted]";
    }
    if (typeof item === "string") return text(item);
    if (item === null || typeof item === "boolean" || typeof item === "number") return item;
    if (Array.isArray(item)) return item.map((value) => visit(value, depth + 1));
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.entries(item).map(([key, value]) => [
          text(key),
          sensitiveName.test(key) ? mask() : visit(value, depth + 1),
        ]),
      );
    omitted = true;
    return "[unsupported input omitted]";
  };
  const result = JSON.stringify(visit(value, 0));
  return { text: result, redacted, omitted };
}

export function executionInputChunk(value: string, offset: number, size: number) {
  const bytes = Buffer.from(value);
  let start = Math.min(offset, bytes.length);
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  let end = Math.min(start + size, bytes.length);
  while (end > start && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return {
    input: bytes.subarray(start, end).toString(),
    inputStartsAt: start,
    inputTruncated: end < bytes.length,
    nextInputOffset: end < bytes.length ? end : null,
  };
}

type ProjectedExecutionAction = {
  messageID: string;
  partID: string;
  tool: string;
  state: string;
  inputSHA256: string;
  input: string;
  redacted: boolean;
  inputOmitted: boolean;
};

type ValidToolPart = {
  id: string;
  name: string;
  state: { input: unknown; status?: unknown };
  time?: { created?: unknown; completed?: unknown };
};

function isValidToolPart(part: unknown): part is ValidToolPart {
  if (!part || typeof part !== "object") return false;
  const candidate = part as Record<string, unknown>;
  if (typeof candidate["name"] !== "string" || typeof candidate["id"] !== "string") return false;
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(candidate["name"])) return false;
  const state = candidate["state"];
  return Boolean(state && typeof state === "object" && "input" in state);
}

function classifyToolPartTime(
  part: ValidToolPart,
  through: number,
): "ok" | "unclassified" | "later" {
  if (!Number.isFinite(through)) return "ok";
  const time = part.time;
  if (
    !time ||
    typeof time.created !== "number" ||
    typeof time.completed !== "number" ||
    !Number.isFinite(time.created) ||
    !Number.isFinite(time.completed)
  ) {
    return "unclassified";
  }
  return time.created > through || time.completed > through ? "later" : "ok";
}

function projectToolInputValue(name: string, input: unknown, expandPatch: boolean) {
  if (/(?:^|_)browser_(?:fill|type)$/.test(name)) {
    return { value: { typedValueWithheld: true }, typedInput: true };
  }
  if (name === "patch" && !expandPatch) {
    const patchText =
      input && typeof input === "object" && "patchText" in input
        ? (input as { patchText?: unknown }).patchText
        : undefined;
    return {
      value: {
        paths:
          typeof patchText === "string"
            ? [...patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(
                (match) => match[1],
              )
            : [],
        bodyWithheld: true,
        bodyAvailable: true,
      },
      typedInput: false,
    };
  }
  return { value: input, typedInput: false };
}

function buildProjectedAction(
  messageID: string,
  part: ValidToolPart,
  secrets: readonly string[],
  expandPatch: boolean,
): ProjectedExecutionAction {
  const input = part.state.input ?? null;
  // Keep the index compact. A selected recorded patch can also identify an
  // executed temporary helper absent from Git; redact its complete input
  // before byte pagination, just like recorded shell/write inputs.
  const { value, typedInput } = projectToolInputValue(part.name, input, expandPatch);
  const safe = sanitizeExecutionInput(value, secrets);
  const status = part.state.status;
  return {
    messageID,
    partID: part.id,
    tool: part.name,
    state:
      typeof status === "string" && ["completed", "error", "running", "pending"].includes(status)
        ? status
        : "unknown",
    inputSHA256: createHash("sha256").update(safe.text).digest("hex"),
    input: safe.text,
    redacted: safe.redacted,
    inputOmitted: safe.omitted || typedInput,
  };
}

function collectAssistantMessageActions(
  messageID: string,
  content: unknown[],
  secrets: readonly string[],
  through: number,
  expandedAction: number | undefined,
  state: { actions: ProjectedExecutionAction[]; unclassified: number; laterActions: number },
) {
  for (const part of content) {
    if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "tool") continue;
    if (!isValidToolPart(part)) {
      state.unclassified++;
      continue;
    }
    const timing = classifyToolPartTime(part, through);
    if (timing === "unclassified") {
      state.unclassified++;
      continue;
    }
    if (timing === "later") {
      state.laterActions++;
      continue;
    }
    state.actions.push(
      buildProjectedAction(messageID, part, secrets, state.actions.length === expandedAction),
    );
  }
}

export function projectExecutionActions(
  page: unknown,
  secrets: readonly string[],
  through = Number.POSITIVE_INFINITY,
  expandedAction?: number,
) {
  if (!page || typeof page !== "object" || !("data" in page) || !Array.isArray(page.data))
    throw new Error("Native action history is unavailable");
  const state = {
    actions: [] as ProjectedExecutionAction[],
    unclassified: 0,
    laterActions: 0,
  };
  for (const message of page.data) {
    if (!message || typeof message !== "object" || message.type !== "assistant") continue;
    if (typeof message.id !== "string" || !Array.isArray(message.content)) {
      state.unclassified++;
      continue;
    }
    collectAssistantMessageActions(
      message.id,
      message.content,
      secrets,
      through,
      expandedAction,
      state,
    );
  }
  const cursor = "cursor" in page ? page.cursor : null;
  return {
    actions: state.actions,
    unclassified: state.unclassified,
    laterActions: state.laterActions,
    nextCursor:
      cursor && typeof cursor === "object" && "next" in cursor && typeof cursor.next === "string"
        ? cursor.next
        : null,
  };
}

type ExecutionRootRow = {
  sessionID: string;
  workspaceID: string | null;
  key: string | null;
  frozenID: string | null;
  fingerprint: string | null;
  commandID: string | null;
  manifest: unknown;
};

async function readCandidateExecutionReceipts(
  database: Database,
  scope: Scope,
  completedAt: string,
  offset: number,
) {
  const commits = await database.db
    .select({
      id: changeCommitOperation.id,
      sequence: changeCommitOperation.sequence,
      state: changeCommitOperation.state,
      commit: changeCommitOperation.commitSha,
      expectedParent: changeCommitOperation.expectedParentSha,
      observedRemote: changeCommitOperation.observedRemoteSha,
      runtimeID: changeCommitOperation.runtimeAttemptId,
      source: changeCommitOperation.source,
      completedAt: query<string | null>`${changeCommitOperation.completedAt}::text`,
    })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, scope.changeID),
        lte(changeCommitOperation.createdAt, query`${completedAt}::timestamptz`),
      ),
    )
    .orderBy(asc(changeCommitOperation.sequence))
    .limit(33)
    .offset(offset);
  return {
    candidate: scope.commitSHA,
    commits: commits.slice(0, 32),
    nextOffset: commits.length > 32 ? offset + 32 : null,
    limits,
  };
}

async function resolveHiddenExecutionSecrets(
  roots: ExecutionRootRow[],
  secrets: EnvironmentSecrets | undefined,
  commitSHA: string,
): Promise<
  | { ok: true; hidden: string[] }
  | { ok: false; unavailable: { candidate: string; unavailable: string; limits: string } }
> {
  const hidden: string[] = [];
  for (const key of roots) {
    if (!key.frozenID)
      return {
        ok: false,
        unavailable: {
          candidate: commitSHA,
          unavailable: "Historical environment identity is unavailable",
          limits,
        },
      };
    if (!key.key) continue;
    const stored = await secrets?.read(key.key);
    if (
      !stored ||
      stored.commandID !== key.commandID ||
      stored.fingerprint !== key.fingerprint ||
      JSON.stringify(environmentManifest.parse(environmentMetadata(stored.bundle))) !==
        JSON.stringify(environmentManifest.parse(key.manifest))
    )
      return {
        ok: false,
        unavailable: {
          candidate: commitSHA,
          unavailable: "Historical input redaction is unavailable",
          limits,
        },
      };
    hidden.push(...stored.bundle.variables.map((variable) => variable.value));
  }
  return { ok: true, hidden };
}

function buildExecutionInventoryResult(params: {
  commitSHA: string;
  completedAt: string;
  input: ExecutionRead;
  session: string;
  totalSessions: number;
  projected: ReturnType<typeof projectExecutionActions>;
}) {
  const { commitSHA, completedAt, input, session, totalSessions, projected } = params;
  const tools = new Map<string, number[]>();
  projected.actions.forEach((action, index) => {
    const indexes = tools.get(action.tool) ?? [];
    indexes.push(index);
    tools.set(action.tool, indexes);
  });
  const result = {
    candidate: commitSHA,
    through: completedAt,
    sessionIndex: input.session,
    sessionID: session,
    totalSessions,
    tools: [...tools].map(([name, actions]) => ({ name, actions })),
    actionsInPage: projected.actions.length,
    nextCursor: projected.nextCursor,
    nextSession:
      projected.nextCursor === null && input.session + 1 < totalSessions ? input.session + 1 : null,
    unclassified: projected.unclassified,
    laterActions: projected.laterActions,
    limits,
  };
  if (Buffer.byteLength(JSON.stringify(result)) > 24_000)
    throw new Error(
      "Execution inventory exceeds the response limit. Inspect actions at this same session and cursor before advancing.",
    );
  return result;
}

function buildExecutionActionsResult(params: {
  commitSHA: string;
  completedAt: string;
  input: ExecutionRead;
  session: string;
  totalSessions: number;
  projected: ReturnType<typeof projectExecutionActions>;
}) {
  const { commitSHA, completedAt, input, session, totalSessions, projected } = params;
  if (input.action !== undefined && !projected.actions[input.action])
    throw new Error("Choose an action from this native page");
  if (input.offset > projected.actions.length)
    throw new Error("Action offset is outside this native page");
  const selected =
    input.action === undefined
      ? projected.actions.slice(input.offset, input.offset + 12)
      : projected.actions.slice(input.action, input.action + 1);
  return {
    candidate: commitSHA,
    through: completedAt,
    sessionIndex: input.session,
    sessionID: session,
    totalSessions,
    actions: selected.map((action) => {
      const start = input.action === undefined ? 0 : input.inputOffset;
      const size = input.action === undefined ? 1_024 : 8_000;
      return {
        ...action,
        ...executionInputChunk(action.input, start, size),
      };
    }),
    actionsInPage: projected.actions.length,
    nextOffset:
      input.action === undefined && input.offset + 12 < projected.actions.length
        ? input.offset + 12
        : null,
    nextCursor: projected.nextCursor,
    unclassified: projected.unclassified,
    laterActions: projected.laterActions,
    limits,
  };
}

async function collectImplementationSessions(
  client: ReturnType<typeof createOpenCodeClient>,
  roots: ExecutionRootRow[],
) {
  const sessions: string[] = [];
  for (const root of new Set(roots.map((root) => root.sessionID))) {
    for (const sessionID of await listOpenCodeSessionTree(client, root)) {
      if (!sessions.includes(sessionID)) sessions.push(sessionID);
    }
  }
  return sessions;
}

export function createReviewExecutionReader(
  database: Database,
  hub?: Pick<RuntimeHub, "request">,
  secrets?: EnvironmentSecrets,
) {
  return async (scope: Scope, input: ExecutionRead) => {
    const [candidate] = await database.db
      .select({
        completedAt: query<string>`${changeCommitOperation.completedAt}::text`,
        workspaceID: runtimeAttempt.workspaceId,
      })
      .from(changeCommitOperation)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, scope.attemptID))
      .where(
        and(
          eq(changeCommitOperation.changeId, scope.changeID),
          eq(changeCommitOperation.commitSha, scope.commitSHA),
          eq(changeCommitOperation.state, "succeeded"),
        ),
      )
      .orderBy(desc(changeCommitOperation.sequence))
      .limit(1);
    if (!candidate) throw new Error("Exact candidate execution receipts are unavailable");
    if (input.section === "receipts") {
      return readCandidateExecutionReceipts(database, scope, candidate.completedAt, input.offset);
    }
    if (!hub || !candidate.workspaceID)
      return {
        candidate: scope.commitSHA,
        unavailable: "Native action reader is unavailable",
        limits,
      };
    const roots = await database.client<ExecutionRootRow[]>`
      SELECT DISTINCT intent.session_id AS "sessionID",original.workspace_id AS "workspaceID",
        environment.payload->>'secretKey' AS key,environment.scope_id AS "frozenID",
        write.payload->>'fingerprint' AS fingerprint,write.id AS "commandID",write.payload->'manifest' AS manifest
      FROM kabiro.change_agent_turn_intent intent
      JOIN kabiro.agent_turn turn ON turn.id=intent.turn_id
      LEFT JOIN kabiro.runtime_attempt original ON original.id=intent.runtime_attempt_id
      LEFT JOIN kabiro.operation environment ON environment.kind='runtime.environment_intent'
        AND environment.scope_type='runtime_attempt'
        AND environment.idempotency_key='runtime.environment_intent:' || intent.runtime_attempt_id::text
      LEFT JOIN kabiro.operation write ON write.kind='environments.write'
        AND write.idempotency_key='environments.write:' || (environment.payload->>'secretKey')
        AND write.state='committed'
      WHERE intent.change_id=${scope.changeID} AND NOT (turn.authority ? 'review')
        AND turn.created_at<=${candidate.completedAt}::timestamptz ORDER BY intent.session_id`;
    if (!roots.length || roots.some((root) => root.workspaceID !== candidate.workspaceID))
      return {
        candidate: scope.commitSHA,
        unavailable: "Implementation history has an uninspectable Workspace identity",
        limits,
      };
    const secretCheck = await resolveHiddenExecutionSecrets(roots, secrets, scope.commitSHA);
    if (!secretCheck.ok) return secretCheck.unavailable;
    const client = createOpenCodeClient((request, path) =>
      hub.request(scope.attemptID, "agent", request, path),
    );
    const sessions = await collectImplementationSessions(client, roots);
    const session = sessions[input.session];
    if (!session) throw new Error("Choose a recorded implementation Session index");
    const page = await client.message.list(
      {
        sessionID: session,
        limit: 20,
        ...(input.cursor ? { cursor: input.cursor } : { order: "asc" as const }),
      },
      { signal: AbortSignal.timeout(5_000) },
    );
    const through = Date.parse(candidate.completedAt);
    if (!Number.isFinite(through)) throw new Error("Candidate execution time is unavailable");
    const projected = projectExecutionActions(page, secretCheck.hidden, through, input.action);
    const responseParams = {
      commitSHA: scope.commitSHA,
      completedAt: candidate.completedAt,
      input,
      session,
      totalSessions: sessions.length,
      projected,
    };
    return input.section === "inventory"
      ? buildExecutionInventoryResult(responseParams)
      : buildExecutionActionsResult(responseParams);
  };
}
