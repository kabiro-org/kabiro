import { eq } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { type ProjectSetupReadinessEntry, project as projectTable } from "#db/schema";
import type { WikiPageSnapshot } from "#domain/knowledge";
import type { createForgejoClient } from "#forge/forge";
import { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import {
  findReadableCodePaths,
  maximumReadableCodeBytes,
  readableCodePath,
  readCodePage,
} from "./code-read";
import { codeReadInput, codeReadResult } from "./contracts";
import { kabiroForgeSource } from "./forge-source";

type RepositoryFile = { path: string; sha: string; size: number };

export function createBoundedAsyncCache<T>(options: {
  maxEntries: number;
  maxTotalBytes?: number;
  measureBytes?: (value: T) => number;
}) {
  const entries = new Map<string, { promise: Promise<T>; bytes: number }>();
  let totalBytes = 0;

  function evictOldest() {
    while (
      entries.size > options.maxEntries ||
      (options.maxTotalBytes !== undefined && totalBytes > options.maxTotalBytes)
    ) {
      const oldest = entries.entries().next().value;
      if (!oldest) break;
      totalBytes -= oldest[1].bytes;
      entries.delete(oldest[0]);
    }
  }

  return {
    get(
      key: string,
      load: () => Promise<T>,
      maxEntry?: { bytes: number; error: string },
    ): Promise<T> {
      const cached = entries.get(key);
      if (cached) return cached.promise;
      const entry = { promise: Promise.resolve() as Promise<T>, bytes: 0 };
      entry.promise = load()
        .then((value) => {
          const bytes = options.measureBytes ? options.measureBytes(value) : 0;
          if (maxEntry && bytes > maxEntry.bytes) throw new Error(maxEntry.error);
          if (entries.get(key) === entry) {
            entry.bytes = bytes;
            totalBytes += bytes;
            evictOldest();
          }
          return value;
        })
        .catch((cause: unknown) => {
          if (entries.get(key) === entry) {
            totalBytes -= entry.bytes;
            entries.delete(key);
          }
          throw cause;
        });
      entries.set(key, entry);
      if (entries.size > options.maxEntries) evictOldest();
      return entry.promise;
    },
  };
}

/** Read-only source caches. Keys include repository identity; failed reads are never retained. */
export function createRepositoryKnowledgeCache() {
  const inventories = createBoundedAsyncCache<RepositoryFile[]>({ maxEntries: 32 });
  const contents = createBoundedAsyncCache<string>({
    maxEntries: 512,
    maxTotalBytes: 16 * 1024 * 1024,
    measureBytes: (text) => new TextEncoder().encode(text).byteLength,
  });

  return {
    inventory(repository: string, commit: string, load: () => Promise<RepositoryFile[]>) {
      return inventories.get(`${repository}:${commit}`, load);
    },
    content(
      repository: string,
      blob: string,
      load: () => Promise<string>,
      maximumFileBytes = 250_000,
    ) {
      // A paginated source read cannot make a stricter document read inherit
      // its larger admission limit, including concurrent reads of the same blob.
      return contents.get(`${repository}:${blob}:${maximumFileBytes}`, load, {
        bytes: maximumFileBytes,
        error: "Repository document exceeds the readable size limit",
      });
    },
  };
}

export type KnowledgeDatabase = ReturnType<typeof createDatabase>;
export type RepositoryReader = Pick<
  ReturnType<typeof createForgejoClient>,
  "getDefaultBranch" | "listFiles" | "getFileInfo"
>;
export type ForgeOrigin = {
  apiURL: string;
  publicURL: string | undefined;
  owner: string;
};

const SKIPPED_ANALYSIS_DIRS = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".astro",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  "target",
  "__pycache__",
  ".venv",
  "venv",
]);
const SKIPPED_ANALYSIS_FILE =
  /(^|\/)(?:\.env(?:\.[^/]*)?|package-lock\.json|pnpm-lock\.yaml|npm-shrinkwrap\.json|go\.sum|[^/]+\.lock|.*\.min\.(?:[jt]s|css)|.*\.map)$/i;
const SEED_CANDIDATE_FILE =
  /(^|\/)(?:readme(?:\.mdx?)?|package\.json|go\.mod|pyproject\.toml|cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|mix\.exs|package\.swift|pubspec\.yaml|deno\.jsonc?|makefile|justfile|dockerfile|containerfile|system\.json|main\.[a-z]+|index\.[jt]sx?)$/i;

export function repositoryTitle(path: string) {
  return (
    path
      .split("/")
      .at(-1)
      ?.replace(/\.(md|mdx)$/i, "")
      .replaceAll(/[-_]+/g, " ") ?? path
  );
}

export function isMarkdownDocument(file: { path: string; size: number }) {
  return /\.mdx?$/i.test(file.path) && file.size <= 250_000;
}

type KnowledgeGenerationState = "pending" | "running" | "succeeded" | "failed";

export type KnowledgeGenerationRecord = {
  id: string;
  projectId: string;
  state: KnowledgeGenerationState;
  sourceCommitSha: string;
  pageCount: number | null;
  conflictCount: number | null;
  failure: string | null;
  createdBy: string;
  modelId: string | null;
  attemptId: string | null;
  modelConnectionId: string | null;
  modelConnectionVersion: number | null;
  progress: Record<string, unknown> | null;
  revisionIds?: string[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

type KnowledgeSourceUpdateState = "create-intended" | "ready" | "failed";

export type KnowledgeSourceUpdateRecord = {
  id: string;
  projectId: string;
  state: KnowledgeSourceUpdateState;
  targetUrl: string;
  hookId: number | null;
  eventVersion: string;
  handledVersion: string;
  nextAttemptAt: string;
  error: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ProjectKnowledgeState = {
  generations: KnowledgeGenerationRecord[];
  sourceUpdates: KnowledgeSourceUpdateRecord[];
};

const MAX_RETAINED_GENERATIONS = 20;
const MAX_RETAINED_SOURCE_UPDATES = 20;

export function parseKnowledgeState(raw: unknown): ProjectKnowledgeState {
  const value =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const generations = Array.isArray(value["generations"])
    ? (value["generations"] as KnowledgeGenerationRecord[])
    : [];
  const sourceUpdates = Array.isArray(value["sourceUpdates"])
    ? (value["sourceUpdates"] as KnowledgeSourceUpdateRecord[])
    : [];
  return { generations: [...generations], sourceUpdates: [...sourceUpdates] };
}

export function pruneKnowledgeState(state: ProjectKnowledgeState): ProjectKnowledgeState {
  const generations = pruneGenerations(state.generations);
  const sourceUpdates = pruneSourceUpdates(state.sourceUpdates);
  return { generations, sourceUpdates };
}

function pruneGenerations(list: readonly KnowledgeGenerationRecord[]): KnowledgeGenerationRecord[] {
  if (list.length <= MAX_RETAINED_GENERATIONS) return [...list];
  const indexed = list.map((entry, index) => ({
    entry,
    index,
    time: Date.parse(entry.createdAt) || 0,
  }));
  const activeIds = new Set(
    indexed
      .filter(({ entry }) => entry.state === "pending" || entry.state === "running")
      .map(({ entry }) => entry.id),
  );
  const recentIds = new Set(
    [...indexed]
      .sort((a, b) => b.time - a.time || b.index - a.index)
      .slice(0, MAX_RETAINED_GENERATIONS)
      .map(({ entry }) => entry.id),
  );
  return list.filter((entry) => activeIds.has(entry.id) || recentIds.has(entry.id));
}

function pruneSourceUpdates(
  list: readonly KnowledgeSourceUpdateRecord[],
): KnowledgeSourceUpdateRecord[] {
  if (list.length <= MAX_RETAINED_SOURCE_UPDATES) return [...list];
  const indexed = list.map((entry, index) => ({
    entry,
    index,
    time: Date.parse(entry.updatedAt) || 0,
  }));
  const keepIds = new Set(
    [...indexed]
      .sort((a, b) => b.time - a.time || b.index - a.index)
      .slice(0, MAX_RETAINED_SOURCE_UPDATES)
      .map(({ entry }) => entry.id),
  );
  return list.filter(
    (entry) =>
      keepIds.has(entry.id) ||
      entry.state === "create-intended" ||
      BigInt(entry.handledVersion || "0") < BigInt(entry.eventVersion || "0"),
  );
}

function latestSucceededCommitSha(
  generations: readonly KnowledgeGenerationRecord[],
): string | undefined {
  let commit: string | undefined;
  let latestCompletedAt = -Infinity;
  for (const generation of generations) {
    if (generation.state !== "succeeded") continue;
    const completedAt = generation.completedAt ? Date.parse(generation.completedAt) : 0;
    if (commit === undefined || completedAt >= latestCompletedAt) {
      commit = generation.sourceCommitSha;
      latestCompletedAt = completedAt;
    }
  }
  return commit;
}

export function latestKnowledgeGeneration(
  generations: readonly KnowledgeGenerationRecord[],
): KnowledgeGenerationRecord | undefined {
  let latest: KnowledgeGenerationRecord | undefined;
  let latestTime = -Infinity;
  for (const entry of generations) {
    const time = Date.parse(entry.createdAt) || 0;
    if (!latest || time >= latestTime) {
      latest = entry;
      latestTime = time;
    }
  }
  return latest;
}

export type KnowledgeDb = KnowledgeDatabase["db"] | ReturnType<typeof drizzleTransaction>;

export async function readProjectKnowledgeState(
  db: KnowledgeDb,
  projectID: string,
): Promise<ProjectKnowledgeState> {
  const [row] = await db
    .select({ knowledgeState: projectTable.knowledgeState })
    .from(projectTable)
    .where(eq(projectTable.id, projectID));
  return parseKnowledgeState(row?.knowledgeState);
}

export function settleWikiSetupReadiness(
  setupReadiness: Record<string, ProjectSetupReadinessEntry> | null | undefined,
  generations: readonly KnowledgeGenerationRecord[],
  now: string,
): Record<string, ProjectSetupReadinessEntry> | null {
  const wiki = setupReadiness?.["wiki"];
  if (wiki?.state !== "running") return null;
  const opID = typeof wiki.result?.["operationId"] === "string" ? wiki.result["operationId"] : null;
  if (!opID) return null;
  const gen = generations.find((entry) => entry.id === opID);
  if (!gen || (gen.state !== "succeeded" && gen.state !== "failed")) return null;
  return {
    ...setupReadiness,
    wiki: {
      ...wiki,
      state: gen.state === "succeeded" ? "ready" : "failed",
      error: gen.state === "failed" ? "Wiki generation needs retry." : null,
      completedAt: now,
      updatedAt: now,
    },
  };
}

export async function mutateProjectKnowledgeState<T>(
  database: KnowledgeDatabase,
  projectID: string,
  mutate: (
    state: ProjectKnowledgeState,
  ) => { state: ProjectKnowledgeState; result: T } | { skip: true; result: T },
  options?: { tx?: KnowledgeDb; lock?: "no key update" | "update" },
): Promise<T | undefined> {
  const run = async (db: KnowledgeDb): Promise<T | undefined> => {
    const [row] = await db
      .select({
        knowledgeState: projectTable.knowledgeState,
        setupReadiness: projectTable.setupReadiness,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID))
      .for(options?.lock ?? "no key update");
    if (!row) return undefined;
    const outcome = mutate(parseKnowledgeState(row.knowledgeState));
    if ("skip" in outcome) return outcome.result;
    const pruned = pruneKnowledgeState(outcome.state);
    const settledReadiness = settleWikiSetupReadiness(
      row.setupReadiness,
      pruned.generations,
      new Date().toISOString(),
    );
    await db
      .update(projectTable)
      .set({
        knowledgeState: pruned,
        ...(settledReadiness ? { setupReadiness: settledReadiness } : {}),
      })
      .where(eq(projectTable.id, projectID));
    await notifyInvalidation(
      db,
      settledReadiness
        ? [
            { projectId: projectID, scope: "knowledge" },
            { projectId: projectID, scope: "lifecycle" },
          ]
        : { projectId: projectID, scope: "knowledge" },
    );
    return outcome.result;
  };
  return options?.tx
    ? run(options.tx)
    : database.client.begin((transaction) => run(drizzleTransaction(transaction)));
}

export function createKnowledgeRepository(
  database: KnowledgeDatabase,
  reader: RepositoryReader,
  forgeOrigin: ForgeOrigin,
  providedAccess?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment">,
) {
  const access = providedAccess ?? createAccessController(database);
  const repositoryCache = createRepositoryKnowledgeCache();

  async function project(projectID: string) {
    const rows = await database.db
      .select({
        id: projectTable.id,
        name: projectTable.name,
        repositoryURL: projectTable.repositoryUrl,
        defaultBranch: projectTable.defaultBranch,
        actorTemplatePath: projectTable.actorTemplatePath,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    const value = rows[0];
    if (!value) throw new Error("Project not found");
    const repository = kabiroForgeSource(
      value.repositoryURL,
      forgeOrigin.apiURL,
      forgeOrigin.owner,
      forgeOrigin.publicURL,
    );
    return { ...value, repository };
  }

  async function inventory(projectID: string, commitSha?: string) {
    const current = await project(projectID);
    const branch = commitSha
      ? { name: current.defaultBranch, headSha: commitSha }
      : await reader.getDefaultBranch(current.repository);
    if (branch.name !== current.defaultBranch)
      throw new Error("Project default branch does not match Forge");
    const files = await repositoryCache.inventory(current.repositoryURL, branch.headSha, () =>
      reader.listFiles(current.repository, branch.headSha),
    );
    return { project: current, commitSha: branch.headSha, files };
  }

  type InventorySnapshot = Awaited<ReturnType<typeof inventory>>;

  async function readVerifiedBlob(
    current: InventorySnapshot,
    path: string,
    expectedSha: string,
    mismatchMessage: string,
    options?: { maxBytes?: number; rejectNull?: boolean },
  ) {
    return repositoryCache.content(
      current.project.repositoryURL,
      expectedSha,
      async () => {
        const file = await reader.getFileInfo(current.project.repository, path, current.commitSha);
        if (file.sha !== expectedSha || (options?.rejectNull && file.content.includes("\0")))
          throw new Error(mismatchMessage);
        return file.content;
      },
      options?.maxBytes,
    );
  }

  async function documentContent(current: InventorySnapshot, path: string) {
    const entry = current.files.find((file) => file.path === path);
    if (!entry || !isMarkdownDocument(entry))
      throw new CommandError("not-found", "Repository document is unavailable at this revision.");
    const body = await readVerifiedBlob(
      current,
      path,
      entry.sha,
      "Repository document blob does not match its inventory",
    );
    return { entry, body };
  }

  async function verifyHead(
    repository: { owner: string; name: string },
    expectedCommitSha: string,
    message: string,
  ) {
    const head = await reader.getDefaultBranch(repository);
    if (head.headSha !== expectedCommitSha) throw new Error(message);
  }

  async function sourceBundle(projectID: string, commitSha: string, pages: WikiPageSnapshot[]) {
    const [current, knowledgeState] = await Promise.all([
      inventory(projectID, commitSha),
      readProjectKnowledgeState(database.db, projectID),
    ]);
    const previousCommit = latestSucceededCommitSha(knowledgeState.generations);
    const candidates = current.files.filter(
      (file) =>
        file.size <= 512_000 &&
        (file.path === current.project.actorTemplatePath || readableCodePath(file.path)) &&
        !file.path.split("/").some((part) => SKIPPED_ANALYSIS_DIRS.has(part)) &&
        !SKIPPED_ANALYSIS_FILE.test(file.path),
    );
    if (candidates.length > 16_000 || JSON.stringify(pages).length > 480_000)
      throw new Error("Project exceeds the bounded Wiki analysis size");
    const previousFiles = previousCommit ? (await inventory(projectID, previousCommit)).files : [];
    const old = new Map(previousFiles.map((file) => [file.path, file.sha]));
    const next = new Map(current.files.map((file) => [file.path, file.sha]));
    const changedPaths = [
      ...new Set([
        ...current.files.filter((file) => old.get(file.path) !== file.sha).map((file) => file.path),
        ...previousFiles.filter((file) => !next.has(file.path)).map((file) => file.path),
      ]),
    ];
    const read = new Map<string, { path: string; content: string }>();
    let bytes = 0;
    async function readFiles(paths: string[]) {
      if (paths.length > 8)
        throw new Error("Wiki source read is unavailable or exceeds its analysis bound");
      const missing: Array<{ path: string; entry: (typeof candidates)[number] }> = [];
      let projectedBytes = bytes;
      let projectedReads = read.size;
      for (const path of paths) {
        if (read.has(path) || missing.some((item) => item.path === path)) continue;
        const entry = candidates.find((file) => file.path === path);
        if (!entry || projectedReads >= 384 || projectedBytes + entry.size > 2_000_000)
          throw new Error("Wiki source read is unavailable or exceeds its analysis bound");
        projectedReads += 1;
        projectedBytes += entry.size;
        missing.push({ path, entry });
      }
      const loaded = await Promise.all(
        missing.map(async ({ path, entry }) => ({
          path,
          content: await readVerifiedBlob(
            current,
            path,
            entry.sha,
            "Wiki source blob changed unexpectedly",
          ),
        })),
      );
      for (const value of loaded) {
        bytes += new TextEncoder().encode(value.content).byteLength;
        if (bytes > 2_000_000) throw new Error("Wiki analysis exceeds its total source bound");
        read.set(value.path, value);
      }
      return paths.map((path) => {
        const value = read.get(path);
        if (!value)
          throw new Error("Wiki source read is unavailable or exceeds its analysis bound");
        return value;
      });
    }
    const nativePaths = new Set([current.project.actorTemplatePath, ".kabiro/system.json"]);
    // Structural breadth-first seeding: native Kabiro config and root manifests/README first,
    // then one shallow manifest/README per distinct top-level directory so no single folder
    // crowds out the rest of a multi-component repository.
    const eligible = candidates
      .filter((file) => nativePaths.has(file.path) || SEED_CANDIDATE_FILE.test(file.path))
      .sort(
        (left, right) =>
          Number(nativePaths.has(right.path)) - Number(nativePaths.has(left.path)) ||
          left.path.split("/").length - right.path.split("/").length ||
          left.path.localeCompare(right.path),
      );
    const initial: typeof eligible = [];
    const seenTopDirs = new Set<string>();
    const deferred: typeof eligible = [];
    for (const file of eligible) {
      const parts = file.path.split("/");
      const topDir = parts[0] ?? "";
      if (nativePaths.has(file.path) || parts.length === 1 || !seenTopDirs.has(topDir)) {
        if (!nativePaths.has(file.path) && parts.length > 1) seenTopDirs.add(topDir);
        initial.push(file);
      } else deferred.push(file);
      if (initial.length >= 8) break;
    }
    initial.push(...deferred.slice(0, Math.max(0, 8 - initial.length)));
    const sources = await readFiles(initial.map((file) => file.path));
    return {
      ...current,
      candidates,
      changedPaths,
      sources,
      readFiles,
      readPaths: () => new Set(read.keys()),
    };
  }

  return {
    inventory,
    documentContent,
    verifyHead,
    sourceBundle,
    async codePaths(projectID: string, query: string, userID: string, commitSha?: string) {
      await access.requireDevelopment(userID, projectID);
      const current = await inventory(projectID, commitSha);
      const matches = findReadableCodePaths(current.files, query);
      await access.requireDevelopment(userID, projectID);
      return {
        commitSha: current.commitSha,
        ...matches,
      };
    },
    async code(projectID: string, value: unknown, userID: string) {
      await access.requireDevelopment(userID, projectID);
      const input = codeReadInput.parse(value);
      const current = await inventory(projectID, input.commitSha);
      const entry = current.files.find((file) => file.path === input.path);
      if (!entry || entry.size > maximumReadableCodeBytes || !readableCodePath(input.path))
        throw new CommandError("not-found", "Code source is unavailable");
      const content = await readVerifiedBlob(
        current,
        input.path,
        entry.sha,
        "Code blob does not match its readable inventory",
        { maxBytes: Math.max(250_000, entry.size), rejectNull: true },
      );
      await access.requireDevelopment(userID, projectID);
      return codeReadResult.parse({
        ...input,
        ...readCodePage(content, input),
        url: `${current.project.repositoryURL.replace(/\.git$/, "")}/src/commit/${input.commitSha}/${input.path.split("/").map(encodeURIComponent).join("/")}`,
      });
    },
    async documents(projectID: string) {
      const current = await inventory(projectID);
      return {
        commitSha: current.commitSha,
        documents: current.files
          .filter(isMarkdownDocument)
          .map((file) => ({ ...file, title: repositoryTitle(file.path) }))
          .sort((left, right) => left.path.localeCompare(right.path)),
      };
    },
    async document(projectID: string, path: string) {
      if (!/\.mdx?$/i.test(path)) throw new Error("Repository Document must be Markdown");
      const current = await inventory(projectID);
      const { entry, body } = await documentContent(current, path);
      return {
        path,
        title: repositoryTitle(path),
        body,
        blobSha: entry.sha,
        commitSha: current.commitSha,
      };
    },
  };
}

export type KnowledgeRepository = ReturnType<typeof createKnowledgeRepository>;
