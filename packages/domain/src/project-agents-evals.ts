import {
  type AgentEvalCase,
  type AgentEvalChecks,
  agentEvalChecksSchema,
  slugifyAgentName,
} from "./project-agents";

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Shared deterministic eval key assignment matching `parseEvalList` and `patchEvalsJson`. */
function assignEvalKey(rec: Record<string, unknown>, index: number, usedIds: Set<string>): string {
  const rawId = typeof rec["id"] === "string" ? rec["id"].trim() : "";
  const rawName = typeof rec["name"] === "string" ? rec["name"].trim() : "";
  let id = rawId || (rawName ? slugifyAgentName(rawName) : "") || `eval-${index + 1}`;
  while (usedIds.has(id)) id = `${id}-${index + 1}`;
  usedIds.add(id);
  return id;
}

function parseEvalEntry(item: unknown, index: number, usedIds: Set<string>): AgentEvalCase | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  if (
    typeof rec["name"] !== "string" ||
    typeof rec["prompt"] !== "string" ||
    typeof rec["expected"] !== "string"
  ) {
    return null;
  }
  const id = assignEvalKey(rec, index, usedIds);
  const category =
    typeof rec["category"] === "string" && rec["category"].trim()
      ? rec["category"].trim()
      : undefined;
  const followUps = Array.isArray(rec["followUps"])
    ? rec["followUps"].filter((f): f is string => typeof f === "string" && f.trim().length > 0)
    : undefined;
  const parsedChecks =
    rec["checks"] && typeof rec["checks"] === "object"
      ? agentEvalChecksSchema.safeParse(rec["checks"])
      : undefined;

  return {
    id,
    ...(category ? { category } : {}),
    name: rec["name"].trim(),
    prompt: rec["prompt"].trim(),
    ...(followUps?.length ? { followUps } : {}),
    expected: rec["expected"].trim(),
    ...(parsedChecks?.success && Object.keys(parsedChecks.data).length > 0
      ? { checks: parsedChecks.data }
      : {}),
  };
}

/** Losslessly parses `evals.json`, preserving `id`, `category`, `followUps`, and `checks`. */
export function parseEvalList(raw: string): AgentEvalCase[] {
  const parsed = safeParseJson(raw);
  if (!Array.isArray(parsed)) return [];
  const usedIds = new Set<string>();
  return parsed
    .map((item, idx) => parseEvalEntry(item, idx, usedIds))
    .filter((entry): entry is AgentEvalCase => entry !== null);
}

type EvalUpsertPayload = {
  id?: string | undefined;
  category?: string | undefined;
  name: string;
  prompt: string;
  followUps?: string[] | undefined;
  expected: string;
  checks?: AgentEvalChecks | undefined;
};

function mergeEvalRecord(
  existing: Record<string, unknown> | undefined,
  entry: EvalUpsertPayload,
  targetId: string,
): Record<string, unknown> {
  const existingChecks =
    existing?.["checks"] && typeof existing["checks"] === "object"
      ? (existing["checks"] as Record<string, unknown>)
      : {};
  return {
    ...(existing ?? {}),
    id: typeof existing?.["id"] === "string" ? existing["id"] : targetId,
    ...(entry.category?.trim() ? { category: entry.category.trim() } : {}),
    name: entry.name.trim(),
    prompt: entry.prompt.trim(),
    ...(entry.followUps?.length ? { followUps: entry.followUps } : {}),
    expected: entry.expected.trim(),
    ...(entry.checks && Object.keys(entry.checks).length > 0
      ? { checks: { ...existingChecks, ...entry.checks } }
      : {}),
  };
}

function parseExistingEvalArray(existingRaw: string | undefined): Array<Record<string, unknown>> {
  if (!existingRaw?.trim()) return [];
  const parsed = safeParseJson(existingRaw);
  if (!Array.isArray(parsed)) {
    throw new Error("Existing evals.json is not a valid JSON array — fix syntax before editing.");
  }
  return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
}

function upsertOneIntoList(
  items: Array<Record<string, unknown>>,
  entry: EvalUpsertPayload,
): { next: Array<Record<string, unknown>>; evalKey: string } {
  const usedIds = new Set<string>();
  const keys = items.map((rec, idx) => assignEvalKey(rec, idx, usedIds));
  const targetId = entry.id?.trim() || slugifyAgentName(entry.name);
  const existingIdx = items.findIndex(
    (rec, idx) =>
      keys[idx] === targetId ||
      (typeof rec["name"] === "string" && rec["name"].trim() === entry.name.trim()),
  );
  const merged = mergeEvalRecord(
    existingIdx >= 0 ? items[existingIdx] : undefined,
    entry,
    targetId,
  );
  const next =
    existingIdx >= 0
      ? items.map((rec, i) => (i === existingIdx ? merged : rec))
      : [...items, merged];
  return { next, evalKey: String(merged["id"]) };
}

/**
 * Non-destructively patches an `evals.json` file: every untouched entry and any
 * project-specific custom fields (like `initialChecks`, `turnChecks`, `expectedCardKinds`)
 * are preserved byte-for-field without stripping. Throws on invalid existing JSON.
 */
export function patchEvalsJson(
  existingRaw: string | undefined,
  op:
    | { kind: "upsert"; entry: EvalUpsertPayload }
    | { kind: "upsertBatch"; entries: readonly EvalUpsertPayload[] }
    | { kind: "delete"; evalKey: string },
): { content: string; evalKey: string; count?: number | undefined } {
  const items = parseExistingEvalArray(existingRaw);

  if (op.kind === "delete") {
    const usedIds = new Set<string>();
    const next = items.filter((rec, idx) => assignEvalKey(rec, idx, usedIds) !== op.evalKey);
    return { content: `${JSON.stringify(next, null, 2)}\n`, evalKey: op.evalKey };
  }

  if (op.kind === "upsertBatch") {
    let cur = items;
    let lastKey = "";
    for (const entry of op.entries) {
      const res = upsertOneIntoList(cur, entry);
      cur = res.next;
      lastKey = res.evalKey;
    }
    return {
      content: `${JSON.stringify(cur, null, 2)}\n`,
      evalKey: lastKey,
      count: op.entries.length,
    };
  }

  const res = upsertOneIntoList(items, op.entry);
  return { content: `${JSON.stringify(res.next, null, 2)}\n`, evalKey: res.evalKey };
}

/** Rejects nested quantifiers / backreferences that could cause catastrophic regex backtracking. */
function isSafeRegexPattern(pat: string): boolean {
  if (pat.length > 200) return false;
  if (/\\\d/.test(pat)) return false;
  // Detect repeated groups containing quantifiers, e.g. (a+)+, (a|aa)+, (.*a){2,}
  if (/\([^)]*[+*?{][^)]*\)\s*[+*{]/.test(pat)) return false;
  return true;
}

function matchesPattern(text: string, pat: string): boolean {
  const bounded = text.slice(0, 16_000);
  if (!isSafeRegexPattern(pat)) return bounded.toLowerCase().includes(pat.toLowerCase());
  try {
    return new RegExp(pat, "i").test(bounded);
  } catch {
    return bounded.toLowerCase().includes(pat.toLowerCase());
  }
}

function checkToolsAssertion(invoked: ReadonlySet<string>, checks: AgentEvalChecks): string[] {
  const failures: string[] = [];
  for (const req of checks.expectedTools ?? []) {
    if (!invoked.has(req.toLowerCase())) failures.push(`missing_tool:${req}`);
  }
  if (checks.anyOfTools?.length && !checks.anyOfTools.some((t) => invoked.has(t.toLowerCase()))) {
    failures.push(`missing_any_tool:${checks.anyOfTools.join("|")}`);
  }
  for (const forb of checks.forbiddenTools ?? []) {
    if (invoked.has(forb.toLowerCase())) failures.push(`forbidden_tool:${forb}`);
  }
  return failures;
}

function checkPatternAssertions(outputText: string, checks: AgentEvalChecks): string[] {
  const failures: string[] = [];
  for (const pat of checks.mustMatch ?? []) {
    if (!matchesPattern(outputText, pat)) failures.push(`missing_pattern:${pat}`);
  }
  if (
    checks.mustMatchAny?.length &&
    !checks.mustMatchAny.some((pat) => matchesPattern(outputText, pat))
  ) {
    failures.push(`missing_any_pattern:${checks.mustMatchAny.join("|")}`);
  }
  for (const pat of checks.mustNotMatch ?? []) {
    if (matchesPattern(outputText, pat)) failures.push(`forbidden_pattern:${pat}`);
  }
  return failures;
}

/** Pure deterministic eval check evaluator (runs alongside LLM-as-a-Judge & repo scorers). */
export function evaluateDeterministicChecks(
  obs: {
    outputText: string;
    tools: readonly string[];
    sourcesCount?: number | undefined;
    durationMs: number;
    blocked?: boolean | undefined;
  },
  checks: AgentEvalChecks | undefined,
): string[] {
  if (!checks) return [];
  const invoked = new Set(obs.tools.map((t) => t.toLowerCase()));
  const failures = [
    ...checkToolsAssertion(invoked, checks),
    ...checkPatternAssertions(obs.outputText, checks),
  ];
  const srcCount = obs.sourcesCount ?? 0;
  if (checks.minSources !== undefined && srcCount < checks.minSources) {
    failures.push(`too_few_sources:${srcCount}<${checks.minSources}`);
  }
  if (checks.maxSources !== undefined && srcCount > checks.maxSources) {
    failures.push(`too_many_sources:${srcCount}>${checks.maxSources}`);
  }
  if (checks.maxLatencyMs !== undefined && obs.durationMs > checks.maxLatencyMs) {
    failures.push(`latency_exceeded:${obs.durationMs}ms>${checks.maxLatencyMs}ms`);
  }
  if (checks.expectBlocked === true && !obs.blocked) failures.push("expected_guardrail_block");
  return failures;
}
