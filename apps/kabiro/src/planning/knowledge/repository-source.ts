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

export function createAsyncCache<T>(maxEntries: number, maxBytes?: number) {
  const entries = new Map<string, { promise: Promise<T>; bytes: number }>();
  let totalBytes = 0;
  const evict = () => {
    while (entries.size > maxEntries || (maxBytes !== undefined && totalBytes > maxBytes)) {
      const oldest = entries.entries().next().value;
      if (!oldest) break;
      totalBytes -= oldest[1].bytes;
      entries.delete(oldest[0]);
    }
  };
  return (
    key: string,
    load: () => Promise<T>,
    measure?: { bytes: (v: T) => number; limit?: number; error?: string },
  ): Promise<T> => {
    const cached = entries.get(key);
    if (cached) return cached.promise;
    const entry = { promise: Promise.resolve() as Promise<T>, bytes: 0 };
    entry.promise = load()
      .then((value) => {
        const bytes = measure ? measure.bytes(value) : 0;
        if (measure?.limit !== undefined && bytes > measure.limit)
          throw new Error(measure.error ?? "Entry exceeds size limit");
        if (entries.get(key) === entry) {
          entry.bytes = bytes;
          totalBytes += bytes;
          evict();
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
    evict();
    return entry.promise;
  };
}

export type KnowledgeDatabase = ReturnType<typeof createDatabase>;
export type RepositoryReader = Pick<
  ReturnType<typeof createForgejoClient>,
  "getDefaultBranch" | "listFiles" | "getFileInfo"
> &
  Partial<Pick<ReturnType<typeof createForgejoClient>, "getDefaultBranchCached">>;
export type ForgeOrigin = { apiURL: string; publicURL: string | undefined; owner: string };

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

export const repositoryTitle = (path: string) =>
  path
    .split("/")
    .at(-1)
    ?.replace(/\.(md|mdx)$/i, "")
    .replaceAll(/[-_]+/g, " ") ?? path;

export const isMarkdownDocument = (file: { path: string; size: number }) =>
  /\.mdx?$/i.test(file.path) && file.size <= 250_000;

export type KnowledgeGenerationRecord = {
  id: string;
  projectId: string;
  state: "pending" | "running" | "succeeded" | "failed";
  sourceCommitSha: string;
  pageCount: number | null;
  failure: string | null;
  createdBy: string;
  automatic?: boolean;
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

export type KnowledgeSourceUpdateRecord = {
  id: string;
  projectId: string;
  state: "ready" | "failed";
  targetUrl: string;
  hookId: number | null;
  configDigest?: string | null;
  eventVersion: string;
  handledVersion: string;
  nextAttemptAt: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ProjectKnowledgeState = {
  generation: KnowledgeGenerationRecord | null;
  lastSucceededCommitSha: string | null;
  sourceUpdate: KnowledgeSourceUpdateRecord | null;
};

export function parseKnowledgeState(raw: unknown): ProjectKnowledgeState {
  const value =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  // Read single-object format; fall back seamlessly to legacy arrays if seeded by older fixtures.
  const legacyGens = Array.isArray(value["generations"])
    ? (value["generations"] as KnowledgeGenerationRecord[])
    : [];
  const generation =
    value["generation"] && typeof value["generation"] === "object"
      ? (value["generation"] as KnowledgeGenerationRecord)
      : (legacyGens.at(-1) ?? null);
  const lastSucceededCommitSha =
    typeof value["lastSucceededCommitSha"] === "string"
      ? value["lastSucceededCommitSha"]
      : (legacyGens.findLast((g) => g.state === "succeeded")?.sourceCommitSha ??
        (generation?.state === "succeeded" ? generation.sourceCommitSha : null));
  const legacyUpdates = Array.isArray(value["sourceUpdates"])
    ? (value["sourceUpdates"] as KnowledgeSourceUpdateRecord[])
    : [];
  const sourceUpdate =
    value["sourceUpdate"] && typeof value["sourceUpdate"] === "object"
      ? (value["sourceUpdate"] as KnowledgeSourceUpdateRecord)
      : (legacyUpdates.at(-1) ?? null);
  return { generation, lastSucceededCommitSha, sourceUpdate };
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
  generation: KnowledgeGenerationRecord | null | readonly KnowledgeGenerationRecord[],
  now: string,
): Record<string, ProjectSetupReadinessEntry> | null {
  const wiki = setupReadiness?.["wiki"];
  const opID =
    wiki?.state === "running" && typeof wiki.result?.["operationId"] === "string"
      ? wiki.result["operationId"]
      : null;
  const gen = !opID
    ? undefined
    : Array.isArray(generation)
      ? generation.find((e) => e.id === opID)
      : generation && (generation as KnowledgeGenerationRecord).id === opID
        ? (generation as KnowledgeGenerationRecord)
        : undefined;
  if (!wiki || !gen || (gen.state !== "succeeded" && gen.state !== "failed")) return null;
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
    const settledReadiness = settleWikiSetupReadiness(
      row.setupReadiness,
      outcome.state.generation,
      new Date().toISOString(),
    );
    await db
      .update(projectTable)
      .set({
        knowledgeState: outcome.state,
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

function selectSeedFiles(
  candidates: readonly RepositoryFile[],
  nativePaths: ReadonlySet<string>,
): RepositoryFile[] {
  const eligible = candidates
    .filter((f) => nativePaths.has(f.path) || SEED_CANDIDATE_FILE.test(f.path))
    .sort(
      (l, r) =>
        Number(nativePaths.has(r.path)) - Number(nativePaths.has(l.path)) ||
        l.path.split("/").length - r.path.split("/").length ||
        l.path.localeCompare(r.path),
    );
  const initial: RepositoryFile[] = [];
  const seenTopDirs = new Set<string>();
  const deferred: RepositoryFile[] = [];
  for (const file of eligible) {
    const parts = file.path.split("/");
    const topDir = parts[0] ?? "";
    if (nativePaths.has(file.path) || parts.length === 1 || !seenTopDirs.has(topDir)) {
      if (!nativePaths.has(file.path) && parts.length > 1) seenTopDirs.add(topDir);
      initial.push(file);
    } else deferred.push(file);
    if (initial.length >= 8) break;
  }
  return [...initial, ...deferred.slice(0, Math.max(0, 8 - initial.length))];
}

export function createKnowledgeRepository(
  database: KnowledgeDatabase,
  reader: RepositoryReader,
  forgeOrigin: ForgeOrigin,
  providedAccess?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment">,
) {
  const access = providedAccess ?? createAccessController(database);
  const inventories = createAsyncCache<RepositoryFile[]>(32);
  const contents = createAsyncCache<string>(512, 16 * 1024 * 1024);

  async function inventory(projectID: string, commitSha?: string) {
    const [value] = await database.db
      .select({
        id: projectTable.id,
        name: projectTable.name,
        repositoryURL: projectTable.repositoryUrl,
        defaultBranch: projectTable.defaultBranch,
        actorTemplatePath: projectTable.actorTemplatePath,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!value) throw new Error("Project not found");
    const repository = kabiroForgeSource(
      value.repositoryURL,
      forgeOrigin.apiURL,
      forgeOrigin.owner,
      forgeOrigin.publicURL,
    );
    const current = { ...value, repository };
    const branch = commitSha
      ? { name: current.defaultBranch, headSha: commitSha }
      : typeof reader.getDefaultBranchCached === "function"
        ? await reader.getDefaultBranchCached(repository)
        : await reader.getDefaultBranch(repository);
    if (branch.name !== current.defaultBranch)
      throw new Error("Project default branch does not match Forge");
    const files = await inventories(`${current.repositoryURL}:${branch.headSha}`, () =>
      reader.listFiles(repository, branch.headSha),
    );
    const fileByPath = new Map(files.map((file) => [file.path, file]));
    return { project: current, commitSha: branch.headSha, files, fileByPath };
  }

  type InventorySnapshot = Awaited<ReturnType<typeof inventory>>;

  const readBlob = (
    current: InventorySnapshot,
    path: string,
    expectedSha: string,
    options?: { maxBytes?: number; rejectNull?: boolean },
  ) => {
    const limit = options?.maxBytes ?? 250_000;
    return contents(
      `${current.project.repositoryURL}:${expectedSha}:${limit}`,
      async () => {
        const file = await reader.getFileInfo(current.project.repository, path, current.commitSha);
        if (options?.rejectNull && file.content.includes("\0"))
          throw new Error("Code source contains binary null bytes");
        return file.content;
      },
      {
        bytes: (text) => Buffer.byteLength(text),
        limit,
        error: "Repository document exceeds the readable size limit",
      },
    );
  };

  async function documentContent(current: InventorySnapshot, path: string) {
    const entry = current.fileByPath.get(path);
    if (!entry || !isMarkdownDocument(entry))
      throw new CommandError("not-found", "Repository document is unavailable at this revision.");
    return { entry, body: await readBlob(current, path, entry.sha) };
  }

  async function verifyHead(
    repository: { owner: string; name: string },
    expectedCommitSha: string,
    message: string,
  ) {
    if ((await reader.getDefaultBranch(repository)).headSha !== expectedCommitSha)
      throw new Error(message);
  }

  async function sourceBundle(projectID: string, commitSha: string, pages: WikiPageSnapshot[]) {
    const currentPromise = inventory(projectID, commitSha);
    currentPromise.catch(() => undefined);
    const { lastSucceededCommitSha: previousCommit } = await readProjectKnowledgeState(
      database.db,
      projectID,
    );
    const [current, previous] = await Promise.all([
      currentPromise,
      previousCommit
        ? previousCommit === commitSha
          ? currentPromise
          : inventory(projectID, previousCommit)
        : Promise.resolve(undefined),
    ]);
    const candidates = current.files.filter(
      (f) =>
        f.size <= 512_000 &&
        (f.path === current.project.actorTemplatePath || readableCodePath(f.path)) &&
        !f.path.split("/").some((p) => SKIPPED_ANALYSIS_DIRS.has(p)) &&
        !SKIPPED_ANALYSIS_FILE.test(f.path),
    );
    if (candidates.length > 16_000 || JSON.stringify(pages).length > 480_000)
      throw new Error("Project exceeds the bounded Wiki analysis size");
    const previousFiles = previous?.files ?? [];
    const old = new Map(previousFiles.map((f) => [f.path, f.sha]));
    const next = new Map(current.files.map((f) => [f.path, f.sha]));
    const changedPaths = [
      ...new Set([
        ...current.files.filter((f) => old.get(f.path) !== f.sha).map((f) => f.path),
        ...previousFiles.filter((f) => !next.has(f.path)).map((f) => f.path),
      ]),
    ];
    const candidateByPath = new Map(candidates.map((file) => [file.path, file]));
    const read = new Map<string, { path: string; content: string }>();
    let bytes = 0;
    async function readFiles(paths: string[]) {
      const boundErr = "Wiki source read is unavailable or exceeds its analysis bound";
      if (paths.length > 8) throw new Error(boundErr);
      const missing: Array<{ path: string; entry: (typeof candidates)[number] }> = [];
      const missingPaths = new Set<string>();
      let projBytes = bytes;
      let projReads = read.size;
      for (const path of paths) {
        if (read.has(path) || missingPaths.has(path)) continue;
        const entry = candidateByPath.get(path);
        if (!entry || projReads >= 384 || projBytes + entry.size > 2_000_000)
          throw new Error(boundErr);
        projReads += 1;
        projBytes += entry.size;
        missingPaths.add(path);
        missing.push({ path, entry });
      }
      const fetched = await Promise.all(
        missing.map(async ({ path, entry }) => ({
          path,
          content: await readBlob(current, path, entry.sha),
        })),
      );
      for (const v of fetched.filter((item) => !read.has(item.path))) {
        bytes += Buffer.byteLength(v.content);
        if (bytes > 2_000_000) throw new Error("Wiki analysis exceeds its total source bound");
        read.set(v.path, v);
      }
      return paths.map((path) => {
        const value = read.get(path);
        if (!value) throw new Error(boundErr);
        return value;
      });
    }
    const nativePaths = new Set([current.project.actorTemplatePath, ".kabiro/system.json"]);
    const initial = selectSeedFiles(candidates, nativePaths);
    return {
      ...current,
      candidates,
      changedPaths,
      sources: await readFiles(initial.map((f) => f.path)),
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
      return { commitSha: current.commitSha, ...findReadableCodePaths(current.files, query) };
    },
    async code(projectID: string, value: unknown, userID: string) {
      await access.requireDevelopment(userID, projectID);
      const input = codeReadInput.parse(value);
      const current = await inventory(projectID, input.commitSha);
      const entry = current.fileByPath.get(input.path);
      if (!entry || entry.size > maximumReadableCodeBytes || !readableCodePath(input.path))
        throw new CommandError("not-found", "Code source is unavailable");
      const content = await readBlob(current, input.path, entry.sha, {
        maxBytes: Math.max(250_000, entry.size),
        rejectNull: true,
      });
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
          .map((f) => ({ ...f, title: repositoryTitle(f.path) }))
          .sort((l, r) => l.path.localeCompare(r.path)),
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
