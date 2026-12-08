import { z } from "zod";
import { nonEmpty, trimmed } from "../schema-primitives";

export const repositoryMirrorCreate = z.strictObject({
  commandID: z.uuid(),
  targetURL: trimmed(2048),
  username: trimmed(200).regex(/^[^\s:@/\\]+$/),
  token: nonEmpty(4096).regex(/^[^\r\n\0]+$/),
  confirmOverwrite: z.literal(true),
});
export const repositoryMirrorCommand = z.strictObject({ commandID: z.uuid() });
export const repositoryMirrorRemove = repositoryMirrorCommand.extend({
  remoteName: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/),
  targetURL: nonEmpty(2048),
});

export type RepositoryMirror = {
  remoteName: string;
  targetURL: string;
  syncOnCommit: boolean;
  interval: string;
  branchFilter: string;
  lastAttempt: string | null;
  failed: boolean;
};
export type RepositoryMirrorProject = { id: string; name: string };
export type RepositoryMirrorView = {
  projectID: string;
  mirrors: RepositoryMirror[];
  pending: { commandID: string; action: "create" | "remove" | "sync" } | null;
};
