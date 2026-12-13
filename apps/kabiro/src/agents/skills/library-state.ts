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
const summaries: Readonly<Record<string, { original: string; short: string }>> = {
  "requirements-interview": {
    original: "Clarify intended behavior and acceptance criteria while defining a requirement.",
    short: "Turn an idea into clear requirements.",
  },
  "diagnosing-bugs": {
    original:
      "Investigate a reported bug or regression before changing code. Build only, includes a script.",
    short: "Find the cause before changing code.",
  },
  "verify-completion": {
    original: "Check evidence before claiming requested work is complete.",
    short: "Check the evidence before calling it done.",
  },
  "grill-me": {
    original: "Only when the human explicitly invokes /grill-me to stress-test a design.",
    short: "Stress-test a decision with deeper questions.",
  },
  tdd: {
    original:
      "Develop a behavior change through small failing-test, implementation and cleanup steps.",
    short: "Change behavior one passing test at a time.",
  },
  "code-review": {
    original:
      "Review the exact proposed diff against approved requirements and repository conventions.",
    short: "Find defects in the proposed change.",
  },
  "frontend-design": {
    original:
      "Build a usable interface within the existing design system and any enabled corporate guidance.",
    short: "Build clear, usable interfaces.",
  },
};

export const skillCover = (libraryId: string, cover?: LibraryCover | null) =>
  cover
    ? libraryCoverURL(cover.key, "skill")
    : `/art/skills/${covers[libraryId] ?? "personal-fallback"}.webp`;

export function skillSummary(content: Pick<SkillContent, "key" | "description">) {
  const summary = summaries[content.key];
  return summary?.original === content.description ? summary.short : content.description;
}

export type SkillChoiceState = LibraryChoice["state"];
export type SkillFilters = {
  query: string;
  owner: "all" | SkillScope;
  role: "all" | SkillRole;
  availability: "all" | "enabled" | "disabled" | "required";
};
export type SkillEditorDraft = {
  content: SkillContent;
  entry?: SkillLibraryEntry;
  warnings?: string[];
};

export const initialSkillFilters = (): SkillFilters => ({
  query: "",
  owner: "all",
  role: "all",
  availability: "all",
});

export const defaultNewSkillContent = (): SkillContent => ({
  key: "custom-skill",
  name: "",
  description: "",
  instructions: "",
  roles: ["planning", "build"],
  references: [],
});

export const activeSkillFilterCount = (filters: SkillFilters) =>
  [filters.owner, filters.role, filters.availability].filter((v) => v !== "all").length;

export function resolveManagementScope(
  view: SkillLibraryView | undefined,
  projectId: string | undefined,
  target: "project" | "system",
): "project" | "system" {
  return view?.canManageProject && projectId
    ? view?.canManageSystem
      ? target
      : "project"
    : "system";
}

export function resolveSkillScope(
  view: SkillLibraryView | undefined,
  projectId: string | undefined,
  managing: boolean,
  target: "project" | "system",
): SkillScope {
  return managing && (view?.canManageProject || view?.canManageSystem)
    ? resolveManagementScope(view, projectId, target)
    : "personal";
}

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

export function matchesSkill(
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

export function visibleSkillEntries(
  view: SkillLibraryView | undefined,
  managing: boolean,
  scope: SkillScope,
  filters: SkillFilters,
) {
  return (view?.entries ?? [])
    .filter(
      (entry) =>
        (!managing ||
          (entry.scope !== "personal" && (scope !== "system" || entry.scope === "system"))) &&
        matchesSkill(entry, view?.choices ?? [], scope, filters),
    )
    .toSorted((a, b) => a.current.content.name.localeCompare(b.current.content.name));
}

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

export const skillInvocationQuery = (text: string, start: number, end = start) =>
  start !== end ? null : (/(?:^|\s)\/([a-z0-9-]*)$/.exec(text.slice(0, start))?.[1] ?? null);

/** Insert guidance into the human draft. This never sends or activates anything. */
export function insertSkillInvocation(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  key: string,
) {
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(key)) throw new Error("Invalid Skill invocation");
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));
  const partial = /(?:^|\s)\/[a-z0-9-]*$/.exec(text.slice(0, start));
  const replaceFrom = partial ? start - partial[0].trimStart().length : start;
  const prefix = replaceFrom > 0 && !/\s/.test(text.charAt(replaceFrom - 1)) ? " " : "";
  const inserted = `${prefix}/${key} `;
  return {
    text: text.slice(0, replaceFrom) + inserted + text.slice(end),
    cursor: replaceFrom + inserted.length,
  };
}
