import { and, eq, type SQL } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project as P } from "#db/schema";
import type { WikiGenerationProgress, WikiPageSnapshot } from "#domain/knowledge";
import type { createForgejoClient } from "#forge/forge";
import { projectDevelopmentAuthorityIn as requireDev } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  findReadableCodePaths as findCodePaths,
  maximumReadableCodeBytes as MAX_CODE_BYTES,
  readableCodePath,
  readCodePage,
} from "./code-read";
import { codeReadInput, type codeReadResult } from "./contracts";
import { kabiroForgeSource } from "./forge-source";

type RepositoryFile = { path: string; sha: string; size: number };
export type KnowledgeDatabase = ReturnType<typeof createDatabase>;
export type KnowledgeDb = DbExecutor;
export type RepositoryReader = Pick<
  ReturnType<typeof createForgejoClient>,
  "getDefaultBranch" | "listFiles" | "getFileInfo"
>;

const SKIPPED_DIRS = new Set(
  "node_modules vendor dist build .git .next .nuxt .output .astro .svelte-kit .turbo .cache coverage target __pycache__ .venv venv".split(
    " ",
  ),
);
const SKIPPED_FILE =
  /(^|\/)(?:\.env(?:\.[^/]*)?|package-lock\.json|pnpm-lock\.yaml|npm-shrinkwrap\.json|go\.sum|[^/]+\.lock|.*\.min\.(?:[jt]s|css)|.*\.map)$/i;
const SEED_FILE =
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
  progress: WikiGenerationProgress | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export const knowledgeStateColumns = {
  wikiGenerationId: P.wikiGenerationId,
  wikiGenerationState: P.wikiGenerationState,
  wikiGeneration: P.wikiGeneration,
  wikiLastCommitSha: P.wikiLastCommitSha,
} as const;

export function parseKnowledgeState(
  raw: Partial<Pick<typeof P.$inferSelect, keyof typeof knowledgeStateColumns>> | null | undefined,
) {
  const wg = raw?.wikiGeneration;
  const gen =
    wg && typeof wg === "object" && !Array.isArray(wg)
      ? ({
          ...(wg as KnowledgeGenerationRecord),
          ...(raw?.wikiGenerationId && { id: raw.wikiGenerationId }),
          ...(raw?.wikiGenerationState && { state: raw.wikiGenerationState }),
        } satisfies KnowledgeGenerationRecord)
      : null;
  return {
    generation: gen,
    lastSucceededCommitSha:
      raw?.wikiLastCommitSha ?? (gen?.state === "succeeded" ? gen.sourceCommitSha : null),
  };
}

export async function readProjectKnowledgeState(db: KnowledgeDb, projectID: string) {
  const [row] = await db.select(knowledgeStateColumns).from(P).where(eq(P.id, projectID));
  return parseKnowledgeState(row);
}

export async function writeWikiGenerationIn(
  db: KnowledgeDb,
  projectID: string,
  generation: KnowledgeGenerationRecord,
  options?: {
    lastSucceededCommitSha?: string | null | undefined;
    where?: SQL | undefined;
    notifyLifecycle?: boolean | undefined;
  },
): Promise<boolean> {
  const where = options?.where ? and(eq(P.id, projectID), options.where) : eq(P.id, projectID);
  const [updated] = await db
    .update(P)
    .set({
      wikiGenerationId: generation.id,
      wikiGenerationState: generation.state,
      wikiGeneration: generation as unknown as Record<string, unknown>,
      ...(options?.lastSucceededCommitSha !== undefined && {
        wikiLastCommitSha: options.lastSucceededCommitSha,
      }),
    })
    .where(where)
    .returning({ id: P.id });
  if (!updated) return false;
  const ev = { projectId: projectID, scope: "knowledge" as const };
  await notifyInvalidation(
    db,
    options?.notifyLifecycle ? [ev, { projectId: projectID, scope: "lifecycle" }] : ev,
  );
  return true;
}

function createAsyncCache<T>(maxEntries: number) {
  const entries = new Map<string, Promise<T>>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = entries.get(key);
    if (hit) return hit;
    const p = load().catch((err: unknown) => {
      if (entries.get(key) === p) entries.delete(key);
      throw err;
    });
    entries.set(key, p);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
    return p;
  };
}

function selectSeedFiles(candidates: readonly RepositoryFile[], native: ReadonlySet<string>) {
  const eligible = candidates
    .filter((f) => native.has(f.path) || SEED_FILE.test(f.path))
    .sort(
      (l, r) =>
        Number(native.has(r.path)) - Number(native.has(l.path)) ||
        l.path.split("/").length - r.path.split("/").length ||
        l.path.localeCompare(r.path),
    );
  const [initial, deferred, seen] = [
    [] as RepositoryFile[],
    [] as RepositoryFile[],
    new Set<string>(),
  ];
  for (const file of eligible) {
    const parts = file.path.split("/");
    const top = parts[0] ?? "";
    if (native.has(file.path) || parts.length === 1 || !seen.has(top)) {
      if (!native.has(file.path) && parts.length > 1) seen.add(top);
      initial.push(file);
    } else deferred.push(file);
    if (initial.length >= 8) break;
  }
  return [...initial, ...deferred.slice(0, Math.max(0, 8 - initial.length))];
}

export function createKnowledgeRepository(database: KnowledgeDatabase, reader: RepositoryReader) {
  const inventories = createAsyncCache<RepositoryFile[]>(32);
  const contents = createAsyncCache<string>(256);

  async function inventory(projectID: string, commitSha?: string) {
    const cols = {
      id: P.id,
      name: P.name,
      repositoryURL: P.repositoryUrl,
      defaultBranch: P.defaultBranch,
      actorTemplatePath: P.actorTemplatePath,
    };
    const [value] = await database.db.select(cols).from(P).where(eq(P.id, projectID));
    if (!value) throw new Error("Project not found");
    const repository = kabiroForgeSource(value.repositoryURL);
    const branch = commitSha
      ? { name: value.defaultBranch, headSha: commitSha }
      : await reader.getDefaultBranch(repository);
    if (branch.name !== value.defaultBranch)
      throw new Error("Project default branch does not match Forge");
    const files = await inventories(`${value.repositoryURL}:${branch.headSha}`, () =>
      reader.listFiles(repository, branch.headSha),
    );
    return {
      project: { ...value, repository },
      commitSha: branch.headSha,
      files,
      fileByPath: new Map(files.map((f) => [f.path, f])),
    };
  }

  type InventorySnapshot = Awaited<ReturnType<typeof inventory>>;
  const devInventory = async (projectID: string, userID: string, commitSha?: string) => {
    await requireDev(database.db, userID, projectID);
    return inventory(projectID, commitSha);
  };
  const requireFile = (
    cur: InventorySnapshot,
    path: string,
    ok: (f: RepositoryFile) => boolean,
    msg: string,
  ) => {
    const entry = cur.fileByPath.get(path);
    if (!entry || !ok(entry)) throw new CommandError("not-found", msg);
    return entry;
  };
  const readBlob = (
    cur: InventorySnapshot,
    path: string,
    sha: string,
    opts?: { maxBytes?: number; rejectNull?: boolean },
  ) => {
    const limit = opts?.maxBytes ?? 250_000;
    return contents(`${cur.project.repositoryURL}:${sha}:${limit}`, async () => {
      const { content } = await reader.getFileInfo(cur.project.repository, path, cur.commitSha);
      if (opts?.rejectNull && content.includes("\0"))
        throw new Error("Code source contains binary null bytes");
      if (Buffer.byteLength(content) > limit)
        throw new Error("Repository document exceeds the readable size limit");
      return content;
    });
  };

  async function sourceBundle(projectID: string, commitSha: string, pages: WikiPageSnapshot[]) {
    const curP = inventory(projectID, commitSha);
    curP.catch(() => undefined);
    const { lastSucceededCommitSha: prevSha } = await readProjectKnowledgeState(
      database.db,
      projectID,
    );
    const [cur, prev] = await Promise.all([
      curP,
      prevSha ? (prevSha === commitSha ? curP : inventory(projectID, prevSha)) : undefined,
    ]);
    const candidates = cur.files.filter(
      (f) =>
        f.size <= 512_000 &&
        (f.path === cur.project.actorTemplatePath || readableCodePath(f.path)) &&
        !f.path.split("/").some((p) => SKIPPED_DIRS.has(p)) &&
        !SKIPPED_FILE.test(f.path),
    );
    if (candidates.length > 16_000 || JSON.stringify(pages).length > 480_000)
      throw new Error("Project exceeds the bounded Wiki analysis size");
    const oldMap = new Map((prev?.files ?? []).map((f) => [f.path, f.sha]));
    const changedPaths = [
      ...new Set([
        ...cur.files.filter((f) => oldMap.get(f.path) !== f.sha).map((f) => f.path),
        ...(prev?.files ?? []).filter((f) => !cur.fileByPath.has(f.path)).map((f) => f.path),
      ]),
    ];
    const byPath = new Map(candidates.map((f) => [f.path, f]));
    const read = new Map<string, { path: string; content: string }>();
    let bytes = 0;
    const boundErr = "Wiki source read is unavailable or exceeds its analysis bound";

    const collectMissing = (paths: string[]) => {
      const missing: RepositoryFile[] = [];
      let [projBytes, projReads] = [bytes, read.size];
      for (const p of new Set(paths)) {
        if (read.has(p)) continue;
        const entry = byPath.get(p);
        if (!entry || projReads >= 384 || projBytes + entry.size > 2_000_000)
          throw new Error(boundErr);
        projReads++;
        projBytes += entry.size;
        missing.push(entry);
      }
      return missing;
    };

    async function readFiles(paths: string[]) {
      if (paths.length > 16) throw new Error(boundErr);
      const fetched = await Promise.all(
        collectMissing(paths).map(async (e) => ({
          path: e.path,
          content: await readBlob(cur, e.path, e.sha),
        })),
      );
      for (const v of fetched) {
        if (read.has(v.path)) continue;
        bytes += Buffer.byteLength(v.content);
        if (bytes > 2_000_000) throw new Error("Wiki analysis exceeds its total source bound");
        read.set(v.path, v);
      }
      return paths.map((p) => {
        const v = read.get(p);
        if (!v) throw new Error(boundErr);
        return v;
      });
    }

    const initial = selectSeedFiles(
      candidates,
      new Set([cur.project.actorTemplatePath, ".kabiro/system.json"]),
    );
    return {
      ...cur,
      candidates,
      changedPaths,
      sources: await readFiles(initial.map((f) => f.path)),
      readFiles,
    };
  }

  return {
    inventory,
    async verifyHead(repo: { owner: string; name: string }, expectedSha: string, message: string) {
      if ((await reader.getDefaultBranch(repo)).headSha !== expectedSha) throw new Error(message);
    },
    sourceBundle,
    async codePaths(projectID: string, query: string, userID: string, commitSha?: string) {
      const cur = await devInventory(projectID, userID, commitSha);
      return { commitSha: cur.commitSha, ...findCodePaths(cur.files, query) };
    },
    async code(
      projectID: string,
      value: unknown,
      userID: string,
    ): Promise<typeof codeReadResult._output> {
      const input = codeReadInput.parse(value);
      const cur = await devInventory(projectID, userID, input.commitSha);
      const entry = requireFile(
        cur,
        input.path,
        (f) => f.size <= MAX_CODE_BYTES && readableCodePath(f.path),
        "Code source is unavailable",
      );
      const content = await readBlob(cur, input.path, entry.sha, {
        maxBytes: Math.max(250_000, entry.size),
        rejectNull: true,
      });
      const encoded = input.path.split("/").map(encodeURIComponent).join("/");
      return {
        ...input,
        ...readCodePage(content, input),
        url: `${cur.project.repositoryURL.replace(/\.git$/, "")}/src/commit/${input.commitSha}/${encoded}`,
      };
    },
    async documents(projectID: string) {
      const cur = await inventory(projectID);
      const documents = cur.files
        .filter(isMarkdownDocument)
        .map((f) => ({ ...f, title: repositoryTitle(f.path) }))
        .sort((l, r) => l.path.localeCompare(r.path));
      return { commitSha: cur.commitSha, documents };
    },
    async document(projectID: string, path: string) {
      if (!/\.mdx?$/i.test(path)) throw new Error("Repository Document must be Markdown");
      const cur = await inventory(projectID);
      const entry = requireFile(
        cur,
        path,
        isMarkdownDocument,
        "Repository document is unavailable at this revision.",
      );
      return {
        path,
        title: repositoryTitle(path),
        body: await readBlob(cur, path, entry.sha),
        blobSha: entry.sha,
        commitSha: cur.commitSha,
      };
    },
  };
}

export type KnowledgeRepository = ReturnType<typeof createKnowledgeRepository>;
