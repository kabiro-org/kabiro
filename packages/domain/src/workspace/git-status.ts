import { z } from "zod";

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const gitFileEntry = z.strictObject({ path: z.string(), status: z.string().length(2) });
const gitCommitEntry = z.strictObject({
  sha,
  subject: z.string(),
  author: z.string(),
  relativeDate: z.string(),
});
const gitStashEntry = z.strictObject({
  index: z.string(),
  message: z.string(),
});

export const personalGitStatus = z.strictObject({
  head: sha,
  branch: z.string(),
  files: z.array(gitFileEntry).max(1000),
  branches: z.array(z.string()).max(500).optional(),
  baseFiles: z.array(gitFileEntry).max(1000).optional(),
  commits: z.array(gitCommitEntry).max(50).optional(),
  stashes: z.array(gitStashEntry).max(50).optional(),
});
