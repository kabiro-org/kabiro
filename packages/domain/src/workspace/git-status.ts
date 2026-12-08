import { z } from "zod";
import { gitCommitSha } from "../schema-primitives";

const gitFileEntry = z.strictObject({ path: z.string(), status: z.string().length(2) });

export const personalGitStatus = z.strictObject({
  head: gitCommitSha,
  branch: z.string(),
  files: z.array(gitFileEntry).max(1000),
  branches: z.array(z.string()).max(500).optional(),
  baseFiles: z.array(gitFileEntry).max(1000).optional(),
  commits: z
    .array(
      z.strictObject({
        sha: gitCommitSha,
        subject: z.string(),
        author: z.string(),
        relativeDate: z.string(),
      }),
    )
    .max(50)
    .optional(),
  stashes: z
    .array(z.strictObject({ index: z.string(), message: z.string() }))
    .max(50)
    .optional(),
});
