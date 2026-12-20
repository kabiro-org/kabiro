import { resolveScopedChoice } from "#domain/schema-primitives";
import {
  type LibraryChoice,
  type LibraryCoverKey,
  libraryCoverURL,
  type SkillContent,
  type SkillLibraryEntry,
  type SkillLibraryView,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";
import type { LibraryFilterState } from "../../app/ui/library-chrome";

const starterCovers: Readonly<Record<string, string>> = {
  "faca0001-0000-4000-8000-000000000001": "requirements-interview",
  "faca0001-0000-4000-8000-000000000002": "diagnosing-bugs",
  "faca0001-0000-4000-8000-000000000003": "verify-completion",
  "faca0001-0000-4000-8000-000000000004": "grill-me",
  "faca0001-0000-4000-8000-000000000005": "tdd",
  "faca0001-0000-4000-8000-000000000006": "code-review",
  "faca0001-0000-4000-8000-000000000007": "frontend-design",
};

export const skillCover = (libraryId: string, coverKey?: LibraryCoverKey | null) =>
  coverKey
    ? libraryCoverURL(coverKey, "skill")
    : `/art/skills/${starterCovers[libraryId] ?? "personal-fallback"}.webp`;

export type SkillChoiceState = LibraryChoice["state"];
export type SkillFilters = LibraryFilterState;
export type SkillEditorDraft = {
  content: SkillContent;
  entry?: SkillLibraryEntry;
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
  const inherited = resolveScopedChoice(
    scoped.filter((c) => c.scope !== scope),
    entry.id,
    role,
  );
  const effective = resolveScopedChoice(scoped, entry.id, role);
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
