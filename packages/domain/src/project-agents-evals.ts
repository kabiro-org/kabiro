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

function assignEvalKey(rec: Record<string, unknown>, index: number, usedIds: Set<string>): string {
  const rawId = typeof rec["id"] === "string" ? rec["id"].trim() : "";
  const rawName = typeof rec["name"] === "string" ? rec["name"].trim() : "";
  let id = rawId || (rawName ? slugifyAgentName(rawName) : "") || `eval-${index + 1}`;
  while (usedIds.has(id)) id = `${id}-${index + 1}`;
  usedIds.add(id);
  return id;
}

/** Losslessly parses `evals.json`, preserving `id`, `category`, `followUps`, and `checks`. */
export function parseEvalList(raw: string): AgentEvalCase[] {
  const parsed = safeParseJson(raw);
  if (!Array.isArray(parsed)) return [];
  const usedIds = new Set<string>();
  const out: AgentEvalCase[] = [];
  for (let idx = 0; idx < parsed.length; idx += 1) {
    const item = parsed[idx];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec["name"] !== "string" ||
      typeof rec["prompt"] !== "string" ||
      typeof rec["expected"] !== "string"
    )
      continue;
    const category = typeof rec["category"] === "string" ? rec["category"].trim() : "";
    const followUps = Array.isArray(rec["followUps"])
      ? rec["followUps"].filter((f): f is string => typeof f === "string" && f.trim().length > 0)
      : [];
    const parsedChecks =
      rec["checks"] && typeof rec["checks"] === "object"
        ? agentEvalChecksSchema.safeParse(rec["checks"])
        : undefined;
    out.push({
      id: assignEvalKey(rec, idx, usedIds),
      ...(category ? { category } : {}),
      name: rec["name"].trim(),
      prompt: rec["prompt"].trim(),
      ...(followUps.length ? { followUps } : {}),
      expected: rec["expected"].trim(),
      ...(parsedChecks?.success && Object.keys(parsedChecks.data).length > 0
        ? { checks: parsedChecks.data }
        : {}),
    });
  }
  return out;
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
  const next: Record<string, unknown> = {
    ...(existing ?? {}),
    id: typeof existing?.["id"] === "string" ? existing["id"] : targetId,
    name: entry.name.trim(),
    prompt: entry.prompt.trim(),
    expected: entry.expected.trim(),
  };
  if ("category" in entry) {
    const c = entry.category?.trim();
    if (c) next["category"] = c;
    else delete next["category"];
  }
  if ("followUps" in entry) {
    const cleaned = (entry.followUps ?? []).map((f) => f.trim()).filter(Boolean);
    if (cleaned.length) next["followUps"] = cleaned;
    else delete next["followUps"];
  }
  if ("checks" in entry) {
    if (entry.checks && Object.keys(entry.checks).length > 0) {
      const prev =
        existing?.["checks"] && typeof existing["checks"] === "object"
          ? (existing["checks"] as Record<string, unknown>)
          : {};
      next["checks"] = { ...prev, ...entry.checks };
    } else delete next["checks"];
  }
  return next;
}

function upsertOneIntoList(
  items: Array<Record<string, unknown>>,
  entry: EvalUpsertPayload,
): { next: Array<Record<string, unknown>>; evalKey: string } {
  const usedIds = new Set<string>();
  const keys = items.map((rec, idx) => assignEvalKey(rec, idx, usedIds));
  const explicitId = entry.id?.trim();
  const targetId = explicitId || slugifyAgentName(entry.name);
  const existingIdx = explicitId
    ? items.findIndex((_r, idx) => keys[idx] === explicitId)
    : items.findIndex(
        (rec, idx) =>
          keys[idx] === targetId ||
          (typeof rec["name"] === "string" && rec["name"].trim() === entry.name.trim()),
      );
  const merged = mergeEvalRecord(
    existingIdx >= 0 ? items[existingIdx] : undefined,
    entry,
    targetId,
  );
  return {
    next:
      existingIdx >= 0
        ? items.map((rec, i) => (i === existingIdx ? merged : rec))
        : [...items, merged],
    evalKey: String(merged["id"]),
  };
}

/** Non-destructively patches `evals.json`, preserving untouched entries and custom fields. */
export function patchEvalsJson(
  existingRaw: string | undefined,
  op:
    | { kind: "upsert"; entry: EvalUpsertPayload }
    | { kind: "upsertBatch"; entries: readonly EvalUpsertPayload[] }
    | { kind: "delete"; evalKey: string },
): { content: string; evalKey: string; count?: number | undefined } {
  const parsed = existingRaw?.trim() ? safeParseJson(existingRaw) : [];
  if (!Array.isArray(parsed)) {
    throw new Error("Existing evals.json is not a valid JSON array — fix syntax before editing.");
  }
  const items = parsed.filter((x): x is Record<string, unknown> =>
    Boolean(x && typeof x === "object"),
  );
  if (op.kind === "delete") {
    const usedIds = new Set<string>();
    const next = items.filter((rec, idx) => assignEvalKey(rec, idx, usedIds) !== op.evalKey);
    return { content: `${JSON.stringify(next, null, 2)}\n`, evalKey: op.evalKey };
  }
  const entries = op.kind === "upsertBatch" ? op.entries : [op.entry];
  let cur = items;
  let evalKey = "";
  for (const entry of entries) {
    const res = upsertOneIntoList(cur, entry);
    cur = res.next;
    evalKey = res.evalKey;
  }
  return {
    content: `${JSON.stringify(cur, null, 2)}\n`,
    evalKey,
    ...(op.kind === "upsertBatch" ? { count: entries.length } : {}),
  };
}

/** Rejects regex patterns prone to catastrophic backtracking (ReDoS). */
export function isSafeRegexPattern(pat: string): boolean {
  if (pat.length > 200) return false;
  // Reject backreferences, nested quantifiers on groups with quantifiers/alternation, and >=3 wildcard repeats.
  if (/\\(?:[1-9]|k<)/.test(pat)) return false;
  if (/\((?:[^()]|\([^()]*\))*(?:[*+|]|\{\d+,)(?:[^()]|\([^()]*\))*\)(?:[*+]|\{\d+,)/.test(pat))
    return false;
  if (/(?:\.\*|\.\+){2,}/.test(pat) || (pat.match(/\.\*|\.\+/g)?.length ?? 0) > 2) return false;
  try {
    new RegExp(pat, "i");
    return true;
  } catch {
    return false;
  }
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

function collectToolAndPatternFailures(
  outputText: string,
  tools: readonly string[],
  checks: AgentEvalChecks,
): string[] {
  const invoked = new Set(tools.map((t) => t.toLowerCase()));
  const out: string[] = [];
  for (const req of checks.expectedTools ?? [])
    if (!invoked.has(req.toLowerCase())) out.push(`missing_tool:${req}`);
  if (checks.anyOfTools?.length && !checks.anyOfTools.some((t) => invoked.has(t.toLowerCase())))
    out.push(`missing_any_tool:${checks.anyOfTools.join("|")}`);
  for (const forb of checks.forbiddenTools ?? [])
    if (invoked.has(forb.toLowerCase())) out.push(`forbidden_tool:${forb}`);
  for (const pat of checks.mustMatch ?? [])
    if (!matchesPattern(outputText, pat)) out.push(`missing_pattern:${pat}`);
  if (
    checks.mustMatchAny?.length &&
    !checks.mustMatchAny.some((pat) => matchesPattern(outputText, pat))
  )
    out.push(`missing_any_pattern:${checks.mustMatchAny.join("|")}`);
  for (const pat of checks.mustNotMatch ?? [])
    if (matchesPattern(outputText, pat)) out.push(`forbidden_pattern:${pat}`);
  return out;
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
  const failures = collectToolAndPatternFailures(obs.outputText, obs.tools, checks);
  const srcCount = obs.sourcesCount ?? 0;
  if (checks.minSources !== undefined && srcCount < checks.minSources)
    failures.push(`too_few_sources:${srcCount}<${checks.minSources}`);
  if (checks.maxSources !== undefined && srcCount > checks.maxSources)
    failures.push(`too_many_sources:${srcCount}>${checks.maxSources}`);
  if (checks.maxLatencyMs !== undefined && obs.durationMs > checks.maxLatencyMs)
    failures.push(`latency_exceeded:${obs.durationMs}ms>${checks.maxLatencyMs}ms`);
  if (checks.expectBlocked === true && !obs.blocked) failures.push("expected_guardrail_block");
  return failures;
}
