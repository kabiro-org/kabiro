import { z } from "zod";
import { nonEmpty, trimmed } from "./schema-primitives";

const appID = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,26}$/)
  .refine((value) => !["agent", "ide", "terminal", "verification"].includes(value), {
    message: "App id is reserved by Kabiro",
  });

const command = z
  .array(
    nonEmpty(1_024).refine((value) => !value.includes("\0"), {
      message: "Command contains a null byte",
    }),
  )
  .min(1)
  .max(32)
  .refine(
    (value) =>
      !["bash", "dash", "sh", "zsh"].includes(value[0]?.split("/").at(-1) ?? "") ||
      !value.includes("-c"),
    { message: "App commands cannot use a shell command string" },
  );

const healthPath = nonEmpty(256).refine(
  (value) =>
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("?") &&
    !value.includes("#"),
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
          command,
          port: z.int().min(1_024).max(65_535),
          healthPath,
          autoStart: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(4),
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

export function parseSystemContract(content: string): SystemContract {
  if (new TextEncoder().encode(content).byteLength > 64 * 1_024)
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
    const location = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new SystemContractError(
      `.kabiro/system.json is invalid${location}: ${issue?.message ?? "unknown error"}`,
    );
  }
  return parsed.data;
}
