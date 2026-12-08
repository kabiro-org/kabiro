import { createHash } from "node:crypto";
import { z } from "zod";
import { requirementContentInput } from "../requirement/content";
import { trimmed } from "../schema-primitives";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export const monitoringDigest = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");

export const monitoringDiagnosis = z.strictObject({
  outcome: z.enum(["fix", "insufficient-context", "not-application-defect"]),
  explanation: trimmed(4_000),
  title: trimmed(200),
  requirements: requirementContentInput.nullable(),
  code: z.array(z.strictObject({ path: z.string(), commitSha: z.string() })).max(12),
});
