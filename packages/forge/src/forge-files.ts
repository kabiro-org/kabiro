import { z } from "zod";
import type { ForgeRepository } from "./contracts";
import {
  encodeRepoFilePath,
  type ForgeTransport,
  hasInvalidRelativePath,
  isNotFound,
  nonEmpty,
  nonNegInt,
  nullOnNotFound,
  repositoryPath,
  segment,
  sha,
} from "./forge-http";

const contentResponse = z.looseObject({ content: z.string(), encoding: z.literal("base64"), sha });
const treeResponse = z.looseObject({
  truncated: z.boolean().optional(),
  total_count: nonNegInt.optional(),
  tree: z.array(
    z.looseObject({
      path: nonEmpty,
      type: z.string(),
      size: nonNegInt.optional(),
      sha,
    }),
  ),
});

type TreeEntry = z.infer<typeof treeResponse>["tree"][number];
const MAXIMUM_TREE_ENTRIES = 100_000;

function isLastTreePage(
  result: Response,
  value: z.infer<typeof treeResponse>,
  entriesSize: number,
): boolean {
  const total = value.total_count;
  if (total !== undefined && entriesSize > total)
    throw new Error("Forge repository inventory is incomplete: inconsistent total");
  if (/rel="next"/.test(result.headers.get("link") ?? "")) return false;
  return total !== undefined ? entriesSize === total : value.tree.length < 1000;
}

export function createForgeFiles(transport: ForgeTransport) {
  async function getFileInfo(repository: ForgeRepository, path: string, ref: string) {
    const value = await transport.parse(
      `${repositoryPath(repository)}/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
      contentResponse,
    );
    return { content: Buffer.from(value.content, "base64").toString(), sha: value.sha };
  }

  async function readTreePage(repository: ForgeRepository, ref: string, recursive: boolean) {
    const entries = new Map<string, TreeEntry>();
    for (let page = 1; page <= 1000; page += 1) {
      const result = await transport.response(
        `${repositoryPath(repository)}/git/trees/${segment(ref)}?recursive=${recursive}&page=${page}&per_page=1000`,
      );
      const value = treeResponse.parse(await result.json());
      if (value.truncated) return { entries: [...entries.values()], truncated: true };
      const before = entries.size;
      for (const entry of value.tree) {
        if (entries.has(entry.path))
          throw new Error("Forge repository inventory is incomplete: repeated tree entry");
        entries.set(entry.path, entry);
      }
      if (entries.size > MAXIMUM_TREE_ENTRIES)
        throw new Error("Forge repository inventory exceeds its bound");
      if (isLastTreePage(result, value, entries.size))
        return { entries: [...entries.values()], truncated: false };
      if (before === entries.size)
        throw new Error("Forge repository inventory is incomplete: empty page");
    }
    throw new Error("Forge repository inventory is incomplete: pagination bound");
  }

  async function walkSubtrees(repository: ForgeRepository, commitSha: string) {
    const entries: TreeEntry[] = [];
    const queue = [{ ref: commitSha, prefix: "", ancestors: new Set<string>() }];
    for (const current of queue) {
      if (current.ancestors.has(current.ref)) throw new Error("Forge tree contains a cycle");
      const subtree = await readTreePage(repository, current.ref, false);
      if (subtree.truncated)
        throw new Error("Forge repository inventory is incomplete: truncated subtree");
      const ancestors = new Set([...current.ancestors, current.ref]);
      for (const entry of subtree.entries) {
        if (hasInvalidRelativePath(entry.path))
          throw new Error("Forge tree contains an invalid path");
        const path = `${current.prefix}${entry.path}`;
        if (entry.type === "tree") queue.push({ ref: entry.sha, prefix: `${path}/`, ancestors });
        else entries.push({ ...entry, path });
        if (entries.length + queue.length > MAXIMUM_TREE_ENTRIES)
          throw new Error("Forge repository inventory exceeds its bound");
      }
    }
    return entries;
  }

  return {
    getFileInfo,
    getFile: async (repository: ForgeRepository, path: string, ref: string) =>
      (await getFileInfo(repository, path, ref)).content,
    getOptionalFile: (repository: ForgeRepository, path: string, ref: string) =>
      nullOnNotFound(async () => (await getFileInfo(repository, path, ref)).content),
    async listFiles(repository: ForgeRepository, commitSha: string) {
      const recursive = await readTreePage(repository, commitSha, true);
      const entries = recursive.truncated
        ? await walkSubtrees(repository, commitSha)
        : recursive.entries;
      return entries
        .filter((entry) => entry.type === "blob")
        .map((entry) => ({ path: entry.path, sha: entry.sha, size: entry.size ?? 0 }));
    },
    async upsertFiles(input: {
      repository: ForgeRepository;
      branch: string;
      message: string;
      files: readonly { path: string; content: string }[];
    }): Promise<{ commitSha: string }> {
      if (!input.files.length || input.files.length > 50)
        throw new Error("Invalid file batch size");
      const batch: Array<
        | { operation: "create"; path: string; content: string }
        | { operation: "update"; path: string; sha: string; content: string }
      > = [];
      for (const file of input.files) {
        if (hasInvalidRelativePath(file.path)) throw new Error(`Invalid file path: ${file.path}`);
        const content = Buffer.from(file.content).toString("base64");
        try {
          const existing = await getFileInfo(input.repository, file.path, input.branch);
          batch.push({ operation: "update", path: file.path, sha: existing.sha, content });
        } catch (cause) {
          if (!isNotFound(cause)) throw cause;
          batch.push({ operation: "create", path: file.path, content });
        }
      }
      const response = await transport.parseBody(
        `${repositoryPath(input.repository)}/contents`,
        "POST",
        { branch: input.branch, message: input.message, files: batch },
        z.looseObject({ commit: z.looseObject({ sha }) }),
      );
      return { commitSha: response.commit.sha };
    },
  };
}

export type ForgeFiles = ReturnType<typeof createForgeFiles>;
