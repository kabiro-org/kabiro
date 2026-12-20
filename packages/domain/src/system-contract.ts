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
  if (!clean || clean.length > 240 || clean.startsWith("/") || /[\\\0]/.test(clean)) return false;
  const parts = clean.split("/");
  return (
    parts.length <= 16 &&
    parts.every((seg) => Boolean(seg) && !/^\.+$/.test(seg) && SAFE_REPO_PATH_SEGMENT.test(seg))
  );
};

const safeRepoPath = trimmed(240).refine(
  isSafeSystemRepoPath,
  "Path must be a clean repository-relative path without traversal",
);

const componentId = (msg: string) => z.string().regex(COMPONENT_ID_RE, msg);

const systemArchitectureSchema = z.strictObject({
  summary: trimmed(240),
  components: z
    .array(
      z.strictObject({
        id: componentId("Component id must be lowercase kebab-case"),
        name: trimmed(100),
        kind: z.enum(["app", "service", "worker", "datastore", "external", "pipeline"]),
        tier: z.enum(["edge", "compute", "data", "delivery"]),
        role: trimmed(240),
        tech: trimmedOpt(80).optional(),
        appId: appID.optional(),
        paths: z.array(safeRepoPath).max(8).default([]),
      }),
    )
    .min(1)
    .max(24),
  connections: z
    .array(
      z.strictObject({
        from: componentId("Connection source must be a valid component id"),
        to: componentId("Connection target must be a valid component id"),
        label: trimmed(80),
        protocol: trimmedOpt(40).optional(),
      }),
    )
    .max(48)
    .default([]),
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
  .superRefine((value, ctx) => {
    const fail = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    const ids = new Set<string>();
    const ports = new Set<number>();
    for (const [i, app] of value.apps.entries()) {
      if (ids.has(app.id)) fail(`App id ${app.id} is duplicated`, ["apps", i, "id"]);
      if (ports.has(app.port)) fail(`App port ${app.port} is duplicated`, ["apps", i, "port"]);
      ids.add(app.id);
      ports.add(app.port);
    }
    if (!ids.has(value.primaryApp)) fail("Primary App must name one declared App", ["primaryApp"]);
    if (!value.architecture) return;
    const compIds = new Set<string>();
    for (const [i, c] of value.architecture.components.entries()) {
      if (compIds.has(c.id))
        fail(`Architecture component id "${c.id}" is duplicated`, [
          "architecture",
          "components",
          i,
          "id",
        ]);
      if (c.appId && !ids.has(c.appId))
        fail(`Architecture component "${c.id}" references unknown appId "${c.appId}"`, [
          "architecture",
          "components",
          i,
          "appId",
        ]);
      compIds.add(c.id);
    }
    for (const [i, conn] of value.architecture.connections.entries()) {
      if (conn.from === conn.to)
        fail(`Architecture connection "${conn.from}" cannot target itself`, [
          "architecture",
          "connections",
          i,
          "to",
        ]);
      if (!compIds.has(conn.from))
        fail(`Architecture connection references unknown source "${conn.from}"`, [
          "architecture",
          "connections",
          i,
          "from",
        ]);
      if (!compIds.has(conn.to))
        fail(`Architecture connection references unknown target "${conn.to}"`, [
          "architecture",
          "connections",
          i,
          "to",
        ]);
    }
  });

export type SystemContract = z.output<typeof systemContract>;

export class SystemContractError extends Error {
  override readonly name = "SystemContractError";
}

export const parseSystemContract = (content: string): SystemContract =>
  parseJsonContract(content, ".kabiro/system.json", systemContract, SystemContractError);
