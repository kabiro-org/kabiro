import type { RepoWorkflowNode, RepoWorkflowSummary } from "./agent-schemas";

const NUM_OPS: Record<string, (a: number, b: number) => boolean> = {
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
  "==": (a, b) => a === b,
  "===": (a, b) => a === b,
  "!=": (a, b) => a !== b,
  "!==": (a, b) => a !== b,
};

/** Safely evaluate a simple human-readable workflow branch label against JSON input (no eval()). */
export function evaluateWorkflowBranchLabel(
  label: string | undefined,
  payload: Record<string, unknown>,
): boolean | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (!trimmed || /^(?:default|fallback|else|auto-resolve)$/i.test(trimmed)) return null;

  const numCmp = trimmed.match(/^(?:([A-Za-z_]\w*)\s*)?(>=|<=|>|<|===?|!==?)\s*(-?\d+(?:\.\d+)?)/);
  if (numCmp) {
    const field = numCmp[1];
    const candidate =
      field && typeof payload[field] === "number"
        ? payload[field]
        : Object.values(payload).find((v): v is number => typeof v === "number");
    const threshold = Number(numCmp[3]);
    const op = NUM_OPS[numCmp[2] ?? ""];
    if (candidate === undefined || !Number.isFinite(threshold)) return null;
    if (op) return op(candidate, threshold);
  }

  const strCmp = trimmed.match(/^([A-Za-z_]\w*)\s*(===?|!==?)\s*['"]?([^'"]+)['"]?$/);
  if (strCmp) {
    const actual = String(payload[strCmp[1] ?? ""] ?? "")
      .trim()
      .toLowerCase();
    const expected = (strCmp[3] ?? "").trim().toLowerCase();
    return (strCmp[2] ?? "===").startsWith("!") ? actual !== expected : actual === expected;
  }

  const needle = trimmed.toLowerCase();
  return Object.values(payload).some(
    (v) => typeof v === "string" && v.toLowerCase().includes(needle),
  );
}

const lineNumberAt = (source: string, index: number): number =>
  source.slice(0, index).split("\n").length;

export function extractBalancedBlock(source: string, startIndex: number, maxChars = 1400): string {
  const openBrace = source.indexOf("{", startIndex);
  if (openBrace === -1) return source.slice(startIndex, startIndex + 240);
  let depth = 0;
  let end = openBrace;
  for (let i = openBrace; i < source.length && i - openBrace < maxChars; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  if (end <= openBrace) end = Math.min(source.length, openBrace + maxChars);
  return source.slice(startIndex, end).trim();
}

type StepDef = {
  id: string;
  label: string;
  description?: string | undefined;
  kind: RepoWorkflowNode["kind"];
  line: number;
  snippet: string;
  referencedAgentId?: string | undefined;
};

function classifyStepKind(snippet: string): RepoWorkflowNode["kind"] {
  if (/\bsuspend\s*\(/.test(snippet)) return "suspend";
  if (/\.generate\s*\(|\.stream\s*\(|getAgent\s*\(/.test(snippet)) return "agent";
  if (/\bexecute\s*:/.test(snippet) && /fetch\s*\(|tool/i.test(snippet)) return "tool";
  return "step";
}

function collectWorkflowStepDefs(content: string): Map<string, StepDef> {
  const stepDefs = new Map<string, StepDef>();
  for (const match of content.matchAll(/(?:const|export\s+const)\s+(\w+)\s*=\s*createStep\s*\(/g)) {
    const idx = match.index ?? 0;
    const varName = match[1] ?? "step";
    const snippet = extractBalancedBlock(content, idx);
    const id = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/)?.[1] ?? varName;
    const description = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/)?.[1];
    const referencedAgentId = snippet.match(/\bgetAgent\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/)?.[1];
    stepDefs.set(varName, {
      id,
      label: id,
      ...(description ? { description } : {}),
      kind: classifyStepKind(snippet),
      line: lineNumberAt(content, idx),
      snippet,
      ...(referencedAgentId ? { referencedAgentId } : {}),
    });
  }
  return stepDefs;
}

function linkNodes(nodes: RepoWorkflowNode[], fromIds: string[], toId: string): void {
  for (const fid of fromIds) {
    const node = nodes.find((n) => n.id === fid);
    if (node && !node.nextIds.includes(toId)) node.nextIds.push(toId);
  }
}

function ensureLinkedStep(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  nodeId: string,
  def: StepDef | undefined,
  fallbackKind: RepoWorkflowNode["kind"],
  opLine: number,
  fallbackSnippet: string,
): void {
  if (!nodes.some((n) => n.id === nodeId)) {
    nodes.push({
      id: nodeId,
      label: def?.label ?? nodeId,
      ...(def?.description ? { description: def.description } : {}),
      kind: def?.kind ?? fallbackKind,
      nextIds: [],
      line: def?.line ?? opLine,
      codeSnippet: def?.snippet ?? fallbackSnippet,
      ...(def?.referencedAgentId ? { referencedAgentId: def.referencedAgentId } : {}),
    });
  }
  linkNodes(nodes, prevIds, nodeId);
}

const referencedStepVars = (arg: string, stepDefs: Map<string, StepDef>) =>
  [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)]
    .map((m) => m[1] ?? "")
    .filter((v) => v.length > 0 && stepDefs.has(v));

function applyBranchOp(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  arg: string,
  index: number,
  opLine: number,
  stepDefs: Map<string, StepDef>,
): string[] {
  const branchId = `branch-${index + 1}`;
  const edgeLabels: Record<string, string> = {};
  const branchNode: RepoWorkflowNode = {
    id: branchId,
    label: "Condition / Branch",
    kind: "branch",
    nextIds: [],
    line: opLine,
    codeSnippet: `.branch(${arg.slice(0, 600)})`,
  };
  nodes.push(branchNode);
  linkNodes(nodes, prevIds, branchId);

  const refs = referencedStepVars(arg, stepDefs);
  if (refs.length === 0) return [branchId];

  const branchTargets: string[] = [];
  for (const varName of new Set(refs)) {
    const def = stepDefs.get(varName);
    if (!def) continue;
    const rawCond = arg
      .match(new RegExp(`=>\\s*([^,\\]]{1,60}),\\s*${varName}\\b`))?.[1]
      ?.replace(/\s+/g, " ")
      .trim();
    const cleanCond =
      rawCond === "true"
        ? "Default"
        : rawCond?.replace(/\b(?:inputData|getInitData\(\))\./g, "").slice(0, 28) || undefined;
    if (cleanCond) edgeLabels[def.id] = cleanCond;
    ensureLinkedStep(nodes, [branchId], def.id, def, def.kind, def.line, def.snippet);
    branchTargets.push(def.id);
  }
  if (Object.keys(edgeLabels).length > 0) branchNode.edgeLabels = edgeLabels;
  return branchTargets;
}

function parseSingleWorkflow(
  file: { path: string; content: string },
  mastraRoot: string,
  wfIdx: number,
  stepDefs: Map<string, StepDef>,
): RepoWorkflowSummary {
  const wfTail = file.content.slice(wfIdx, wfIdx + 4000);
  const wfId =
    wfTail.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/)?.[1] ??
    file.path
      .split("/")
      .pop()
      ?.replace(/\.\w+$/, "") ??
    "workflow";
  const nameMatch = wfTail.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/)?.[1];

  const nodes: RepoWorkflowNode[] = [
    {
      id: "__start__",
      label: "Trigger / Input",
      kind: "start",
      nextIds: [],
      line: lineNumberAt(file.content, wfIdx),
      codeSnippet: extractBalancedBlock(file.content, wfIdx, 500),
    },
  ];

  const commitIdx = wfTail.indexOf(".commit()");
  const chainSource = commitIdx === -1 ? wfTail : wfTail.slice(0, commitIdx + 9);
  const chainOps = [
    ...chainSource.matchAll(
      /\.(then|parallel|branch|dowhile|dountil)\s*\(([\s\S]*?)\)(?=\s*\.|\s*;|\s*$)/g,
    ),
  ];

  let prevIds = ["__start__"];
  for (let i = 0; i < chainOps.length; i += 1) {
    const op = chainOps[i];
    if (!op) continue;
    const method = op[1];
    const arg = (op[2] ?? "").trim();
    const opLine = lineNumberAt(file.content, wfIdx + (op.index ?? 0));
    if (method === "then") {
      const varName = arg.match(/^([A-Za-z_]\w*)/)?.[1];
      const def = varName ? stepDefs.get(varName) : undefined;
      const nodeId = def?.id ?? varName ?? `step-${i + 1}`;
      ensureLinkedStep(nodes, prevIds, nodeId, def, "step", opLine, `.then(${arg})`);
      prevIds = [nodeId];
    } else if (method === "parallel") {
      const refs = referencedStepVars(arg, stepDefs);
      const items = refs.length ? refs : [`parallel-${i + 1}`];
      prevIds = items.map((varName) => {
        const def = stepDefs.get(varName);
        const nodeId = def?.id ?? varName;
        ensureLinkedStep(nodes, prevIds, nodeId, def, "parallel", opLine, `.parallel(${arg})`);
        return nodeId;
      });
    } else if (method === "branch") {
      prevIds = applyBranchOp(nodes, prevIds, arg, i, opLine, stepDefs);
    }
  }

  if (nodes.length === 1 && stepDefs.size > 0) {
    for (const def of stepDefs.values()) {
      nodes.push({
        id: def.id,
        label: def.label,
        kind: def.kind,
        nextIds: [],
        line: def.line,
        codeSnippet: def.snippet,
      });
      linkNodes(nodes, prevIds, def.id);
      prevIds = [def.id];
    }
  }

  nodes.push({ id: "__end__", label: "Output", kind: "end", nextIds: [] });
  linkNodes(nodes, prevIds, "__end__");

  return {
    id: wfId,
    name: nameMatch || wfId,
    path: file.path,
    mastraRoot,
    nodes,
    sourceCode: file.content,
  };
}

export function parseWorkflowsFromFile(
  file: { path: string; content: string },
  mastraRoot: string,
): RepoWorkflowSummary[] {
  if (!/createWorkflow\s*\(/.test(file.content) || !/\.(?:ts|tsx|js|mjs)$/.test(file.path))
    return [];
  const stepDefs = collectWorkflowStepDefs(file.content);
  return [...file.content.matchAll(/(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/g)].map((m) =>
    parseSingleWorkflow(file, mastraRoot, m.index ?? 0, stepDefs),
  );
}
