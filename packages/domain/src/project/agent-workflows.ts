import type { RepoWorkflowNode, RepoWorkflowSummary } from "./agent-schemas";

function compareNumbers(candidate: number, op: string, threshold: number): boolean | null {
  if (op === ">") return candidate > threshold;
  if (op === ">=") return candidate >= threshold;
  if (op === "<") return candidate < threshold;
  if (op === "<=") return candidate <= threshold;
  if (op === "===" || op === "==") return candidate === threshold;
  if (op === "!==" || op === "!=") return candidate !== threshold;
  return null;
}

function findNumericCandidate(
  fieldHint: string | undefined,
  payload: Record<string, unknown>,
): number | undefined {
  if (fieldHint && typeof payload[fieldHint] === "number") {
    return payload[fieldHint];
  }
  for (const value of Object.values(payload)) {
    if (typeof value === "number") return value;
  }
  return undefined;
}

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
    const candidate = findNumericCandidate(numCmp[1], payload);
    const threshold = Number(numCmp[3]);
    if (candidate === undefined || !Number.isFinite(threshold)) return null;
    const result = compareNumbers(candidate, numCmp[2] ?? "", threshold);
    if (result !== null) return result;
  }

  const strCmp = trimmed.match(/^([A-Za-z_]\w*)\s*(===?|!==?)\s*['"]?([^'"]+)['"]?$/);
  if (strCmp) {
    const field = strCmp[1] ?? "";
    const op = strCmp[2] ?? "===";
    const expected = (strCmp[3] ?? "").trim().toLowerCase();
    const actual = String(payload[field] ?? "")
      .trim()
      .toLowerCase();
    return op.startsWith("!") ? actual !== expected : actual === expected;
  }

  const needle = trimmed.toLowerCase();
  for (const value of Object.values(payload)) {
    if (typeof value === "string" && value.toLowerCase().includes(needle)) return true;
  }
  return false;
}

export function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function extractBalancedBlock(source: string, startIndex: number, maxChars = 1400): string {
  const openBrace = source.indexOf("{", startIndex);
  if (openBrace === -1) return source.slice(startIndex, startIndex + 240);
  let depth = 0;
  let end = openBrace;
  for (let i = openBrace; i < source.length && i - openBrace < maxChars; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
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
  const stepRegex = /(?:const|export\s+const)\s+(\w+)\s*=\s*createStep\s*\(/g;
  for (const match of content.matchAll(stepRegex)) {
    const idx = match.index ?? 0;
    const varName = match[1] ?? "step";
    const snippet = extractBalancedBlock(content, idx);
    const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
    const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
    const agentRefMatch = snippet.match(/\bgetAgent\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/);
    const stepId = idMatch?.[1] ?? varName;
    stepDefs.set(varName, {
      id: stepId,
      label: stepId,
      ...(descMatch?.[1] ? { description: descMatch[1] } : {}),
      kind: classifyStepKind(snippet),
      line: lineNumberAt(content, idx),
      snippet,
      ...(agentRefMatch?.[1] ? { referencedAgentId: agentRefMatch[1] } : {}),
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

function buildStepNode(
  nodeId: string,
  def: StepDef | undefined,
  fallbackKind: RepoWorkflowNode["kind"],
  opLine: number,
  fallbackSnippet: string,
): RepoWorkflowNode {
  return {
    id: nodeId,
    label: def?.label ?? nodeId,
    ...(def?.description ? { description: def.description } : {}),
    kind: def?.kind ?? fallbackKind,
    nextIds: [],
    line: def?.line ?? opLine,
    codeSnippet: def?.snippet ?? fallbackSnippet,
    ...(def?.referencedAgentId ? { referencedAgentId: def.referencedAgentId } : {}),
  };
}

function applyThenOp(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  arg: string,
  index: number,
  opLine: number,
  stepDefs: Map<string, StepDef>,
): string[] {
  const varName = arg.match(/^([A-Za-z_]\w*)/)?.[1];
  const def = varName ? stepDefs.get(varName) : undefined;
  const nodeId = def?.id ?? varName ?? `step-${index + 1}`;
  if (!nodes.some((n) => n.id === nodeId)) {
    nodes.push(buildStepNode(nodeId, def, "step", opLine, `.then(${arg})`));
  }
  linkNodes(nodes, prevIds, nodeId);
  return [nodeId];
}

function applyParallelOp(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  arg: string,
  index: number,
  opLine: number,
  stepDefs: Map<string, StepDef>,
): string[] {
  const refs = [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)]
    .map((m) => m[1] ?? "")
    .filter((v) => v.length > 0 && stepDefs.has(v));
  const nextPrev: string[] = [];
  const parallelItems = refs.length ? refs : [`parallel-${index + 1}`];
  for (const varName of parallelItems) {
    const def = stepDefs.get(varName);
    const nodeId = def?.id ?? varName;
    if (!nodes.some((n) => n.id === nodeId)) {
      nodes.push(buildStepNode(nodeId, def, "parallel", opLine, `.parallel(${arg})`));
    }
    linkNodes(nodes, prevIds, nodeId);
    nextPrev.push(nodeId);
  }
  return nextPrev;
}

function extractBranchConditionLabel(arg: string, varName: string): string | undefined {
  const pairMatch = arg.match(new RegExp(`=>\\s*([^,\\]]{1,60}),\\s*${varName}\\b`));
  const rawCond = pairMatch?.[1]?.replace(/\s+/g, " ").trim();
  if (!rawCond) return undefined;
  if (rawCond === "true") return "Default";
  return rawCond.replace(/\b(?:inputData|getInitData\(\))\./g, "").slice(0, 28) || undefined;
}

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

  const refs = [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)]
    .map((m) => m[1] ?? "")
    .filter((v) => v.length > 0 && stepDefs.has(v));
  if (refs.length === 0) return [branchId];

  const branchTargets: string[] = [];
  for (const varName of new Set(refs)) {
    const def = stepDefs.get(varName);
    if (!def) continue;
    const cleanCond = extractBranchConditionLabel(arg, varName);
    if (cleanCond) edgeLabels[def.id] = cleanCond;
    if (!nodes.some((n) => n.id === def.id)) {
      nodes.push(buildStepNode(def.id, def, def.kind, def.line, def.snippet));
    }
    linkNodes(nodes, [branchId], def.id);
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
  const idMatch = wfTail.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
  const nameMatch = wfTail.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
  const wfId =
    idMatch?.[1] ??
    file.path
      .split("/")
      .pop()
      ?.replace(/\.\w+$/, "") ??
    "workflow";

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
    if (method === "then") prevIds = applyThenOp(nodes, prevIds, arg, i, opLine, stepDefs);
    else if (method === "parallel")
      prevIds = applyParallelOp(nodes, prevIds, arg, i, opLine, stepDefs);
    else if (method === "branch") prevIds = applyBranchOp(nodes, prevIds, arg, i, opLine, stepDefs);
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
    name: nameMatch?.[1] || wfId,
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
  if (!/createWorkflow\s*\(/.test(file.content) || !/\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
    return [];
  }
  const stepDefs = collectWorkflowStepDefs(file.content);
  const workflows: RepoWorkflowSummary[] = [];
  const wfRegex = /(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/g;
  for (const wfMatch of file.content.matchAll(wfRegex)) {
    workflows.push(parseSingleWorkflow(file, mastraRoot, wfMatch.index ?? 0, stepDefs));
  }
  return workflows;
}
