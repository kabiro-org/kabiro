import { z } from "zod";
import {
  APP_ID_RE,
  commandArgv,
  nonEmpty,
  parseJsonContract,
  trimmed,
  trimmedOpt,
} from "./schema-primitives";

const appID = z
  .string()
  .regex(APP_ID_RE)
  .refine((v) => !["agent", "ide", "terminal", "verification"].includes(v), {
    message: "App id is reserved by Kabiro",
  });

const healthPath = nonEmpty(256).refine(
  (v) => v.startsWith("/") && !v.startsWith("//") && !v.includes("?") && !v.includes("#"),
  { message: "Health path must be one absolute path without query or fragment" },
);

const COMPONENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_REPO_PATH_SEGMENT = /^[a-zA-Z0-9._@$[\]()+-]+$/;

const isSafeSystemRepoPath = (raw: string): boolean => {
  const clean = raw.replace(/\/+$/, "");
  if (
    !clean ||
    clean.length > 240 ||
    clean.startsWith("/") ||
    clean.includes("\\") ||
    clean.includes("\0")
  )
    return false;
  const parts = clean.split("/");
  if (parts.length > 16) return false;
  return parts.every(
    (seg) => Boolean(seg) && !/^\.{1,}$/.test(seg) && SAFE_REPO_PATH_SEGMENT.test(seg),
  );
};

const safeRepoPath = trimmed(240).refine(
  isSafeSystemRepoPath,
  "Path must be a clean repository-relative path without traversal",
);

const systemArchitectureComponentSchema = z.strictObject({
  id: z.string().regex(COMPONENT_ID_RE, "Component id must be lowercase kebab-case"),
  name: trimmed(100),
  kind: z.enum(["app", "service", "worker", "datastore", "external", "pipeline"]),
  tier: z.enum(["edge", "compute", "data", "delivery"]),
  role: trimmed(240),
  tech: trimmedOpt(80).optional(),
  appId: appID.optional(),
  paths: z.array(safeRepoPath).max(8).default([]),
});

const systemArchitectureConnectionSchema = z.strictObject({
  from: z.string().regex(COMPONENT_ID_RE, "Connection source must be a valid component id"),
  to: z.string().regex(COMPONENT_ID_RE, "Connection target must be a valid component id"),
  label: trimmed(80),
  protocol: trimmedOpt(40).optional(),
});

const systemArchitectureSchema = z.strictObject({
  summary: trimmed(240),
  components: z.array(systemArchitectureComponentSchema).min(1).max(24),
  connections: z.array(systemArchitectureConnectionSchema).max(48).default([]),
});
export type SystemArchitecture = z.output<typeof systemArchitectureSchema>;

export const systemContract = z
  .strictObject({
    version: z.literal(1),
    primaryApp: appID,
    apps: z
      .array(
        z.strictObject({
          id: appID,
          label: trimmed(64),
          command: commandArgv,
          port: z.int().min(1_024).max(65_535),
          healthPath,
          autoStart: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(8),
    architecture: systemArchitectureSchema.optional(),
  })
  .superRefine((value, context) => {
    const ids = new Set<string>();
    const ports = new Set<number>();
    for (const [index, app] of value.apps.entries()) {
      if (ids.has(app.id))
        context.addIssue({
          code: "custom",
          message: `App id ${app.id} is duplicated`,
          path: ["apps", index, "id"],
        });
      if (ports.has(app.port))
        context.addIssue({
          code: "custom",
          message: `App port ${app.port} is duplicated`,
          path: ["apps", index, "port"],
        });
      ids.add(app.id);
      ports.add(app.port);
    }
    if (!ids.has(value.primaryApp))
      context.addIssue({
        code: "custom",
        message: "Primary App must name one declared App",
        path: ["primaryApp"],
      });

    if (!value.architecture) return;
    const compIds = new Set<string>();
    for (const [index, comp] of value.architecture.components.entries()) {
      if (compIds.has(comp.id))
        context.addIssue({
          code: "custom",
          message: `Architecture component id "${comp.id}" is duplicated`,
          path: ["architecture", "components", index, "id"],
        });
      if (comp.appId && !ids.has(comp.appId))
        context.addIssue({
          code: "custom",
          message: `Architecture component "${comp.id}" references unknown appId "${comp.appId}"`,
          path: ["architecture", "components", index, "appId"],
        });
      compIds.add(comp.id);
    }
    for (const [index, conn] of value.architecture.connections.entries()) {
      if (conn.from === conn.to)
        context.addIssue({
          code: "custom",
          message: `Architecture connection "${conn.from}" cannot target itself`,
          path: ["architecture", "connections", index, "to"],
        });
      if (!compIds.has(conn.from))
        context.addIssue({
          code: "custom",
          message: `Architecture connection references unknown source "${conn.from}"`,
          path: ["architecture", "connections", index, "from"],
        });
      if (!compIds.has(conn.to))
        context.addIssue({
          code: "custom",
          message: `Architecture connection references unknown target "${conn.to}"`,
          path: ["architecture", "connections", index, "to"],
        });
    }
  });

export type SystemContract = z.output<typeof systemContract>;

export class SystemContractError extends Error {
  override readonly name = "SystemContractError";
}

export const parseSystemContract = (content: string): SystemContract =>
  parseJsonContract(content, ".kabiro/system.json", systemContract, SystemContractError);
