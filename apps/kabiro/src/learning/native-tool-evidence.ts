import { isDeepStrictEqual } from "node:util";
import { buildBrowserToolCatalogue } from "#domain/conversation/browser-tools";
import { candidateReviewToolCatalogue } from "#domain/conversation/candidate-review";
import type { LearningCase } from "#domain/conversation/learning";
import { readNativeSessionArchive } from "../agent/api";
import { objectDigest, type PrivateObjects } from "../storage/objects";
import {
  ArchiveReadLimit,
  archiveLimits,
  asRecord,
  boundedArchiveObjects,
} from "./native-tool-archive";
import {
  type DiscoveryCategory,
  extractReadDiscovery,
  extractShellDiscovery,
} from "./native-tool-discovery";

export const nativeToolEvidenceMaximumBytes = 4_000;
export type SavedNativeToolArchive = {
  turnID: string;
  runtimeAttemptID: string;
  sessionID: string;
  promptID: string;
  throughMessageID: string;
  source: Record<string, unknown>;
  key: string;
  sha256: string;
  producerVersion: string;
};
type Evidence = LearningCase["evidence"][number];
const limits = { messages: 256, parts: 2_048, commandCharacters: 4_096, equivalenceGroups: 8 };
const toolNames = new Set([
  "shell",
  "bash",
  "read",
  "write",
  "edit",
  "patch",
  "glob",
  "grep",
  "list",
  "webfetch",
  "websearch",
  "task",
  "skill",
  "subagent",
  "question",
]);
const browserTools = new Set<string>(
  buildBrowserToolCatalogue.map(({ name }) => `kabiro_browser_${name}`),
);
const reviewTools = new Set<string>(
  candidateReviewToolCatalogue.map(({ name }) => `kabiro_browser_${name}`),
);
// Pinned SessionMessageInfo variants outside this projection's assistant-tool scope.
const excludedMessages = new Set([
  "agent-switched",
  "model-switched",
  "location-switched",
  "synthetic",
  "system",
  "skill",
  "shell",
  "compaction",
  "idle",
]);
type DiscoveryGroup = {
  category: DiscoveryCategory;
  id: number;
  calls: number;
  completed: number;
  failed: number;
};
type ToolStats = {
  tool: string;
  calls: number;
  completed: number;
  failed: number;
  unknown: number;
  timed: number;
  elapsedMS: number;
};
type ArchiveManifest = Awaited<ReturnType<typeof readNativeSessionArchive>>["manifest"];

function hash(value: unknown) {
  return objectDigest(new TextEncoder().encode(JSON.stringify(value)));
}

function createCoverage(earlierMessagesExcluded: number, turnMessages: number) {
  return {
    earlierMessagesExcluded,
    turnMessages,
    inspectedMessages: 0,
    inspectedParts: 0,
    omittedMessages: Math.max(0, turnMessages - limits.messages),
    omittedParts: 0,
    excludedMessages: 0,
    unclassifiedMessages: 0,
    unclassifiedParts: 0,
    toolCalls: 0,
    unclassifiedToolCalls: 0,
    shellCalls: 0,
    classifiedShellCalls: 0,
    oversizedShellInputs: 0,
    unavailableMethodInputs: 0,
    omittedEquivalenceGroups: 0,
    omittedEquivalenceCalls: 0,
    inventoryComplete: false,
    toolClassificationComplete: false,
    methodInputsComplete: false,
    limits: { ...limits, archive: archiveLimits },
  };
}
type Coverage = ReturnType<typeof createCoverage>;

function checkpointMatches(
  turnID: string,
  saved: SavedNativeToolArchive,
  manifest: ArchiveManifest,
) {
  if (saved.turnID !== turnID || manifest.producer.version !== saved.producerVersion) return false;
  const expectedCheckpoint = {
    turnID,
    runtimeAttemptID: saved.runtimeAttemptID,
    sessionID: saved.sessionID,
    promptID: saved.promptID,
    throughMessageID: saved.throughMessageID,
  };
  return (
    isDeepStrictEqual(manifest.checkpoint, expectedCheckpoint) &&
    isDeepStrictEqual(manifest.source, saved.source)
  );
}

function isCompletedAssistantMessage(message: unknown) {
  const value = asRecord(message);
  const completed = asRecord(value["time"])["completed"];
  return (
    value["type"] === "assistant" &&
    value["finish"] === "stop" &&
    typeof completed === "number" &&
    Number.isFinite(completed)
  );
}

function extractTurnMessages(messages: unknown[], promptID: string) {
  const start = messages.findIndex((message) => asRecord(message)["id"] === promptID);
  if (start < 0 || asRecord(messages[start])["type"] !== "user") return null;
  const turn = messages.slice(start + 1);
  if (turn.some((message) => asRecord(message)["type"] === "user")) return null;
  if (!turn.some(isCompletedAssistantMessage)) return null;
  return { start, turn };
}

function classifyToolName(name: unknown): string {
  if (typeof name !== "string") return "other";
  if (toolNames.has(name)) return name;
  if (browserTools.has(name)) return "browser";
  if (reviewTools.has(name)) return "review";
  return "other";
}

function recordToolTiming(entry: ToolStats, status: unknown, timeValue: unknown) {
  if (status !== "completed" && status !== "error") return;
  const time = asRecord(timeValue);
  const created = time["created"];
  const completed = time["completed"];
  if (
    typeof created !== "number" ||
    typeof completed !== "number" ||
    !Number.isSafeInteger(created) ||
    !Number.isSafeInteger(completed)
  )
    return;
  if (created < 0 || completed < created) return;
  const elapsed = completed - created;
  if (!Number.isSafeInteger(entry.elapsedMS + elapsed)) return;
  entry.timed++;
  entry.elapsedMS += elapsed;
}

function recordDiscoveryCall(
  methods: Map<DiscoveryCategory, number>,
  groups: Map<string, DiscoveryGroup>,
  category: DiscoveryCategory,
  key: string,
  status: unknown,
) {
  methods.set(category, (methods.get(category) ?? 0) + 1);
  const group = groups.get(key) ?? {
    category,
    id: groups.size,
    calls: 0,
    completed: 0,
    failed: 0,
  };
  groups.set(key, group);
  group.calls++;
  if (status === "completed") group.completed++;
  else group.failed++;
}

function getOrCreateToolStats(tools: Map<string, ToolStats>, tool: string): ToolStats {
  const existing = tools.get(tool);
  if (existing) return existing;
  const entry: ToolStats = {
    tool,
    calls: 0,
    completed: 0,
    failed: 0,
    unknown: 0,
    timed: 0,
    elapsedMS: 0,
  };
  tools.set(tool, entry);
  return entry;
}

function inspectToolPart(
  part: Record<string, unknown>,
  tools: Map<string, ToolStats>,
  methods: Map<DiscoveryCategory, number>,
  groups: Map<string, DiscoveryGroup>,
  coverage: Coverage,
) {
  const tool = classifyToolName(part["name"]);
  const entry = getOrCreateToolStats(tools, tool);
  coverage.toolCalls++;
  if (tool === "other") coverage.unclassifiedToolCalls++;
  entry.calls++;
  const state = asRecord(part["state"]);
  const status = state["status"];
  if (status === "completed") entry.completed++;
  else if (status === "error") entry.failed++;
  else entry.unknown++;
  recordToolTiming(entry, status, part["time"]);

  const shell = tool === "shell" || tool === "bash";
  if (shell) coverage.shellCalls++;
  if (!shell && tool !== "read") return;
  if (status !== "completed" && status !== "error") {
    coverage.unavailableMethodInputs++;
    return;
  }
  // Pinned OpenCode 2 shell: command/workdir/timeout/background.
  // Pinned read: path/offset/limit. Do not guess alternate input fields.
  const input = asRecord(state["input"]);
  const extracted = shell
    ? extractShellDiscovery(tool, input, coverage, limits.commandCharacters)
    : extractReadDiscovery(tool, input, coverage, limits.commandCharacters);
  if (!extracted?.category) return;
  recordDiscoveryCall(methods, groups, extracted.category, extracted.key, status);
}

function inspectAssistantContent(
  content: unknown[],
  tools: Map<string, ToolStats>,
  methods: Map<DiscoveryCategory, number>,
  groups: Map<string, DiscoveryGroup>,
  coverage: Coverage,
) {
  const take = Math.min(content.length, limits.parts - coverage.inspectedParts);
  coverage.omittedParts += content.length - take;
  for (const raw of content.slice(0, take)) {
    coverage.inspectedParts++;
    const part = asRecord(raw);
    if (part["type"] === "text" || part["type"] === "reasoning") continue;
    if (part["type"] !== "tool") {
      coverage.unclassifiedParts++;
      continue;
    }
    inspectToolPart(part, tools, methods, groups, coverage);
  }
}

function inspectTurnMessages(turn: unknown[], start: number) {
  const tools = new Map<string, ToolStats>();
  const methods = new Map<DiscoveryCategory, number>();
  // Raw comparison keys live only in this bounded read. Emit ordinal IDs, not
  // raw inputs or dictionary-testable hashes. Groups never join across turns.
  const groups = new Map<string, DiscoveryGroup>();
  const coverage = createCoverage(start, turn.length);

  for (const message of turn.slice(0, limits.messages)) {
    coverage.inspectedMessages++;
    const value = asRecord(message);
    if (typeof value["type"] === "string" && excludedMessages.has(value["type"])) {
      coverage.excludedMessages++;
      continue;
    }
    if (value["type"] !== "assistant" || !Array.isArray(value["content"])) {
      coverage.unclassifiedMessages++;
      continue;
    }
    inspectAssistantContent(value["content"], tools, methods, groups, coverage);
  }

  coverage.inventoryComplete =
    coverage.omittedMessages === 0 &&
    coverage.omittedParts === 0 &&
    coverage.unclassifiedMessages === 0 &&
    coverage.unclassifiedParts === 0;
  coverage.toolClassificationComplete =
    coverage.inventoryComplete && coverage.unclassifiedToolCalls === 0;
  coverage.methodInputsComplete =
    coverage.inventoryComplete &&
    coverage.oversizedShellInputs === 0 &&
    coverage.unavailableMethodInputs === 0;
  return { tools, methods, groups, coverage };
}

function serializeBoundedPacket(
  turnID: string,
  saved: SavedNativeToolArchive,
  manifest: ArchiveManifest,
  tools: Map<string, ToolStats>,
  methods: Map<DiscoveryCategory, number>,
  groups: Map<string, DiscoveryGroup>,
  coverage: Coverage,
) {
  const ranked = [...groups.values()].sort((a, b) => b.calls - a.calls || a.id - b.id);
  const visible = ranked.slice(0, limits.equivalenceGroups);
  function omit(group: DiscoveryGroup) {
    coverage.omittedEquivalenceGroups++;
    coverage.omittedEquivalenceCalls += group.calls;
  }
  for (const group of ranked.slice(limits.equivalenceGroups)) omit(group);
  const packet = {
    version: 2,
    status: "observed",
    provenance: {
      turnID,
      runtimeAttemptID: saved.runtimeAttemptID,
      manifestSHA256: saved.sha256,
      payloadSHA256: manifest.sha256,
      checkpointSHA256: hash(manifest.checkpoint),
      sourceSHA256: hash(manifest.source),
    },
    tools: [...tools.values()]
      .sort((a, b) => a.tool.localeCompare(b.tool))
      .map((entry) => ({
        ...entry,
        elapsedMS: entry.timed ? entry.elapsedMS : null,
      })),
    methods: [...methods]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([category, calls]) => ({
        category,
        calls,
        repeated: calls > 1,
        groups: [] as Omit<DiscoveryGroup, "category">[],
      })),
    coverage,
    limitations:
      "Assistant tool parts only; no child Sessions, effects or correctness. Native error states; timings include waits and are not wall time. Discovery hints are finite; groups compare explicit inputs in this turn, not unchanged state or wasted work. Arguments, outputs, custom names, URLs, paths and text withheld. Source is last confirmed, not turn-atomic.",
  };
  function serialize() {
    for (const method of packet.methods)
      method.groups = visible
        .filter((group) => group.category === method.category)
        .map(({ category: _category, ...group }) => group);
    return JSON.stringify(packet);
  }
  let body = serialize();
  // Keep every tool/category count before optional equivalence detail. Prefer
  // repeated groups and report every omitted group/call, never cut JSON.
  while (Buffer.byteLength(body) > nativeToolEvidenceMaximumBytes && visible.length) {
    const group = visible.pop();
    if (group) omit(group);
    body = serialize();
  }
  if (Buffer.byteLength(body) > nativeToolEvidenceMaximumBytes) return null;
  const truncated =
    !coverage.inventoryComplete ||
    !coverage.methodInputsComplete ||
    coverage.omittedEquivalenceGroups > 0;
  return { body, truncated };
}

// The caller must pass Learning's current privacy, policy and Developer gates
// before reading private objects. There is intentionally no native client here.
export async function readNativeToolEvidence(
  turnID: string,
  saved: SavedNativeToolArchive | undefined,
  objects: PrivateObjects,
): Promise<Evidence> {
  const id = `turn:${turnID}:native-tools`;
  const unknown = (reason: string): Evidence => ({
    id,
    kind: "configuration",
    body: JSON.stringify({ version: 2, status: "unknown", reason }),
    truncated: false,
  });
  if (!saved) return unknown("no-saved-checkpoint");
  const bounded = boundedArchiveObjects(objects);
  try {
    const { manifest, native } = await readNativeSessionArchive(
      bounded.objects,
      saved.key,
      saved.sha256,
    );
    if (!checkpointMatches(turnID, saved, manifest)) return unknown("saved-checkpoint-unavailable");
    const extracted = extractTurnMessages(native.messages, saved.promptID);
    if (!extracted) return unknown("saved-checkpoint-unavailable");
    const { tools, methods, groups, coverage } = inspectTurnMessages(
      extracted.turn,
      extracted.start,
    );
    const result = serializeBoundedPacket(
      turnID,
      saved,
      manifest,
      tools,
      methods,
      groups,
      coverage,
    );
    if (!result) return unknown("projection-exceeds-bound");
    return { id, kind: "artifact", body: result.body, truncated: result.truncated };
  } catch (cause) {
    // Archive/object errors can contain private text and signed URLs.
    if (cause instanceof ArchiveReadLimit) return unknown(cause.reason);
    return unknown("saved-checkpoint-unavailable");
  } finally {
    bounded.close();
  }
}
