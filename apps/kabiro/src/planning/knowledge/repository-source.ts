import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { project as P } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { projectDevelopmentAuthorityIn as requireDev } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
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
export type RepositoryReader = Pick<
  ReturnType<typeof createForgejoClient>,
  "getDefaultBranch" | "listFiles" | "getFileInfo"
> &
  Partial<Pick<ReturnType<typeof createForgejoClient>, "getArchiveFiles">>;

export const repositoryTitle = (path: string) =>
  path
    .split("/")
    .at(-1)
    ?.replace(/\.(md|mdx)$/i, "")
    .replaceAll(/[-_]+/g, " ") ?? path;
export const isMarkdownDocument = (file: { path: string; size: number }) =>
  /\.mdx?$/i.test(file.path) && file.size <= 250_000;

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

function collectLineMatches(
  path: string,
  content: string,
  cmpNeedle: string,
  caseSensitive: boolean,
  remaining: number,
): { hits: Array<{ path: string; line: number; preview: string }>; truncated: boolean } {
  const hay = caseSensitive ? content : content.toLowerCase();
  if (!hay.includes(cmpNeedle)) return { hits: [], truncated: false };
  const hits: Array<{ path: string; line: number; preview: string }> = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    if (!(caseSensitive ? lineText : lineText.toLowerCase()).includes(cmpNeedle)) continue;
    if (hits.length >= remaining) return { hits, truncated: true };
    hits.push({ path, line: i + 1, preview: lineText.trim().slice(0, 220) });
  }
  return { hits, truncated: false };
}

const MAX_BLOB_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_CACHEABLE_BLOB_BYTES = 1 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 256 * 1024;
const MAX_GREP_TOTAL_BYTES = 4 * 1024 * 1024;

export function createKnowledgeRepository(database: KnowledgeDatabase, reader: RepositoryReader) {
  const inventories = createAsyncCache<RepositoryFile[]>(32);
  const contentEntries = new Map<string, { content: string; bytes: number }>();
  const contentInflight = new Map<string, Promise<string>>();
  let contentCacheBytes = 0;

  const cacheContent = (key: string, load: () => Promise<string>): Promise<string> => {
    const hit = contentEntries.get(key);
    if (hit) {
      contentEntries.delete(key);
      contentEntries.set(key, hit);
      return Promise.resolve(hit.content);
    }
    const existing = contentInflight.get(key);
    if (existing) return existing;
    const p = load()
      .then((content) => {
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes <= MAX_CACHEABLE_BLOB_BYTES) {
          const prev = contentEntries.get(key);
          if (prev) {
            contentCacheBytes -= prev.bytes;
            contentEntries.delete(key);
          }
          while (
            contentEntries.size > 0 &&
            (contentEntries.size >= 256 || contentCacheBytes + bytes > MAX_BLOB_CACHE_BYTES)
          ) {
            const oldestKey = contentEntries.keys().next().value as string | undefined;
            if (!oldestKey) break;
            const oldest = contentEntries.get(oldestKey);
            contentEntries.delete(oldestKey);
            if (oldest) contentCacheBytes -= oldest.bytes;
          }
          contentEntries.set(key, { content, bytes });
          contentCacheBytes += bytes;
        }
        return content;
      })
      .finally(() => {
        contentInflight.delete(key);
      });
    contentInflight.set(key, p);
    return p;
  };
  const cacheArchive = createAsyncCache<Map<string, string> | null>(4);

  async function inventory(projectID: string, commitSha?: string) {
    const [value] = await database.db
      .select({
        id: P.id,
        repositoryURL: P.repositoryUrl,
        defaultBranch: P.defaultBranch,
      })
      .from(P)
      .where(eq(P.id, projectID));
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
    return cacheContent(`${cur.project.repositoryURL}:${sha}:${limit}`, async () => {
      const { content } = await reader.getFileInfo(cur.project.repository, path, cur.commitSha);
      if (opts?.rejectNull && content.includes("\0"))
        throw new Error("Code source contains binary null bytes");
      if (Buffer.byteLength(content) > limit)
        throw new Error("Repository document exceeds the readable size limit");
      return content;
    });
  };

  return {
    inventory,
    async codePaths(projectID: string, query: string, userID: string, commitSha?: string) {
      const cur = await devInventory(projectID, userID, commitSha);
      return { commitSha: cur.commitSha, ...findCodePaths(cur.files, query) };
    },
    async codeGrep(
      projectID: string,
      input: {
        query: string;
        pathPrefix?: string | undefined;
        caseSensitive?: boolean | undefined;
        limit?: number | undefined;
        commitSha?: string | undefined;
      },
      userID: string,
    ) {
      const needle = input.query.trim();
      const cur = await devInventory(projectID, userID, input.commitSha);
      if (!needle) {
        return { commitSha: cur.commitSha, matches: [], searchedFiles: 0, truncated: false };
      }
      const prefix = input.pathPrefix?.trim().replace(/^\/+/, "") || "";
      const limit = Math.min(50, Math.max(1, Math.trunc(input.limit ?? 30)));
      const caseSensitive = input.caseSensitive === true;
      const cmpNeedle = caseSensitive ? needle : needle.toLowerCase();
      const skipRe =
        /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|.*\.min\.(?:js|css))$/;
      const eligible = cur.files.filter(
        (f) =>
          f.size <= Math.min(MAX_CODE_BYTES, MAX_GREP_FILE_BYTES) &&
          readableCodePath(f.path) &&
          !skipRe.test(f.path) &&
          (!prefix || f.path.startsWith(prefix)),
      );
      const candidates: typeof eligible = [];
      let plannedBytes = 0;
      let truncated = false;
      for (const f of eligible) {
        if (candidates.length >= 150 || plannedBytes + f.size > MAX_GREP_TOTAL_BYTES) {
          truncated = true;
          break;
        }
        plannedBytes += f.size;
        candidates.push(f);
      }
      const getArchive = reader.getArchiveFiles;
      const archive =
        getArchive && candidates.length > 4
          ? await cacheArchive(`${cur.project.repositoryURL}:${cur.commitSha}`, () =>
              getArchive(cur.project.repository, cur.commitSha, {
                maxFileBytes: MAX_GREP_FILE_BYTES,
              }).catch(() => null),
            )
          : null;
      const matches: Array<{ path: string; line: number; preview: string }> = [];
      let searchedFiles = 0;
      await runBounded(candidates, 8, async (entry) => {
        if (matches.length >= limit) {
          truncated = true;
          return;
        }
        searchedFiles += 1;
        const fromArchive = archive?.get(entry.path);
        const content =
          fromArchive !== undefined
            ? fromArchive
            : await readBlob(cur, entry.path, entry.sha, {
                maxBytes: MAX_GREP_FILE_BYTES,
                rejectNull: true,
              }).catch(() => null);
        if (!content) return;
        const found = collectLineMatches(
          entry.path,
          content,
          cmpNeedle,
          caseSensitive,
          limit - matches.length,
        );
        if (found.truncated) truncated = true;
        for (const h of found.hits) {
          if (matches.length < limit) matches.push(h);
          else truncated = true;
        }
      });
      return {
        commitSha: cur.commitSha,
        matches: matches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line),
        searchedFiles,
        truncated,
      };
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
