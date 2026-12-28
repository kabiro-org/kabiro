import { resolveScopedChoice } from "#domain/schema-primitives";
import type {
  LibraryChoice,
  SkillContent,
  SkillLibraryEntry,
  SkillLibraryView,
  SkillRole,
  SkillScope,
} from "#domain/skills-and-mcp";

const starterCovers: Readonly<Record<string, string>> = {
  "faca0001-0000-4000-8000-000000000001": "requirements-interview",
  "faca0001-0000-4000-8000-000000000002": "diagnosing-bugs",
  "faca0001-0000-4000-8000-000000000003": "verify-completion",
  "faca0001-0000-4000-8000-000000000004": "grill-me",
  "faca0001-0000-4000-8000-000000000005": "tdd",
  "faca0001-0000-4000-8000-000000000006": "code-review",
  "faca0001-0000-4000-8000-000000000007": "frontend-design",
};

export const skillCover = (libraryId: string) =>
  `/art/skills/${starterCovers[libraryId] ?? "personal-fallback"}.webp`;

export type SkillChoiceState = LibraryChoice["state"];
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

export const resolveSkillScope = (
  view: SkillLibraryView | undefined,
  projectId: string | undefined,
  managing: boolean,
  target: "project" | "system",
): SkillScope =>
  managing && (view?.canManageProject || view?.canManageSystem)
    ? view?.canManageProject && projectId
      ? view?.canManageSystem
        ? target
        : "project"
      : "system"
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
  return { own, inherited, effective, compatible, enabled };
}

export const visibleSkillEntries = (
  view: SkillLibraryView | undefined,
  managing: boolean,
  scope: SkillScope,
  rawQuery: string,
) => {
  const q = rawQuery.trim().toLocaleLowerCase();
  return (view?.entries ?? [])
    .filter((entry) => {
      if (
        managing &&
        (entry.scope === "personal" || (scope === "system" && entry.scope !== "system"))
      )
        return false;
      const { name, description, key } = entry.current.content;
      return !q || `${name} ${description} ${key}`.toLocaleLowerCase().includes(q);
    })
    .toSorted((a, b) => a.current.content.name.localeCompare(b.current.content.name));
};
