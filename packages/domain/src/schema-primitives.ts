import { z } from "zod";

type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue | undefined };

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export const optionalString = z.preprocess(
  (value) => (value === null ? undefined : value instanceof Date ? value.toISOString() : value),
  z.string().optional(),
);

export function optionalEnum<const TValues extends readonly [string, ...string[]]>(
  values: TValues,
) {
  return z.preprocess((value) => (value === null ? undefined : value), z.enum(values).optional());
}

export const trimmed = (max: number) => z.string().trim().min(1).max(max);
export const trimmedOpt = (max: number) => z.string().trim().max(max);
export const nonEmpty = (max: number) => z.string().min(1).max(max);

export const posInt = z.int().positive();
export const nonNegInt = z.int().nonnegative();
export const safeNonNegInt = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const safePosInt = z.int().positive().max(Number.MAX_SAFE_INTEGER);

export const sha1Hex = z.string().regex(/^[a-f0-9]{40}$/);
export const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
export const gitCommitSha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
export const isoTimestamp = z.iso.datetime();

export const SAFE_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const APP_ID_RE = /^[a-z][a-z0-9-]{0,26}$/;

export const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID_RE = new RegExp(`^${UUID_PATTERN}$`, "i");

export const commandArgv = z
  .array(
    nonEmpty(1_024).refine((v) => !v.includes("\0"), { message: "Command contains a null byte" }),
  )
  .min(1)
  .max(32);

export function parseJsonContract<T>(
  content: string,
  fileName: string,
  schema: z.ZodType<T>,
  ErrorCtor: new (message: string) => Error,
): T {
  if (new TextEncoder().encode(content).byteLength > 64 * 1_024)
    throw new ErrorCtor(`${fileName} exceeds 64 KiB`);
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    throw new ErrorCtor(`${fileName} is not valid JSON`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const location = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new ErrorCtor(`${fileName} is invalid${location}: ${issue?.message ?? "unknown error"}`);
  }
  return parsed.data;
}

export function formatUuidV5(digest: Uint8Array, fixedVariant = false): string {
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & (fixedVariant ? 0x0f : 0x3f)) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export const IGNORED_REPO_PATH =
  /(?:^|\/)(?:node_modules|dist|build|\.git|\.next|\.astro|coverage)(?:\/|$)/i;

export function hasParentCycle(
  items: readonly { id: string; parentId?: string | null | undefined }[],
  id: string,
  parentId: string | null,
): boolean {
  const parents = new Map(items.map((item) => [item.id, item.parentId]));
  const seen = new Set([id]);
  let current: string | null | undefined = parentId;
  while (current) {
    if (seen.has(current)) return true;
    seen.add(current);
    current = parents.get(current);
  }
  return false;
}

export function resolveScopedChoice<
  T extends { libraryId: string; scope: string; role: string; state: string },
>(choices: readonly T[], libraryId: string, role: string, personal = true): T | undefined {
  let effective: T | undefined;
  for (const scope of ["system", "project", ...(personal ? ["personal"] : [])]) {
    const choice = choices.find(
      (item) => item.libraryId === libraryId && item.scope === scope && item.role === role,
    );
    if (effective?.state !== "required" && choice && choice.state !== "inherit") effective = choice;
  }
  return effective;
}

type ToolOption = z.ZodObject<{ name: z.ZodLiteral<string>; arguments: z.ZodType }>;

export function buildToolCatalogue<O extends readonly ToolOption[]>(
  union: { readonly options: O },
  descriptions: Record<O[number]["shape"]["name"]["value"], string>,
  io?: "input",
) {
  return union.options.map((option) => {
    const name = option.shape.name.value as O[number]["shape"]["name"]["value"];
    return {
      name,
      description: descriptions[name],
      inputSchema: z.toJSONSchema(option.shape.arguments, {
        target: "draft-7",
        ...(io ? { io } : {}),
      }),
    };
  });
}
