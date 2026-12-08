import { isDeepStrictEqual } from "node:util";
import { buildBrowserToolCatalogue } from "#domain/conversation/browser-tools";
import { candidateReviewToolCatalogue } from "#domain/conversation/candidate-review";
import type { LearningCase } from "#domain/conversation/learning";
import { readNativeSessionArchive } from "../agent/api";
import { objectDigest, type PrivateObjects } from "../../platform/storage/objects";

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

type DiscoveryCategory = "port-discovery" | "process-discovery" | "config-discovery";
type DiscoveryCounters = {
  classifiedShellCalls: number;
  oversizedShellInputs: number;
  unavailableMethodInputs: number;
};

const archiveLimits = {
  bytes: 2 * 1024 ** 2,
  chunks: 2,
  manifestBytes: 64 * 1024,
  deadlineMS: 5_000,
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

class ArchiveReadLimit extends Error {
  constructor(readonly reason: "archive-size-limit" | "archive-time-limit") {
    super(reason);
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  void reader.cancel().catch(() => {});
}

async function awaitWithinDeadline<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) throw new ArchiveReadLimit("archive-time-limit");
  return new Promise<T>((resolve, reject) => {
    const expired = () => reject(new ArchiveReadLimit("archive-time-limit"));
    signal.addEventListener("abort", expired, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", expired);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", expired);
        reject(cause);
      },
    );
  });
}

async function openArchiveStream(
  objects: PrivateObjects,
  key: string,
  signal: AbortSignal,
  maximum: number,
): Promise<ReadableStream<Uint8Array>> {
  // Stream rather than calling read(), whose storage bound is 125 MiB.
  // The adapter bounds connection establishment at 30s and has no caller
  // abort input. Cancel late headers immediately after our deadline; never
  // continue downloading or begin another object after that deadline.
  const opened = objects.open(key).then((response) => {
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw new ArchiveReadLimit("archive-time-limit");
    }
    return response;
  });
  const response = await awaitWithinDeadline(signal, opened);
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maximum) {
    void response.body?.cancel().catch(() => {});
    throw new ArchiveReadLimit("archive-size-limit");
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Saved archive object is unavailable");
  }
  return response.body;
}

async function readStreamWithinLimit(
  body: ReadableStream<Uint8Array>,
  readers: Set<ReadableStreamDefaultReader<Uint8Array>>,
  signal: AbortSignal,
  maximum: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  readers.add(reader);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await awaitWithinDeadline(signal, reader.read());
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) throw new ArchiveReadLimit("archive-size-limit");
      chunks.push(chunk.value);
    }
  } finally {
    readers.delete(reader);
    cancelReader(reader);
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function assertManifestWithinLimits(bytes: Uint8Array) {
  const value = asRecord(JSON.parse(new TextDecoder().decode(bytes)));
  const exceedsBytes = typeof value["bytes"] === "number" && value["bytes"] > archiveLimits.bytes;
  const exceedsChunks =
    Array.isArray(value["chunks"]) && value["chunks"].length > archiveLimits.chunks;
  if (exceedsBytes || exceedsChunks) throw new ArchiveReadLimit("archive-size-limit");
}

function boundedArchiveObjects(objects: PrivateObjects) {
  const abort = new AbortController();
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  abort.signal.addEventListener("abort", () => {
    for (const reader of readers) cancelReader(reader);
  });
  const timer = setTimeout(() => abort.abort(), archiveLimits.deadlineMS);
  let reads = 0;
  let payloadBytes = 0;
  return {
    close() {
      clearTimeout(timer);
      abort.abort();
    },
    objects: {
      ...objects,
      async read(key: string) {
        if (abort.signal.aborted) throw new ArchiveReadLimit("archive-time-limit");
        const manifest = ++reads === 1;
        if (reads > archiveLimits.chunks + 1) throw new ArchiveReadLimit("archive-size-limit");
        const maximum = manifest
          ? archiveLimits.manifestBytes
          : Math.min(1024 ** 2, archiveLimits.bytes - payloadBytes);
        const body = await openArchiveStream(objects, key, abort.signal, maximum);
        const bytes = await readStreamWithinLimit(body, readers, abort.signal, maximum);
        if (manifest) assertManifestWithinLimits(bytes);
        else payloadBytes += bytes.byteLength;
        return bytes;
      },
    },
  };
}

const configurationFiles = new Set([
  "actor-template.json",
  "system.json",
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mts",
  "vite.config.mjs",
  "compose.yaml",
  "compose.yml",
  "docker-compose.yml",
  "docker-compose.yaml",
  "Dockerfile",
]);

function configurationPath(path: string) {
  return configurationFiles.has(path.slice(path.lastIndexOf("/") + 1));
}

function discovery(command: string): DiscoveryCategory | null {
  // Finite simple-command hints, never a shell parser. In particular do not
  // interpret quoting, expansion, pipelines, redirection or command sequences.
  if (!/^[\t A-Za-z0-9_./:=,+%@-]+$/.test(command)) return null;
  const executable = command.match(
    /^\s*(?:\/(?:usr\/)?s?bin\/)?(ss|netstat|lsof|ps|pgrep|cat)(?=\s|$)/,
  )?.[1];
  if (executable === "ps" || executable === "pgrep") return "process-discovery";
  if (
    executable === "ss" ||
    executable === "netstat" ||
    (executable === "lsof" && /\s-[a-zA-Z]*i(?:TCP|UDP|\b)/.test(command))
  )
    return "port-discovery";
  if (executable === "cat") {
    const args = command.trim().split(/\s+/).slice(1);
    if (args[0] === "--") args.shift();
    if (args.length === 1 && args[0] && !args[0].startsWith("-") && configurationPath(args[0]))
      return "config-discovery";
  }
  return null;
}

function isValidShellOptions(
  workdir: unknown,
  timeout: unknown,
  background: unknown,
  commandCharacters: number,
) {
  if (workdir !== undefined && (typeof workdir !== "string" || workdir.length > commandCharacters))
    return false;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0)
  )
    return false;
  return background === undefined || typeof background === "boolean";
}

function extractShellDiscovery(
  tool: string,
  input: Record<string, unknown>,
  coverage: DiscoveryCounters,
  commandCharacters: number,
) {
  const command = input["command"];
  if (typeof command !== "string") {
    coverage.unavailableMethodInputs++;
    return null;
  }
  if (command.length > commandCharacters) {
    coverage.oversizedShellInputs++;
    return null;
  }
  const workdir = input["workdir"];
  const timeout = input["timeout"];
  const background = input["background"];
  if (!isValidShellOptions(workdir, timeout, background, commandCharacters)) {
    coverage.unavailableMethodInputs++;
    return null;
  }
  const category = discovery(command);
  if (category) coverage.classifiedShellCalls++;
  return { category, key: JSON.stringify([tool, command, workdir, timeout, background]) };
}

function isValidReadBound(value: unknown) {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

function extractReadDiscovery(
  tool: string,
  input: Record<string, unknown>,
  coverage: DiscoveryCounters,
  commandCharacters: number,
) {
  const path = input["path"];
  const offset = input["offset"];
  const limit = input["limit"];
  const invalid =
    typeof path !== "string" ||
    path.length > commandCharacters ||
    !isValidReadBound(offset) ||
    !isValidReadBound(limit) ||
    (typeof limit === "number" && limit > 2_000);
  if (invalid) {
    coverage.unavailableMethodInputs++;
    return null;
  }
  return {
    category: configurationPath(path) ? ("config-discovery" as const) : null,
    key: JSON.stringify([tool, path, offset, limit]),
  };
}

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
