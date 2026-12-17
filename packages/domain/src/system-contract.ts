import { z } from "zod";
import { commandArgv, nonEmpty, parseJsonContract, trimmed } from "./schema-primitives";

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
  });

export type SystemContract = z.output<typeof systemContract>;

export class SystemContractError extends Error {
  override readonly name = "SystemContractError";
}

export const parseSystemContract = (content: string): SystemContract =>
  parseJsonContract(content, ".kabiro/system.json", systemContract, SystemContractError);
