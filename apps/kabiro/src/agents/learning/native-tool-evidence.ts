import { isDeepStrictEqual } from "node:util";
import { buildBrowserToolCatalogue } from "#domain/agent-execution";
import type { LearningCase } from "#domain/learning";
import { candidateReviewToolCatalogue } from "#domain/review";
import { objectDigest, type PrivateObjects } from "../../platform/storage/objects";
import { readNativeSessionArchive } from "../agent/api";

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
type Evidence = LearningCase["evidence"][number];

const archiveLimits = {
  bytes: 2 * 1024 ** 2,
  chunks: 2,
  manifestBytes: 64 * 1024,
  deadlineMS: 5_000,
};
const limits = { messages: 256, parts: 2_048, commandCharacters: 4_096, equivalenceGroups: 8 };
const wordSet = (s: string) => new Set(s.split(" "));
const configFiles = wordSet(
  "actor-template.json system.json package.json tsconfig.json jsconfig.json .env .env.local .env.development .env.production vite.config.ts vite.config.js vite.config.mts vite.config.mjs compose.yaml compose.yml docker-compose.yml docker-compose.yaml Dockerfile",
);
const toolNames = wordSet(
  "shell bash read write edit patch glob grep list webfetch websearch task skill subagent question",
);
const excludedMessages = wordSet(
  "agent-switched model-switched location-switched synthetic system skill shell compaction idle",
);
const browserTools = new Set<string>(
  buildBrowserToolCatalogue.map(({ name }) => `kabiro_browser_${name}`),
);
const reviewTools = new Set<string>(
  candidateReviewToolCatalogue.map(({ name }) => `kabiro_browser_${name}`),
);

const asRec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const hash = (v: unknown) => objectDigest(new TextEncoder().encode(JSON.stringify(v)));
const isCfg = (path: string) => configFiles.has(path.slice(path.lastIndexOf("/") + 1));
const isPosInt = (v: unknown) =>
  v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v >= 1);

class ArchiveReadLimit extends Error {
  constructor(readonly reason: "archive-size-limit" | "archive-time-limit") {
    super(reason);
  }
}

function withinDeadline<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new ArchiveReadLimit("archive-time-limit"));
  return new Promise<T>((resolve, reject) => {
    const expired = () => reject(new ArchiveReadLimit("archive-time-limit"));
    signal.addEventListener("abort", expired, { once: true });
    promise.finally(() => signal.removeEventListener("abort", expired)).then(resolve, reject);
  });
}

async function readBoundedStream(
  objects: PrivateObjects,
  key: string,
  signal: AbortSignal,
  max: number,
) {
  const res = await withinDeadline(
    signal,
    objects.open(key).then((r) => {
      if (!signal.aborted) return r;
      void r.body?.cancel().catch(() => {});
      throw new ArchiveReadLimit("archive-time-limit");
    }),
  );
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > max) {
    void res.body?.cancel().catch(() => {});
    throw new ArchiveReadLimit("archive-size-limit");
  }
  if (!res.ok || !res.body) {
    void res.body?.cancel().catch(() => {});
    throw new Error("Saved archive object is unavailable");
  }
  const reader = res.body.getReader();
  const onAbort = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await withinDeadline(signal, reader.read());
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > max) throw new ArchiveReadLimit("archive-size-limit");
      chunks.push(chunk.value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    onAbort();
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function boundedArchiveObjects(objects: PrivateObjects) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), archiveLimits.deadlineMS);
  let reads = 0;
  let payloadBytes = 0;
  return {
    close: () => {
      clearTimeout(timer);
      abort.abort();
    },
    objects: {
      ...objects,
      async read(key: string) {
        if (abort.signal.aborted) throw new ArchiveReadLimit("archive-time-limit");
        const isManifest = ++reads === 1;
        if (reads > archiveLimits.chunks + 1) throw new ArchiveReadLimit("archive-size-limit");
        const max = isManifest
          ? archiveLimits.manifestBytes
          : Math.min(1024 ** 2, archiveLimits.bytes - payloadBytes);
        const bytes = await readBoundedStream(objects, key, abort.signal, max);
        if (!isManifest) {
          payloadBytes += bytes.byteLength;
          return bytes;
        }
        const v = asRec(JSON.parse(new TextDecoder().decode(bytes)));
        if (
          (typeof v["bytes"] === "number" && v["bytes"] > archiveLimits.bytes) ||
          (Array.isArray(v["chunks"]) && v["chunks"].length > archiveLimits.chunks)
        )
          throw new ArchiveReadLimit("archive-size-limit");
        return bytes;
      },
    },
  };
}

function classifyShell(command: string): DiscoveryCategory | null {
  if (!/^[\t A-Za-z0-9_./:=,+%@-]+$/.test(command)) return null;
  const exe = command.match(
    /^\s*(?:\/(?:usr\/)?s?bin\/)?(ss|netstat|lsof|ps|pgrep|cat)(?=\s|$)/,
  )?.[1];
  if (exe === "ps" || exe === "pgrep") return "process-discovery";
  if (
    exe === "ss" ||
    exe === "netstat" ||
    (exe === "lsof" && /\s-[a-zA-Z]*i(?:TCP|UDP|\b)/.test(command))
  )
    return "port-discovery";
  if (exe === "cat") {
    const args = command.trim().split(/\s+/).slice(1);
    if (args[0] === "--") args.shift();
    if (args.length === 1 && args[0] && !args[0].startsWith("-") && isCfg(args[0]))
      return "config-discovery";
  }
  return null;
}

const classifyTool = (name: unknown) =>
  typeof name !== "string"
    ? "other"
    : toolNames.has(name)
      ? name
      : browserTools.has(name)
        ? "browser"
        : reviewTools.has(name)
          ? "review"
          : "other";

function extractDiscovery(
  tool: string,
  input: Record<string, unknown>,
  cov: {
    classifiedShellCalls: number;
    oversizedShellInputs: number;
    unavailableMethodInputs: number;
  },
): { category: DiscoveryCategory | null; key: string } | null {
  if (tool === "shell" || tool === "bash") {
    const { command: cmd, workdir, timeout, background } = input;
    if (typeof cmd !== "string") {
      cov.unavailableMethodInputs++;
      return null;
    }
    if (cmd.length > limits.commandCharacters) {
      cov.oversizedShellInputs++;
      return null;
    }
    const bad =
      (workdir !== undefined &&
        (typeof workdir !== "string" || workdir.length > limits.commandCharacters)) ||
      (timeout !== undefined &&
        (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0)) ||
      (background !== undefined && typeof background !== "boolean");
    if (bad) {
      cov.unavailableMethodInputs++;
      return null;
    }
    const category = classifyShell(cmd);
    if (category) cov.classifiedShellCalls++;
    return { category, key: JSON.stringify([tool, cmd, workdir, timeout, background]) };
  }
  const { path, offset, limit } = input;
  if (
    typeof path !== "string" ||
    path.length > limits.commandCharacters ||
    !isPosInt(offset) ||
    !isPosInt(limit) ||
    (typeof limit === "number" && limit > 2_000)
  ) {
    cov.unavailableMethodInputs++;
    return null;
  }
  return {
    category: isCfg(path) ? "config-discovery" : null,
    key: JSON.stringify([tool, path, offset, limit]),
  };
}

const createCoverage = (earlierMessagesExcluded: number, turnMessages: number) => ({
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
});

function recordToolPart(
  part: Record<string, unknown>,
  tools: Map<string, ToolStats>,
  methods: Map<DiscoveryCategory, number>,
  groups: Map<string, DiscoveryGroup>,
  cov: ReturnType<typeof createCoverage>,
) {
  const tool = classifyTool(part["name"]);
  let entry = tools.get(tool);
  if (!entry) {
    entry = { tool, calls: 0, completed: 0, failed: 0, unknown: 0, timed: 0, elapsedMS: 0 };
    tools.set(tool, entry);
  }
  cov.toolCalls++;
  if (tool === "other") cov.unclassifiedToolCalls++;
  entry.calls++;

  const state = asRec(part["state"]);
  const status = state["status"];
  if (status === "completed") entry.completed++;
  else if (status === "error") entry.failed++;
  else entry.unknown++;

  if (status === "completed" || status === "error") {
    const { created, completed } = asRec(part["time"]);
    if (
      typeof created === "number" &&
      typeof completed === "number" &&
      Number.isSafeInteger(created) &&
      Number.isSafeInteger(completed) &&
      created >= 0 &&
      completed >= created &&
      Number.isSafeInteger(entry.elapsedMS + (completed - created))
    ) {
      entry.timed++;
      entry.elapsedMS += completed - created;
    }
  }

  const isShell = tool === "shell" || tool === "bash";
  if (isShell) cov.shellCalls++;
  if (!isShell && tool !== "read") return;
  if (status !== "completed" && status !== "error") {
    cov.unavailableMethodInputs++;
    return;
  }
  const found = extractDiscovery(tool, asRec(state["input"]), cov);
  if (!found?.category) return;
  methods.set(found.category, (methods.get(found.category) ?? 0) + 1);
  const g = groups.get(found.key) ?? {
    category: found.category,
    id: groups.size,
    calls: 0,
    completed: 0,
    failed: 0,
  };
  groups.set(found.key, g);
  g.calls++;
  if (status === "completed") g.completed++;
  else g.failed++;
}

function inspectTurnMessages(turn: unknown[], start: number) {
  const tools = new Map<string, ToolStats>();
  const methods = new Map<DiscoveryCategory, number>();
  const groups = new Map<string, DiscoveryGroup>();
  const cov = createCoverage(start, turn.length);

  for (const message of turn.slice(0, limits.messages)) {
    cov.inspectedMessages++;
    const v = asRec(message);
    if (typeof v["type"] === "string" && excludedMessages.has(v["type"])) {
      cov.excludedMessages++;
      continue;
    }
    if (v["type"] !== "assistant" || !Array.isArray(v["content"])) {
      cov.unclassifiedMessages++;
      continue;
    }
    const take = Math.min(v["content"].length, limits.parts - cov.inspectedParts);
    cov.omittedParts += v["content"].length - take;
    for (const raw of v["content"].slice(0, take)) {
      cov.inspectedParts++;
      const part = asRec(raw);
      if (part["type"] === "text" || part["type"] === "reasoning") continue;
      if (part["type"] !== "tool") cov.unclassifiedParts++;
      else recordToolPart(part, tools, methods, groups, cov);
    }
  }

  cov.inventoryComplete =
    !cov.omittedMessages &&
    !cov.omittedParts &&
    !cov.unclassifiedMessages &&
    !cov.unclassifiedParts;
  cov.toolClassificationComplete = cov.inventoryComplete && !cov.unclassifiedToolCalls;
  cov.methodInputsComplete =
    cov.inventoryComplete && !cov.oversizedShellInputs && !cov.unavailableMethodInputs;
  return { tools, methods, groups, coverage: cov };
}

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
    const expected = {
      turnID,
      runtimeAttemptID: saved.runtimeAttemptID,
      sessionID: saved.sessionID,
      promptID: saved.promptID,
      throughMessageID: saved.throughMessageID,
    };
    if (
      saved.turnID !== turnID ||
      manifest.producer.version !== saved.producerVersion ||
      !isDeepStrictEqual(manifest.checkpoint, expected) ||
      !isDeepStrictEqual(manifest.source, saved.source)
    )
      return unknown("saved-checkpoint-unavailable");

    const start = native.messages.findIndex((m) => asRec(m)["id"] === saved.promptID);
    if (start < 0 || asRec(native.messages[start])["type"] !== "user")
      return unknown("saved-checkpoint-unavailable");
    const turn = native.messages.slice(start + 1);
    const hasStop = turn.some((m) => {
      const v = asRec(m);
      const done = asRec(v["time"])["completed"];
      return (
        v["type"] === "assistant" &&
        v["finish"] === "stop" &&
        typeof done === "number" &&
        Number.isFinite(done)
      );
    });
    if (turn.some((m) => asRec(m)["type"] === "user") || !hasStop)
      return unknown("saved-checkpoint-unavailable");

    const { tools, methods, groups, coverage } = inspectTurnMessages(turn, start);
    const ranked = [...groups.values()].sort((a, b) => b.calls - a.calls || a.id - b.id);
    const visible = ranked.slice(0, limits.equivalenceGroups);
    const omit = (g: DiscoveryGroup) => {
      coverage.omittedEquivalenceGroups++;
      coverage.omittedEquivalenceCalls += g.calls;
    };
    for (const g of ranked.slice(limits.equivalenceGroups)) omit(g);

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
        .map((e) => ({ ...e, elapsedMS: e.timed ? e.elapsedMS : null })),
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
    const serialize = () => {
      for (const m of packet.methods)
        m.groups = visible
          .filter((g) => g.category === m.category)
          .map(({ category: _, ...rest }) => rest);
      return JSON.stringify(packet);
    };
    let body = serialize();
    while (Buffer.byteLength(body) > nativeToolEvidenceMaximumBytes && visible.length) {
      const g = visible.pop();
      if (g) omit(g);
      body = serialize();
    }
    if (Buffer.byteLength(body) > nativeToolEvidenceMaximumBytes)
      return unknown("projection-exceeds-bound");
    return {
      id,
      kind: "artifact",
      body,
      truncated:
        !coverage.inventoryComplete ||
        !coverage.methodInputsComplete ||
        coverage.omittedEquivalenceGroups > 0,
    };
  } catch (cause) {
    return unknown(
      cause instanceof ArchiveReadLimit ? cause.reason : "saved-checkpoint-unavailable",
    );
  } finally {
    bounded.close();
  }
}
