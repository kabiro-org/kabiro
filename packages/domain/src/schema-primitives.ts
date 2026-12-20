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
  (v) => (v === null ? undefined : v instanceof Date ? v.toISOString() : v),
  z.string().optional(),
);

export function optionalEnum<const TValues extends readonly [string, ...string[]]>(
  values: TValues,
) {
  return z.preprocess((v) => (v === null ? undefined : v), z.enum(values).optional());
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
export const IGNORED_REPO_PATH =
  /(?:^|\/)(?:node_modules|dist|build|\.git|\.next|\.astro|coverage)(?:\/|$)/i;

export const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;

export const hasUnique = <T>(items: readonly T[], by?: (v: T) => unknown) =>
  new Set(by ? items.map(by) : items).size === items.length;

export const toolCall = <Name extends string, Args extends z.ZodType>(name: Name, args: Args) =>
  z.strictObject({ name: z.literal(name), arguments: args });

export const isPlainUrl = (
  url: URL,
  protocol: string | readonly string[] = "https:",
  expectedPath?: string,
) =>
  (typeof protocol === "string" ? url.protocol === protocol : protocol.includes(url.protocol)) &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  (expectedPath === undefined || url.pathname === expectedPath);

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
  if (utf8Bytes(content) > 64 * 1_024) throw new ErrorCtor(`${fileName} exceeds 64 KiB`);
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    throw new ErrorCtor(`${fileName} is not valid JSON`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const loc = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new ErrorCtor(`${fileName} is invalid${loc}: ${issue?.message ?? "unknown error"}`);
  }
  return parsed.data;
}

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, item]) => `${JSON.stringify(k)}:${canonicalJSON(item)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function formatUuidV5(digest: Uint8Array, fixedVariant = false): string {
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & (fixedVariant ? 0x0f : 0x3f)) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function hasParentCycle(
  items: readonly { id: string; parentId?: string | null | undefined }[],
  id: string,
  parentId: string | null,
): boolean {
  const parents = new Map(items.map((item) => [item.id, item.parentId]));
  const seen = new Set([id]);
  for (let cur: string | null | undefined = parentId; cur; cur = parents.get(cur)) {
    if (seen.has(cur)) return true;
    seen.add(cur);
  }
  return false;
}

export function resolveScopedChoice<
  T extends { libraryId: string; scope: string; role: string; state: string },
>(choices: readonly T[], libraryId: string, role: string, personal = true): T | undefined {
  let effective: T | undefined;
  for (const scope of ["system", "project", ...(personal ? ["personal"] : [])]) {
    const choice = choices.find(
      (i) => i.libraryId === libraryId && i.scope === scope && i.role === role,
    );
    if (effective?.state !== "required" && choice && choice.state !== "inherit") effective = choice;
  }
  return effective;
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(kabiro-grant|token|secret|password|signature|api[-_]?key)=([^&\s"']+)/gi, "$1=[redacted]"],
  [/(authorization["']?[ \t]*:[ \t]*["']?)(bearer|basic)[ \t]+[^\s"'\r\n}]+/gi, "$1$2 [redacted]"],
  [/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]"],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[redacted]@"],
  [/(\bx[-_]api[-_]key(["'])?[ \t]*:[ \t]*\2)[^\r\n"' ,;}]*(?=\2|$|[\s,;}])/gi, "$1[redacted]"],
  [
    /\b((?:api[_-]?key|token|secret|password|authorization)["']?\s*[=:]\s*["']?)[^\s,;'"&]{8,}/gi,
    "$1[redacted]",
  ],
  [/(\b(?:set-)?cookie["']?[ \t]*:[ \t]*\[)[^\]\r\n]*(\])/gi, '$1"[redacted]"$2'],
  [/(\b(?:set-)?cookie"?[ \t]*:[ \t]*")[^"\r\n]*(")/gi, "$1[redacted]$2"],
  [/(\b(?:set-)?cookie'?[ \t]*:[ \t]*')[^'\r\n]*(')/gi, "$1[redacted]$2"],
  [/(\b(?:set-)?cookie:[ \t]*)(?!["'[\r\n])[^\r\n]+/gi, "$1[redacted]"],
];

export const redactSecrets = (text: string): string =>
  SECRET_PATTERNS.reduce((acc, [pattern, repl]) => acc.replace(pattern, repl), text);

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
