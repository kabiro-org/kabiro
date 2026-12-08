import { z } from "zod";
import { nonEmpty, safeNonNegInt } from "../schema-primitives";

export const workspaceCommandInput = z.strictObject({
  requestID: z.uuid(),
  workspaceID: z.uuid(),
  command: nonEmpty(65_536),
  cwd: nonEmpty(4096).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(65_536)).default({}),
});

export const workspaceCommandRead = z.strictObject({
  commandID: z.uuid(),
  stdout: safeNonNegInt.default(0),
  stderr: safeNonNegInt.default(0),
});

export type WorkspaceCommandInput = z.infer<typeof workspaceCommandInput>;
export type WorkspaceCommandRead = z.infer<typeof workspaceCommandRead>;
