import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, lte, or, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { agentTurn, change, runtimeAttempt } from "#db/schema";
import { environmentManifest, environmentMetadata, environmentWrite } from "#domain/project";
import type { reviewExecutionArgumentsInput } from "#domain/review";
import type { EnvironmentSecrets } from "../../coding/environments/api";
import type { RuntimeHub } from "../../coding/runtime/api";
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
  projectID: string | null;
  environment: string | null;
  version: string | null;
  key: string | null;
  frozenID: string | null;
  currentKey: string | null;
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
      id: agentTurn.id,
      state: agentTurn.state,
      commit: query<string | null>`${agentTurn.meta}->>'committedSha'`,
      expectedParent: query<string>`coalesce(${agentTurn.meta}->>'parentSha', '')`,
      runtimeID: agentTurn.codingRuntimeAttemptId,
      completedAt: query<
        string | null
      >`coalesce(${agentTurn.meta}->>'committedAt', ${agentTurn.updatedAt}::text)`,
    })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, scope.changeID),
        query`(${agentTurn.meta}->>'committedSha') IS NOT NULL`,
        lte(agentTurn.createdAt, query`${completedAt}::timestamptz`),
      ),
    )
    .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
    .limit(33)
    .offset(offset);
  return {
    candidate: scope.commitSHA,
    commits: commits.slice(0, 32).map((item) => ({ ...item, source: "agent" as const })),
    nextOffset: commits.length > 32 ? offset + 32 : null,
    limits,
  };
}

const unavailableResult = (candidate: string, unavailable: string) => ({
  candidate,
  unavailable,
  limits,
});

function sameHexDigest(actual: string, expected: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(actual) || !/^[0-9a-f]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function sameEnvironmentManifest(
  bundle: Parameters<typeof environmentMetadata>[0],
  manifest: unknown,
): boolean {
  const expected = environmentManifest.safeParse(manifest);
  if (!expected.success) return false;
  const actual = environmentManifest.safeParse(environmentMetadata(bundle));
  if (!actual.success) return false;
  return JSON.stringify(actual.data) === JSON.stringify(expected.data);
}

async function resolveHiddenExecutionSecrets(
  roots: ExecutionRootRow[],
  secrets: EnvironmentSecrets | undefined,
  commitSHA: string,
  signingKey?: string,
): Promise<
  | { ok: true; hidden: string[] }
  | { ok: false; unavailable: { candidate: string; unavailable: string; limits: string } }
> {
  const hidden: string[] = [];
  for (const root of roots) {
    if (!root.frozenID) {
      return {
        ok: false,
        unavailable: unavailableResult(commitSHA, "Historical environment identity is unavailable"),
      };
    }
    if (!root.key) continue;
    const stored = await secrets?.read(root.key);
    let fingerprintMismatch = false;
    if (signingKey !== undefined && stored) {
      const version = Number(root.version);
      if (!Number.isInteger(version) || version < 1) {
        fingerprintMismatch = true;
      } else {
        try {
          const expectedFingerprint = createHmac("sha256", signingKey)
            .update(
              JSON.stringify(
                environmentWrite.parse({
                  commandID: stored.commandID,
                  version: version - 1,
                  variables: stored.bundle.variables,
                }),
              ),
            )
            .digest("hex");
          if (!sameHexDigest(stored.fingerprint, expectedFingerprint)) fingerprintMismatch = true;
        } catch {
          fingerprintMismatch = true;
        }
      }
    }
    if (
      !stored ||
      !/^[0-9a-f]{64}$/.test(stored.fingerprint) ||
      !root.projectID ||
      !root.environment ||
      !root.currentKey ||
      root.key !== `projects/${root.projectID}/${root.environment}/${stored.commandID}` ||
      fingerprintMismatch ||
      (root.currentKey === root.key && !sameEnvironmentManifest(stored.bundle, root.manifest))
    ) {
      return {
        ok: false,
        unavailable: unavailableResult(commitSHA, "Historical input redaction is unavailable"),
      };
    }
    hidden.push(...stored.bundle.variables.map((variable) => variable.value));
  }
  return { ok: true, hidden };
}

type ExecutionPageParams = {
  commitSHA: string;
  completedAt: string;
  input: ExecutionRead;
  session: string;
  totalSessions: number;
  projected: ReturnType<typeof projectExecutionActions>;
};

function buildExecutionPageResult(params: ExecutionPageParams) {
  const { commitSHA, completedAt, input, session, totalSessions, projected } = params;
  const base = {
    candidate: commitSHA,
    through: completedAt,
    sessionIndex: input.session,
    sessionID: session,
    totalSessions,
    actionsInPage: projected.actions.length,
    nextCursor: projected.nextCursor,
    unclassified: projected.unclassified,
    laterActions: projected.laterActions,
    limits,
  };
  if (input.section === "inventory") {
    const tools = new Map<string, number[]>();
    projected.actions.forEach((action, index) => {
      const indexes = tools.get(action.tool) ?? [];
      indexes.push(index);
      tools.set(action.tool, indexes);
    });
    const result = {
      ...base,
      tools: [...tools].map(([name, actions]) => ({ name, actions })),
      nextSession:
        projected.nextCursor === null && input.session + 1 < totalSessions
          ? input.session + 1
          : null,
    };
    if (Buffer.byteLength(JSON.stringify(result)) > 24_000)
      throw new Error(
        "Execution inventory exceeds the response limit. Inspect actions at this same session and cursor before advancing.",
      );
    return result;
  }
  if (input.action !== undefined && !projected.actions[input.action])
    throw new Error("Choose an action from this native page");
  if (input.offset > projected.actions.length)
    throw new Error("Action offset is outside this native page");
  const selected =
    input.action === undefined
      ? projected.actions.slice(input.offset, input.offset + 12)
      : projected.actions.slice(input.action, input.action + 1);
  const start = input.action === undefined ? 0 : input.inputOffset;
  const size = input.action === undefined ? 1_024 : 8_000;
  return {
    ...base,
    actions: selected.map((action) => ({
      ...action,
      ...executionInputChunk(action.input, start, size),
    })),
    nextOffset:
      input.action === undefined && input.offset + 12 < projected.actions.length
        ? input.offset + 12
        : null,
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
  signingKey?: string,
) {
  return async (scope: Scope, input: ExecutionRead) => {
    const [candidate] = await database.db
      .select({
        completedAt: query<string>`COALESCE(
          (SELECT coalesce(turn.meta->>'committedAt', turn.updated_at::text)
           FROM kabiro.agent_turn turn
           WHERE turn.change_id = ${change.id} AND turn.meta->>'committedSha' = ${scope.commitSHA}
           ORDER BY turn.created_at DESC, turn.id DESC LIMIT 1),
          ${change.meta}->>'committedAt',
          ${change.sessionUpdatedAt}::text,
          ${change.createdAt}::text
        )`,
        workspaceID: runtimeAttempt.workspaceId,
      })
      .from(change)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, scope.attemptID))
      .where(
        and(
          eq(change.id, scope.changeID),
          or(
            eq(change.headSha, scope.commitSHA),
            query`EXISTS(SELECT 1 FROM kabiro.agent_turn turn WHERE turn.change_id = ${change.id} AND turn.meta->>'committedSha' = ${scope.commitSHA})`,
          ),
        ),
      )
      .limit(1);
    if (!candidate) throw new Error("Exact candidate execution receipts are unavailable");
    if (input.section === "receipts") {
      return readCandidateExecutionReceipts(database, scope, candidate.completedAt, input.offset);
    }
    if (!hub || !candidate.workspaceID)
      return unavailableResult(scope.commitSHA, "Native action reader is unavailable");
    const roots = await database.client<ExecutionRootRow[]>`
      SELECT DISTINCT turn.coding_session_id AS "sessionID", original.workspace_id AS "workspaceID",
        original.project_id AS "projectID",
        original.meta#>>'{environmentIntent,environment}' AS environment,
        original.meta#>>'{environmentIntent,version}' AS version,
        original.meta#>>'{environmentIntent,secretKey}' AS key,
        CASE WHEN NULLIF(original.meta->'environmentIntent', 'null'::jsonb) IS NOT NULL THEN original.id::text END AS "frozenID",
        env.secret_key AS "currentKey",
        env.manifest AS manifest
      FROM kabiro.agent_turn turn
      LEFT JOIN kabiro.runtime_attempt original ON original.id=turn.coding_runtime_attempt_id
      LEFT JOIN kabiro.project_environment env
        ON env.project_id=original.project_id
        AND env.environment=(original.meta#>>'{environmentIntent,environment}')
      WHERE turn.change_id=${scope.changeID} AND turn.coding_prompt_id IS NOT NULL
        AND NOT (turn.authority ? 'review')
        AND turn.created_at<=${candidate.completedAt}::timestamptz ORDER BY turn.coding_session_id`;
    if (!roots.length || roots.some((root) => root.workspaceID !== candidate.workspaceID))
      return unavailableResult(
        scope.commitSHA,
        "Implementation history has an uninspectable Workspace identity",
      );
    const secretCheck = await resolveHiddenExecutionSecrets(
      roots,
      secrets,
      scope.commitSHA,
      signingKey,
    );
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
    return buildExecutionPageResult({
      commitSHA: scope.commitSHA,
      completedAt: candidate.completedAt,
      input,
      session,
      totalSessions: sessions.length,
      projected,
    });
  };
}
