export type ParsedEvalCase = {
  name: string;
  prompt: string;
  expected: string;
};

export type EvalImportParseResult =
  | { ok: true; cases: readonly ParsedEvalCase[] }
  | { ok: false; error: string };

const MAX_IMPORT_EVAL_CASES = 100;

export function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Rough model-tier USD pricing per 1M tokens for quick prompt-regression cost visibility.
 */
function pricingPerMillionTokens(modelId?: string | null): { input: number; output: number } {
  const normalized = (modelId ?? "").toLowerCase();
  if (/(?:mini|nano|haiku|flash|small|lite)/.test(normalized)) {
    return { input: 0.4, output: 1.6 };
  }
  if (/(?:opus|o1|o3|pro|ultra)/.test(normalized)) {
    return { input: 10, output: 30 };
  }
  return { input: 3, output: 12 };
}

/**
 * Estimates USD cost per 1,000 runs from average input/output tokens and optional model hint.
 * Returns null when token counts are absent or both zero.
 */
export function estimateCostPer1kRuns(input: {
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  modelId?: string | null | undefined;
}): { usdPer1k: number; label: string } | null {
  if (input.avgInputTokens === null && input.avgOutputTokens === null) return null;
  const inTokens = Math.max(0, input.avgInputTokens ?? 0);
  const outTokens = Math.max(0, input.avgOutputTokens ?? 0);
  if (inTokens === 0 && outTokens === 0) return null;
  const pricing = pricingPerMillionTokens(input.modelId);
  const usdPer1k = (inTokens / 1000) * pricing.input + (outTokens / 1000) * pricing.output;
  const formatted = usdPer1k < 0.01 ? "<$0.01" : `~$${usdPer1k.toFixed(2)}`;
  return {
    usdPer1k,
    label: `${formatted} / 1k`,
  };
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function normalizeEvalCase(raw: {
  name: string;
  prompt: string;
  expected: string;
}): ParsedEvalCase | null {
  const name = raw.name.trim().slice(0, 120);
  const prompt = raw.prompt.trim().slice(0, 4000);
  const expected = raw.expected.trim().slice(0, 4000);
  if (!name || !prompt || !expected) return null;
  return { name, prompt, expected };
}

function extractJsonEvalList(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object") return null;
  if ("cases" in parsed && Array.isArray(parsed.cases)) return parsed.cases;
  if ("evals" in parsed && Array.isArray(parsed.evals)) return parsed.evals;
  return null;
}

function parseEvalImportJson(text: string): EvalImportParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "Invalid JSON: check brackets and quotes." };
  }
  const list = extractJsonEvalList(parsed);
  if (!list) {
    return {
      ok: false,
      error: "Expected a JSON array of { name, prompt, expected } objects.",
    };
  }
  if (list.length === 0) return { ok: false, error: "No test cases found." };
  if (list.length > MAX_IMPORT_EVAL_CASES) {
    return {
      ok: false,
      error: `Import supports up to ${MAX_IMPORT_EVAL_CASES} test cases at once.`,
    };
  }

  const cases: ParsedEvalCase[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    const rawName = record?.["name"];
    const rawPrompt = record?.["prompt"];
    const rawExpected = record?.["expected"];
    if (
      typeof rawName !== "string" ||
      typeof rawPrompt !== "string" ||
      typeof rawExpected !== "string"
    ) {
      return {
        ok: false,
        error: `Row ${i + 1} must include name, prompt, and expected.`,
      };
    }
    const normalized = normalizeEvalCase({
      name: rawName,
      prompt: rawPrompt,
      expected: rawExpected,
    });
    if (!normalized) {
      return {
        ok: false,
        error: `Row ${i + 1} must include non-empty name, prompt, and expected.`,
      };
    }
    cases.push(normalized);
  }
  return { ok: true, cases };
}

function detectCsvColumns(firstRow: readonly string[]) {
  const normalized = firstRow.map((cell) => cell.trim().toLowerCase());
  const headerName = normalized.findIndex((c) => c === "name" || c === "title" || c === "test");
  const headerPrompt = normalized.findIndex(
    (c) => c === "prompt" || c === "input" || c === "message",
  );
  const headerExpected = normalized.findIndex(
    (c) => c === "expected" || c === "expectation" || c === "criteria",
  );
  if (headerName !== -1 && headerPrompt !== -1 && headerExpected !== -1) {
    return {
      nameIdx: headerName,
      promptIdx: headerPrompt,
      expectedIdx: headerExpected,
      startRow: 1,
    };
  }
  return { nameIdx: 0, promptIdx: 1, expectedIdx: 2, startRow: 0 };
}

function parseEvalImportCsv(text: string): EvalImportParseResult {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return { ok: false, error: "No test cases found." };

  const { nameIdx, promptIdx, expectedIdx, startRow } = detectCsvColumns(rows[0] ?? []);
  const dataRows = rows.slice(startRow);
  if (dataRows.length === 0) return { ok: false, error: "No test cases found after header row." };
  if (dataRows.length > MAX_IMPORT_EVAL_CASES) {
    return {
      ok: false,
      error: `Import supports up to ${MAX_IMPORT_EVAL_CASES} test cases at once.`,
    };
  }

  const cases: ParsedEvalCase[] = [];
  for (let i = 0; i < dataRows.length; i += 1) {
    const cells = dataRows[i] ?? [];
    const normalized = normalizeEvalCase({
      name: cells[nameIdx] ?? "",
      prompt: cells[promptIdx] ?? "",
      expected: cells[expectedIdx] ?? "",
    });
    if (!normalized) {
      return {
        ok: false,
        error: `Row ${i + 1 + startRow} must include name, prompt, and expected columns.`,
      };
    }
    cases.push(normalized);
  }

  return { ok: true, cases };
}

/**
 * Parses a batch of agent eval test cases from either a JSON array
 * (`[{ name, prompt, expected }]`) or CSV text (`name,prompt,expected` with optional header
 * and RFC-4180 quoted fields).
 */
export function parseEvalImportText(raw: string): EvalImportParseResult {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: false, error: "Paste JSON or CSV rows to import." };
  if (text.startsWith("[") || text.startsWith("{")) return parseEvalImportJson(text);
  return parseEvalImportCsv(text);
}
