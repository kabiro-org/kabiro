import {
  type LibraryChoice,
  type LibraryCover,
  resolveLibraryChoice,
  type SkillContent,
  type SkillLibraryEntry,
  type SkillLibraryView,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";
import type { LibraryFilterState } from "../../app/ui/library-chrome";
import { libraryCoverURL } from "../../integrations/library-covers/catalog";

const covers: Readonly<Record<string, string>> = {
  "faca0001-0000-4000-8000-000000000001": "requirements-interview",
  "faca0001-0000-4000-8000-000000000002": "diagnosing-bugs",
  "faca0001-0000-4000-8000-000000000003": "verify-completion",
  "faca0001-0000-4000-8000-000000000004": "grill-me",
  "faca0001-0000-4000-8000-000000000005": "tdd",
  "faca0001-0000-4000-8000-000000000006": "code-review",
  "faca0001-0000-4000-8000-000000000007": "frontend-design",
};
const summaries: Readonly<Record<string, [original: string, short: string]>> = {
  "requirements-interview": [
    "Clarify intended behavior and acceptance criteria while defining a requirement.",
    "Turn an idea into clear requirements.",
  ],
  "diagnosing-bugs": [
    "Investigate a reported bug or regression before changing code. Build only, includes a script.",
    "Find the cause before changing code.",
  ],
  "verify-completion": [
    "Check evidence before claiming requested work is complete.",
    "Check the evidence before calling it done.",
  ],
  "grill-me": [
    "Only when the human explicitly invokes /grill-me to stress-test a design.",
    "Stress-test a decision with deeper questions.",
  ],
  tdd: [
    "Develop a behavior change through small failing-test, implementation and cleanup steps.",
    "Change behavior one passing test at a time.",
  ],
  "code-review": [
    "Review the exact proposed diff against approved requirements and repository conventions.",
    "Find defects in the proposed change.",
  ],
  "frontend-design": [
    "Build a usable interface within the existing design system and any enabled corporate guidance.",
    "Build clear, usable interfaces.",
  ],
};

export const skillCover = (libraryId: string, cover?: LibraryCover | null) =>
  cover
    ? libraryCoverURL(cover.key, "skill")
    : `/art/skills/${covers[libraryId] ?? "personal-fallback"}.webp`;

export function skillSummary(content: Pick<SkillContent, "key" | "description">) {
  const summary = summaries[content.key];
  return summary?.[0] === content.description ? summary[1] : content.description;
}

export type SkillChoiceState = LibraryChoice["state"];
export type SkillFilters = LibraryFilterState;
export type SkillEditorDraft = {
  content: SkillContent;
  entry?: SkillLibraryEntry;
  warnings?: string[];
};

export const defaultNewSkillContent = (): SkillContent => ({
  key: "custom-skill",
  name: "",
  description: "",
  instructions: "",
  roles: ["planning", "build"],
  references: [],
});

export const resolveManagementScope = (
  view: SkillLibraryView | undefined,
  projectId: string | undefined,
  target: "project" | "system",
): "project" | "system" =>
  view?.canManageProject && projectId ? (view?.canManageSystem ? target : "project") : "system";

export const resolveSkillScope = (
  view: SkillLibraryView | undefined,
  projectId: string | undefined,
  managing: boolean,
  target: "project" | "system",
): SkillScope =>
  managing && (view?.canManageProject || view?.canManageSystem)
    ? resolveManagementScope(view, projectId, target)
    : "personal";

export function skillAvailability(
  entry: SkillLibraryEntry,
  choices: LibraryChoice[],
  scope: SkillScope,
  role: SkillRole,
) {
  const scoped = choices.filter(
    (c) =>
      scope === "personal" || (scope === "project" ? c.scope !== "personal" : c.scope === "system"),
  );
  const own = scoped.find((c) => c.libraryId === entry.id && c.role === role && c.scope === scope);
  const inherited = resolveLibraryChoice(
    scoped.filter((c) => c.scope !== scope),
    entry.id,
    role,
  );
  const effective = resolveLibraryChoice(scoped, entry.id, role);
  const compatible = entry.current.content.roles.includes(role);
  const enabled = compatible && Boolean(effective && effective.state !== "disable");
  return {
    own,
    inherited,
    effective,
    compatible,
    enabled,
    required: enabled && effective?.state === "required",
    locked: inherited?.state === "required",
  };
}

function matchesSkill(
  entry: SkillLibraryEntry,
  choices: LibraryChoice[],
  scope: SkillScope,
  filters: SkillFilters,
) {
  if (filters.owner !== "all" && entry.scope !== filters.owner) return false;
  const roles = filters.role === "all" ? (["planning", "build"] as const) : [filters.role];
  const states = roles
    .map((role) => skillAvailability(entry, choices, scope, role))
    .filter((s) => s.compatible);
  if (!states.length) return false;
  const query = filters.query.trim().toLocaleLowerCase();
  const { name, description, key } = entry.current.content;
  if (query && !`${name} ${description} ${key}`.toLocaleLowerCase().includes(query)) return false;
  if (filters.availability === "enabled") return states.some((s) => s.enabled);
  if (filters.availability === "disabled") return states.every((s) => !s.enabled);
  if (filters.availability === "required") return states.some((s) => s.required);
  return true;
}

export const visibleSkillEntries = (
  view: SkillLibraryView | undefined,
  managing: boolean,
  scope: SkillScope,
  filters: SkillFilters,
) =>
  (view?.entries ?? [])
    .filter(
      (entry) =>
        (!managing ||
          (entry.scope !== "personal" && (scope !== "system" || entry.scope === "system"))) &&
        matchesSkill(entry, view?.choices ?? [], scope, filters),
    )
    .toSorted((a, b) => a.current.content.name.localeCompare(b.current.content.name));

export async function decodeUploadedFile(
  file: File,
): Promise<{ body: string; encoding: "utf8" | "base64" }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return { body: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf8" };
  } catch {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { body: btoa(binary), encoding: "base64" };
  }
}
