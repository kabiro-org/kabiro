import { z } from "zod";
import { posInt, sha1Hex, trimmed, trimmedOpt } from "./schema-primitives";

export const requirementContentInput = z.strictObject({
  summary: trimmed(10_000),
  acceptanceCriteria: z
    .array(trimmed(2_000))
    .min(1)
    .max(100)
    .describe(
      "Typically 3–6 concise, verifiable acceptance criteria proportional to the settled scope (max 8 unless the user explicitly specified more distinct requirements). Never pad with unasked edge cases or micro-criteria.",
    ),
  nonGoals: z
    .array(trimmed(2_000))
    .max(100)
    .default([])
    .describe("0–3 concrete exclusions only when needed to prevent likely scope creep; prefer []."),
});

export type RequirementContent = z.infer<typeof requirementContentInput>;

export const ticketDocumentInput = z.strictObject({
  commandId: z.uuid(),
  expectedVersion: posInt,
  expectedDocumentId: z.uuid().nullable(),
  requirementRevisionId: z.uuid().nullable(),
  title: trimmed(200),
  description: z.string().max(10_000),
  requirement: requirementContentInput
    .extend({
      summary: trimmedOpt(10_000),
      acceptanceCriteria: z.array(trimmedOpt(2_000)).max(100),
      nonGoals: z.array(trimmedOpt(2_000)).max(100),
    })
    .nullable(),
  proposalEntryId: z.uuid().optional(),
});

export type TicketDocumentInput = z.infer<typeof ticketDocumentInput>;

export const ticketFollowUpInput = z.strictObject({
  commandId: z.uuid(),
  expectedDocumentId: z.uuid().nullable(),
  requirementRevisionId: z.uuid(),
});

export type TicketFollowUpInput = z.infer<typeof ticketFollowUpInput>;

function unique(values: readonly string[], field: string) {
  if (new Set(values).size !== values.length)
    throw new Error(`${field} must not contain duplicates`);
}

function normalizeFormattingText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function requirementFormattingKey(canonical: string): string {
  try {
    const parsed = requirementContentInput.safeParse(JSON.parse(canonical));
    if (!parsed.success) return normalizeFormattingText(canonical);
    return JSON.stringify({
      summary: normalizeFormattingText(parsed.data.summary),
      acceptanceCriteria: parsed.data.acceptanceCriteria.map(normalizeFormattingText),
      nonGoals: parsed.data.nonGoals.map(normalizeFormattingText),
    });
  } catch {
    return normalizeFormattingText(canonical);
  }
}

export function canonicalRequirementContent(input: RequirementContent) {
  const content = requirementContentInput.parse(input);
  unique(content.acceptanceCriteria, "Acceptance criteria");
  unique(content.nonGoals, "Non-goals");
  return JSON.stringify({
    acceptanceCriteria: content.acceptanceCriteria,
    nonGoals: content.nonGoals,
    summary: content.summary,
  });
}

const longText = trimmed(12_000);

const shortItem = trimmed(2_000);

// A deliberately small, self-contained diagram vocabulary. Rendering is a
// Kabiro adapter; sources must not load files, URLs, macros or other diagrams.
export const architectureDiagramInput = z
  .strictObject({ title: trimmed(160), description: shortItem, source: trimmed(16_000) })
  .superRefine(({ source }, context) => {
    if (
      !/^@startuml(?:[ \t]+[A-Za-z][A-Za-z0-9_-]{0,80})?[ \t]*\r?\n/.test(source) ||
      !/\r?\n@enduml$/.test(source) ||
      (source.match(/@startuml/g) ?? []).length !== 1 ||
      (source.match(/@enduml/g) ?? []).length !== 1 ||
      /^\s*!/m.test(source) ||
      /%|:\/\/|\[\[|<(?:img|image|script|svg|iframe)\b/i.test(source) ||
      /@(?:start|end)(?!uml\b)/i.test(source)
    )
      context.addIssue({
        code: "custom",
        path: ["source"],
        message: "Use one self-contained PlantUML diagram without includes, links or macros.",
      });
  });

export const technicalDesignContentInput = z.strictObject({
  context: longText.describe("2–4 concise bullets citing exact verified file paths and symbols."),
  proposedChanges: longText.describe(
    "Scannable file-by-file change plan scaled to the change's complexity (1–2 sentences per file for localized work).",
  ),
  decisions: z
    .array(shortItem)
    .max(20)
    .describe("0–3 real, non-obvious trade-offs only when alternatives exist; prefer []."),
  assumptions: z
    .array(shortItem)
    .max(20)
    .describe("0–3 non-obvious preconditions; prefer [] over obvious statements."),
  risks: z
    .array(shortItem)
    .max(20)
    .describe(
      "0–3 concrete failure-mode, migration, or security risks; prefer [] over platitudes.",
    ),
  validation: z
    .array(
      z.strictObject({
        criterion: z.int().min(1).max(100),
        check: shortItem.describe("One short line or exact executable check for this criterion."),
      }),
    )
    .min(1)
    .max(100),
  diagrams: z
    .array(architectureDiagramInput)
    .max(2)
    .describe(
      "Default []. Include 1–2 PlantUML diagrams ONLY for genuine multi-service, multi-process, or cross-boundary architecture changes.",
    ),
});

export type TechnicalDesignContent = z.infer<typeof technicalDesignContentInput>;

export const technicalPlanningBaseInput = z.strictObject({
  requestId: z.uuid().optional(),
  requirementRevisionId: z.uuid(),
  documentId: z.uuid().nullable(),
  previousDesignId: z.uuid().nullable(),
  sourceCommit: sha1Hex,
});

export type TechnicalPlanningBase = z.infer<typeof technicalPlanningBaseInput>;

export const saveTechnicalDesignInput = z.strictObject({
  commandId: z.uuid(),
  expectedRevisionId: z.uuid(),
  content: technicalDesignContentInput,
});

export function validateTechnicalDesignCoverage(
  content: TechnicalDesignContent,
  acceptanceCriteria: readonly string[],
) {
  const covered = new Set(content.validation.map((item) => item.criterion));
  if (
    content.validation.some((item) => item.criterion > acceptanceCriteria.length) ||
    acceptanceCriteria.some((_, index) => !covered.has(index + 1))
  )
    throw new Error("Map every acceptance criterion to a concrete validation step.");
}

// Autonomous Delivery is deliberately narrower than ordinary human-approved
// work. Unlisted paths require a human decision, not a broader model verdict.
export function applicationFixPath(path: string) {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === ".." || part.startsWith(".")) ||
    /(?:^|\/)(?:node_modules|vendor|dist|build|deploy|infra|infrastructure|terraform|helm|k8s|kubernetes|migrations|scripts|policies|policy|secrets|credentials)(?:\/|$)/i.test(
      path,
    ) ||
    /(?:^|\/)(?:AGENTS|SKILL|CONTEXT|README|Dockerfile|Containerfile)(?:\.|$)/i.test(path) ||
    /(?:^|\/)(?:[^/]*\.)?(?:config|setup)\.[^/]+$/i.test(path) ||
    /(?:secret|credential|private[-_]?key|auth[-_]?policy)/i.test(path)
  )
    return false;
  return /\.(?:tsx?|jsx?|mjs|cjs|go|py|rs|java|kt|cs|html|css|scss|sass|less|pcss|svelte|vue|astro|rb|php|exs?|swift|dart|zig|scala|c|h|cc|cpp|hpp|templ|erb|hbs|jinja2?|twig)$/i.test(
    path,
  );
}

export const applicationFixNonGoals = [
  "Do not change infrastructure, CI, dependencies, migrations, secrets, credentials, access policy or agent instructions.",
  "Do not weaken, skip or remove checks or regression coverage.",
  "Do not deploy to production or change the Project's System Contract.",
] as const;
