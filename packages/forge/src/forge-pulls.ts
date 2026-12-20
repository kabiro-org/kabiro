import type {
  BranchState,
  ForgeRepository,
  PullRequestFile,
  PullRequestFileStatus,
  PullRequestState,
} from "./contracts";
import type { ForgeBranches } from "./forge-files";
import {
  ensureIdempotent,
  ForgeHttpError,
  type ForgeTransport,
  nullOnNotFound,
  repositoryPath,
  segment,
} from "./forge-http";

type RefSha = { ref: string; sha: string };
type PrRes = {
  number: number;
  html_url: string;
  state: string;
  merged: boolean;
  base: RefSha;
  head: RefSha;
};
type PrFileRes = {
  filename: string;
  previous_filename?: string | null | undefined;
  status?: string | null | undefined;
  additions?: number | null | undefined;
  deletions?: number | null | undefined;
  changes?: number | null | undefined;
  patch?: string | null | undefined;
};

const MAX_PR_FILES = 100;
const MAX_PATCH_BYTES = 64 * 1024;
const RETRY_DELAYS = [100, 150, 250, 400, 500] as const;
const FILE_STATUS: Record<string, PullRequestFileStatus> = {
  added: "added",
  deleted: "deleted",
  removed: "deleted",
  renamed: "renamed",
};

const toPR = (p: PrRes): PullRequestState => ({
  number: p.number,
  url: p.html_url,
  state: p.state,
  merged: p.merged,
  baseBranch: p.base.ref,
  baseSha: p.base.sha,
  headBranch: p.head.ref,
  headSha: p.head.sha,
});

function toPrFile(raw: PrFileRes): PullRequestFile {
  const patch = typeof raw.patch === "string" ? raw.patch : "";
  const truncated = patch.length > MAX_PATCH_BYTES;
  const additions = Math.max(0, Math.trunc(raw.additions ?? 0));
  const deletions = Math.max(0, Math.trunc(raw.deletions ?? 0));
  const prev = raw.previous_filename?.trim() || undefined;
  return {
    filename: raw.filename,
    ...(prev && prev !== raw.filename ? { previousFilename: prev } : {}),
    status: FILE_STATUS[(raw.status ?? "").toLowerCase()] ?? "modified",
    additions,
    deletions,
    changes: Math.max(additions + deletions, Math.trunc(raw.changes ?? 0)),
    patch: truncated ? patch.slice(0, MAX_PATCH_BYTES) : patch,
    truncated,
  };
}

export function createForgePullRequests(
  transport: ForgeTransport,
  branches: Pick<ForgeBranches, "getBranch">,
) {
  const getPullRequest = (repo: ForgeRepository, base: string, head: string) =>
    nullOnNotFound(async () =>
      toPR(
        await transport.json<PrRes>(
          `${repositoryPath(repo)}/pulls/${segment(base)}/${segment(head)}`,
        ),
      ),
    );

  return {
    getPullRequest,
    listPullRequestFiles: (repo: ForgeRepository, prNum: number) =>
      nullOnNotFound(async () => {
        const collected: PrFileRes[] = [];
        for (let page = 1; page <= 3; page++) {
          const items = await transport.json<PrFileRes[]>(
            `${repositoryPath(repo)}/pulls/${prNum}/files?limit=50&page=${page}`,
          );
          const list = Array.isArray(items) ? items : [];
          collected.push(...list);
          if (collected.length > MAX_PR_FILES || list.length < 50) break;
        }
        return {
          files: collected.slice(0, MAX_PR_FILES).map(toPrFile),
          truncated: collected.length > MAX_PR_FILES,
        };
      }),
    ensurePullRequest: (input: {
      repository: ForgeRepository;
      baseBranch: string;
      headBranch: string;
      expectedHeadSha: string;
      title: string;
      body: string;
    }) =>
      ensureIdempotent({
        find: () => getPullRequest(input.repository, input.baseBranch, input.headBranch),
        matches: (existing) => existing.headSha === input.expectedHeadSha,
        create: async () =>
          toPR(
            await transport.jsonBody<PrRes>(`${repositoryPath(input.repository)}/pulls`, "POST", {
              base: input.baseBranch,
              head: input.headBranch,
              title: input.title,
              body: input.body,
            }),
          ),
        conflictMessage: (_v, recovered) =>
          recovered
            ? "Recovered pull request has an unexpected head commit"
            : "Existing pull request does not match the Change commit",
      }),
    async mergeFastForward(
      repo: ForgeRepository,
      prNum: number,
      expectedHeadSha: string,
      defaultBranch: string,
      knownBranch?: BranchState | null,
    ) {
      const current =
        knownBranch !== undefined ? knownBranch : await branches.getBranch(repo, defaultBranch);
      if (current?.headSha === expectedHeadSha) return current;
      for (let attempt = 0, waitedMs = 0; ; attempt += 1) {
        try {
          await transport.sendBody(`${repositoryPath(repo)}/pulls/${prNum}/merge`, "POST", {
            Do: "fast-forward-only",
            head_commit_id: expectedHeadSha,
            delete_branch_after_merge: false,
          });
          return { name: defaultBranch, headSha: expectedHeadSha };
        } catch (error) {
          const delayMs = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)] ?? 500;
          if (
            !(error instanceof ForgeHttpError && error.status === 405) ||
            waitedMs + delayMs > 10_000
          )
            throw error;
          waitedMs += delayMs;
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    },
  };
}
