import { and, desc, eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { operation, project as projectTable } from "#db/schema";
import type { WikiPageSnapshot } from "#domain/knowledge/generation";
import type { createForgejoClient } from "#forge/forge";
import { createAccessController } from "../access/api";
import { CommandError } from "../command-error";
import {
  findReadableCodePaths,
  maximumReadableCodeBytes,
  readableCodePath,
  readCodePage,
} from "./code-read";
import { codeReadInput, codeReadResult } from "./contracts";
import { kabiroForgeSource } from "./forge-source";
import { createRepositoryKnowledgeCache } from "./repository-cache";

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

export function projectGenerationWhere(projectID: string) {
  return and(
    eq(operation.kind, "knowledge.generation"),
    eq(operation.scopeType, "project"),
    eq(operation.scopeId, projectID),
  );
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
    const [current, [previous]] = await Promise.all([
      inventory(projectID, commitSha),
      database.db
        .select({ commit: expression<string>`${operation.payload}->>'sourceCommitSha'` })
        .from(operation)
        .where(and(projectGenerationWhere(projectID), eq(operation.state, "succeeded")))
        .orderBy(desc(operation.completedAt))
        .limit(1),
    ]);
    const candidates = current.files.filter(
      (file) =>
        file.size <= 512_000 &&
        (file.path === current.project.actorTemplatePath || readableCodePath(file.path)) &&
        !file.path
          .split("/")
          .some((part) =>
            [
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
            ].includes(part),
          ) &&
        !/(^|\/)\.env(?:$|\.)/i.test(file.path) &&
        !/(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|npm-shrinkwrap\.json|go\.sum|[^/]+\.lock|.*\.min\.(?:[jt]s|css)|.*\.map)$/i.test(
          file.path,
        ),
    );
    if (candidates.length > 16_000 || JSON.stringify(pages).length > 480_000)
      throw new Error("Project exceeds the bounded Wiki analysis size");
    const previousFiles = previous ? (await inventory(projectID, previous.commit)).files : [];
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
    const isSeedCandidate = (path: string) =>
      nativePaths.has(path) ||
      /(^|\/)(?:readme(?:\.mdx?)?|package\.json|go\.mod|pyproject\.toml|cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|mix\.exs|package\.swift|pubspec\.yaml|deno\.jsonc?|makefile|justfile|dockerfile|containerfile|system\.json|main\.[a-z]+|index\.[jt]sx?)$/i.test(
        path,
      );
    // Structural breadth-first seeding: native Kabiro config and root manifests/README first,
    // then one shallow manifest/README per distinct top-level directory so no single folder
    // crowds out the rest of a multi-component repository.
    const eligible = candidates
      .filter((file) => isSeedCandidate(file.path))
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
      if (nativePaths.has(file.path) || parts.length === 1) {
        initial.push(file);
      } else {
        const topDir = parts[0] ?? "";
        if (!seenTopDirs.has(topDir)) {
          seenTopDirs.add(topDir);
          initial.push(file);
        } else {
          deferred.push(file);
        }
      }
      if (initial.length >= 8) break;
    }
    for (const file of deferred) {
      if (initial.length >= 8) break;
      initial.push(file);
    }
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
