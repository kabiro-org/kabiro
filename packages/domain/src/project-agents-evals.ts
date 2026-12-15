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

type GroupFrame = {
  hasQuant: boolean;
  hasAlt: boolean;
  lookaround: boolean;
  wildcards: number;
  prevUnbounded: string | null;
};

function readQuantifier(pat: string, start: number) {
  const ch = pat[start];
  let q: { min: number; max: number } | null = null;
  let next = start + 1;
  if (ch === "*") q = { min: 0, max: Infinity };
  else if (ch === "+") q = { min: 1, max: Infinity };
  else if (ch === "?") q = { min: 0, max: 1 };
  else if (ch === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pat.slice(start));
    if (m) {
      q = {
        min: Number(m[1]),
        max: m[2] === undefined ? Number(m[1]) : m[2] === "" ? Infinity : Number(m[2]),
      };
      next = start + m[0].length;
    }
  }
  if (!q) return null;
  return { q, next: pat[next] === "?" ? next + 1 : next };
}

function atomsMayOverlap(a: string, b: string): boolean {
  if (a === "." || b === "." || a === b || (a.startsWith("[") && b.startsWith("["))) return true;
  if (a.startsWith("[") || b.startsWith("[")) return (a.startsWith("[") ? b : a) !== "\\s";
  const word = (x: string) => x === "\\w" || x === "\\d" || /^[a-z0-9_]$/i.test(x);
  if ((a === "\\w" && word(b)) || (b === "\\w" && word(a))) return true;
  if ((a === "\\d" && /^\d$/.test(b)) || (b === "\\d" && /^\d$/.test(a))) return true;
  return a === "\\S" || b === "\\S" || a === "\\D" || b === "\\D" || a === "\\W" || b === "\\W";
}

function applyQuantifier(
  frame: GroupFrame,
  atom: string,
  wildcard: boolean,
  q: { min: number; max: number } | null,
  state: { total: number },
): boolean {
  if (!q) {
    frame.prevUnbounded = null;
    return true;
  }
  if (++state.total > 16 || q.min > 50 || (Number.isFinite(q.max) && (q.max > 50 || q.max < q.min)))
    return false;
  frame.hasQuant = true;
  if (q.max === Infinity) {
    if (frame.prevUnbounded !== null && atomsMayOverlap(frame.prevUnbounded, atom)) return false;
    frame.prevUnbounded = atom;
    if (wildcard && ++frame.wildcards > 2) return false;
  } else frame.prevUnbounded = null;
  return true;
}

function openGroup(pat: string, i: number, stack: GroupFrame[]): number {
  if (stack.length > 6) return -1;
  let next = i + 1;
  let lookaround = false;
  if (pat[next] === "?") {
    if (pat.startsWith("?:", next)) next += 2;
    else if (pat.startsWith("?=", next) || pat.startsWith("?!", next)) {
      lookaround = true;
      next += 2;
    } else if (pat.startsWith("?<=", next) || pat.startsWith("?<!", next)) {
      lookaround = true;
      next += 3;
    } else if (pat.startsWith("?<", next)) {
      const end = pat.indexOf(">", next + 2);
      if (end === -1) return -1;
      next = end + 1;
    }
  }
  stack.push({ hasQuant: false, hasAlt: false, lookaround, wildcards: 0, prevUnbounded: null });
  return next;
}

function closeGroup(pat: string, i: number, stack: GroupFrame[], state: { total: number }): number {
  if (stack.length <= 1) return -1;
  const closed = stack.pop();
  const parent = stack.at(-1);
  if (!closed || !parent) return -1;
  const qRes = readQuantifier(pat, i + 1);
  if (!qRes) {
    if (closed.hasQuant) parent.hasQuant = true;
    if (closed.hasAlt) parent.hasAlt = true;
    parent.prevUnbounded = null;
    return i + 1;
  }
  if (closed.lookaround || (qRes.q.max > 1 && (closed.hasQuant || closed.hasAlt))) return -1;
  return applyQuantifier(parent, "()", false, qRes.q, state) ? qRes.next : -1;
}

function readCharClass(
  pat: string,
  i: number,
  frame: GroupFrame,
  state: { total: number },
): number {
  let j = i + 1 + (pat[i + 1] === "^" ? 1 : 0);
  if (pat[j] === "]") j += 1;
  while (j < pat.length && pat[j] !== "]") j += pat[j] === "\\" ? 2 : 1;
  if (j >= pat.length) return -1;
  const body = pat.slice(i + 1, j);
  const broad =
    body.startsWith("^") ||
    (["s", "d", "w"] as const).some(
      (c) => body.includes(`\\${c}`) && body.includes(`\\${c.toUpperCase()}`),
    );
  const qRes = readQuantifier(pat, j + 1);
  return applyQuantifier(frame, broad ? "." : `[${body}]`, broad, qRes?.q ?? null, state)
    ? (qRes?.next ?? j + 1)
    : -1;
}

function readEscape(pat: string, i: number, frame: GroupFrame, state: { total: number }): number {
  const esc = pat[i + 1] ?? "";
  if (!esc || /[1-9]/.test(esc) || (esc === "k" && pat[i + 2] === "<")) return -1;
  const end =
    esc === "x"
      ? Math.min(pat.length, i + 4)
      : (esc === "u" || esc === "p" || esc === "P") && pat[i + 2] === "{"
        ? pat.indexOf("}", i + 3) + 1 || -1
        : esc === "u"
          ? Math.min(pat.length, i + 6)
          : i + 2;
  if (end <= 0) return -1;
  if (esc === "b" || esc === "B") return readQuantifier(pat, end) ? -1 : end;
  const qRes = readQuantifier(pat, end);
  return applyQuantifier(frame, pat.slice(i, end), false, qRes?.q ?? null, state)
    ? (qRes?.next ?? end)
    : -1;
}

function stepToken(pat: string, i: number, stack: GroupFrame[], state: { total: number }): number {
  const frame = stack.at(-1);
  if (!frame) return -1;
  const ch = pat[i] ?? "";
  if (ch === "(") return openGroup(pat, i, stack);
  if (ch === ")") return closeGroup(pat, i, stack, state);
  if (ch === "|") {
    frame.hasAlt = true;
    frame.wildcards = 0;
    frame.prevUnbounded = null;
    return i + 1;
  }
  if (ch === "[") return readCharClass(pat, i, frame, state);
  if (ch === "\\") return readEscape(pat, i, frame, state);
  if (ch === "*" || ch === "+" || ch === "?") return -1;
  if (ch === "^" || ch === "$") return readQuantifier(pat, i + 1) ? -1 : i + 1;
  const qRes = readQuantifier(pat, i + 1);
  return applyQuantifier(frame, ch, ch === ".", qRes?.q ?? null, state)
    ? (qRes?.next ?? i + 1)
    : -1;
}

/** Rejects regex patterns prone to catastrophic backtracking (ReDoS). */
export function isSafeRegexPattern(pat: string): boolean {
  if (pat.length > 200) return false;
  const stack: GroupFrame[] = [
    { hasQuant: false, hasAlt: false, lookaround: false, wildcards: 0, prevUnbounded: null },
  ];
  const state = { total: 0 };
  for (let i = 0; i < pat.length; ) {
    i = stepToken(pat, i, stack, state);
    if (i < 0) return false;
  }
  if (stack.length !== 1) return false;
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
