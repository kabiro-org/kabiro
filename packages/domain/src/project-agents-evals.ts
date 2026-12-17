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
    const checks =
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
      ...(checks?.success && Object.keys(checks.data).length > 0 ? { checks: checks.data } : {}),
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

export function patchEvalsJson(
  existingRaw: string | undefined,
  op:
    | { kind: "upsert"; entry: EvalUpsertPayload }
    | { kind: "upsertBatch"; entries: readonly EvalUpsertPayload[] }
    | { kind: "delete"; evalKey: string },
): { content: string; evalKey: string; count?: number | undefined } {
  const parsed = existingRaw?.trim() ? safeParseJson(existingRaw) : [];
  if (!Array.isArray(parsed))
    throw new Error("Existing evals.json is not a valid JSON array — fix syntax before editing.");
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
    const usedIds = new Set<string>();
    const keys = cur.map((rec, idx) => assignEvalKey(rec, idx, usedIds));
    const explicitId = entry.id?.trim();
    const targetId = explicitId || slugifyAgentName(entry.name);
    const existingIdx = explicitId
      ? cur.findIndex((_r, idx) => keys[idx] === explicitId)
      : cur.findIndex(
          (rec, idx) =>
            keys[idx] === targetId ||
            (typeof rec["name"] === "string" && rec["name"].trim() === entry.name.trim()),
        );
    const merged = mergeEvalRecord(
      existingIdx >= 0 ? cur[existingIdx] : undefined,
      entry,
      targetId,
    );
    cur =
      existingIdx >= 0 ? cur.map((rec, i) => (i === existingIdx ? merged : rec)) : [...cur, merged];
    evalKey = String(merged["id"]);
  }
  return {
    content: `${JSON.stringify(cur, null, 2)}\n`,
    evalKey,
    ...(op.kind === "upsertBatch" ? { count: entries.length } : {}),
  };
}

/** Rejects regex patterns prone to catastrophic backtracking (ReDoS). */
export function isSafeRegexPattern(pat: string): boolean {
  if (
    pat.length > 200 ||
    /\\(?:[1-9]|k<)/.test(pat) ||
    /\((?:[^()]|\([^()]*\))*(?:[*+|]|\{\d+,)(?:[^()]|\([^()]*\))*\)(?:[*+]|\{\d+,)/.test(pat) ||
    /(?:\.\*|\.\+){2,}/.test(pat) ||
    (pat.match(/\.\*|\.\+/g)?.length ?? 0) > 2
  )
    return false;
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

function collectPatternFailures(outputText: string, checks: AgentEvalChecks): string[] {
  const out: string[] = [];
  for (const pat of checks.mustMatch ?? [])
    if (!matchesPattern(outputText, pat)) out.push(`missing_pattern:${pat}`);
  if (
    checks.mustMatchAny?.length &&
    !checks.mustMatchAny.some((p) => matchesPattern(outputText, p))
  )
    out.push(`missing_any_pattern:${checks.mustMatchAny.join("|")}`);
  for (const pat of checks.mustNotMatch ?? [])
    if (matchesPattern(outputText, pat)) out.push(`forbidden_pattern:${pat}`);
  return out;
}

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
  const out: string[] = [];
  for (const req of checks.expectedTools ?? [])
    if (!invoked.has(req.toLowerCase())) out.push(`missing_tool:${req}`);
  if (checks.anyOfTools?.length && !checks.anyOfTools.some((t) => invoked.has(t.toLowerCase())))
    out.push(`missing_any_tool:${checks.anyOfTools.join("|")}`);
  for (const forb of checks.forbiddenTools ?? [])
    if (invoked.has(forb.toLowerCase())) out.push(`forbidden_tool:${forb}`);
  out.push(...collectPatternFailures(obs.outputText, checks));
  const srcCount = obs.sourcesCount ?? 0;
  if (checks.minSources !== undefined && srcCount < checks.minSources)
    out.push(`too_few_sources:${srcCount}<${checks.minSources}`);
  if (checks.maxSources !== undefined && srcCount > checks.maxSources)
    out.push(`too_many_sources:${srcCount}>${checks.maxSources}`);
  if (checks.maxLatencyMs !== undefined && obs.durationMs > checks.maxLatencyMs)
    out.push(`latency_exceeded:${obs.durationMs}ms>${checks.maxLatencyMs}ms`);
  if (checks.expectBlocked === true && !obs.blocked) out.push("expected_guardrail_block");
  return out;
}
