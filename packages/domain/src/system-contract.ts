import { z } from "zod";
import { nonEmpty, trimmed, trimmedOpt, utf8Bytes } from "./schema-primitives";

const appID = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,26}$/)
  .refine((v) => !["agent", "ide", "terminal", "verification"].includes(v), {
    message: "App id is reserved by Kabiro",
  });
const healthPath = nonEmpty(256).refine(
  (v) => v.startsWith("/") && !v.startsWith("//") && !v.includes("?") && !v.includes("#"),
  { message: "Health path must be one absolute path without query or fragment" },
);
const commandArgv = z
  .array(
    nonEmpty(1_024).refine((v) => !v.includes("\0"), { message: "Command contains a null byte" }),
  )
  .min(1)
  .max(32);
const componentId = (msg: string) => z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, msg);
const safeRepoPath = trimmed(240).refine((raw) => {
  const clean = raw.replace(/\/+$/, "");
  if (!clean || clean.length > 240 || clean.startsWith("/") || /[\\\0]/.test(clean)) return false;
  const parts = clean.split("/");
  return (
    parts.length <= 16 &&
    parts.every(
      (seg) => Boolean(seg) && !/^\.+$/.test(seg) && /^[a-zA-Z0-9._@$[\]()+-]+$/.test(seg),
    )
  );
}, "Path must be a clean repository-relative path without traversal");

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

function validateArchitecture(
  arch: SystemArchitecture,
  appIds: ReadonlySet<string>,
  fail: (msg: string, path: (string | number)[]) => void,
) {
  const compIds = new Set<string>();
  arch.components.forEach((c, i) => {
    if (compIds.has(c.id))
      fail(`Architecture component id "${c.id}" is duplicated`, [
        "architecture",
        "components",
        i,
        "id",
      ]);
    if (c.appId && !appIds.has(c.appId))
      fail(`Architecture component "${c.id}" references unknown appId "${c.appId}"`, [
        "architecture",
        "components",
        i,
        "appId",
      ]);
    compIds.add(c.id);
  });
  arch.connections.forEach((c, i) => {
    if (c.from === c.to)
      fail(`Architecture connection "${c.from}" cannot target itself`, [
        "architecture",
        "connections",
        i,
        "to",
      ]);
    if (!compIds.has(c.from))
      fail(`Architecture connection references unknown source "${c.from}"`, [
        "architecture",
        "connections",
        i,
        "from",
      ]);
    if (!compIds.has(c.to))
      fail(`Architecture connection references unknown target "${c.to}"`, [
        "architecture",
        "connections",
        i,
        "to",
      ]);
  });
}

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
    const [ids, ports] = [new Set<string>(), new Set<number>()];
    value.apps.forEach((app, i) => {
      if (ids.has(app.id)) fail(`App id ${app.id} is duplicated`, ["apps", i, "id"]);
      if (ports.has(app.port)) fail(`App port ${app.port} is duplicated`, ["apps", i, "port"]);
      ids.add(app.id);
      ports.add(app.port);
    });
    if (!ids.has(value.primaryApp)) fail("Primary App must name one declared App", ["primaryApp"]);
    if (value.architecture) validateArchitecture(value.architecture, ids, fail);
  });

export type SystemContract = z.output<typeof systemContract>;
export class SystemContractError extends Error {
  override readonly name = "SystemContractError";
}

export function parseSystemContract(content: string): SystemContract {
  if (utf8Bytes(content) > 64 * 1_024)
    throw new SystemContractError(".kabiro/system.json exceeds 64 KiB");
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    throw new SystemContractError(".kabiro/system.json is not valid JSON");
  }
  const parsed = systemContract.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const loc = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new SystemContractError(
      `.kabiro/system.json is invalid${loc}: ${issue?.message ?? "unknown error"}`,
    );
  }
  return parsed.data;
}
