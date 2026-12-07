import { createHash } from "node:crypto";
import { z } from "zod";
import { requirementContentInput } from "../requirement/content";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export const monitoringDigest = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");

export const monitoringDiagnosis = z
  .object({
    outcome: z.enum(["fix", "insufficient-context", "not-application-defect"]),
    explanation: z.string().trim().min(1).max(4_000),
    title: z.string().trim().min(1).max(200),
    requirements: requirementContentInput.nullable(),
    code: z.array(z.object({ path: z.string(), commitSha: z.string() }).strict()).max(12),
  })
  .strict();
