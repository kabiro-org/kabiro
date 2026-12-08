import { z } from "zod";
import { sha1Hex, trimmed } from "../schema-primitives";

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
  context: longText,
  proposedChanges: longText,
  decisions: z.array(shortItem).max(20),
  assumptions: z.array(shortItem).max(20),
  risks: z.array(shortItem).max(20),
  validation: z
    .array(z.strictObject({ criterion: z.int().min(1).max(100), check: shortItem }))
    .min(1)
    .max(100),
  diagrams: z.array(architectureDiagramInput).max(2),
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
