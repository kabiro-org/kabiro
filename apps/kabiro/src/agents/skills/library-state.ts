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

const skillScopeLabel = (scope: SkillScope) =>
  scope === "personal" ? "Only me" : scope === "project" ? "Project" : "Kabiro";
export type SkillChoiceState = LibraryChoice["state"];
export type SkillFilters = {
  query: string;
  owner: "all" | SkillScope;
  role: "all" | SkillRole;
  availability: "all" | "enabled" | "disabled" | "required" | "updates";
};

export function skillAvailability(
  entry: SkillLibraryEntry,
  choices: LibraryChoice[],
  scope: SkillScope,
  role: SkillRole,
) {
  const scoped = choices.filter(
    (choice) =>
      scope === "personal" ||
      (scope === "project" ? choice.scope !== "personal" : choice.scope === "system"),
  );
  const own = scoped.find(
    (choice) => choice.libraryId === entry.id && choice.role === role && choice.scope === scope,
  );
  const inherited = resolveLibraryChoice(
    scoped.filter((choice) => choice.scope !== scope),
    entry.id,
    role,
  );
  const effective = resolveLibraryChoice(scoped, entry.id, role);
  const latest = entry.revisions[0];
  const revision = entry.revisions.find((item) => item.id === effective?.revisionId) ?? latest;
  const compatible = revision?.content.roles.includes(role) ?? false;
  const enabled = compatible && Boolean(effective && effective.state !== "disable");
  const required = enabled && effective?.state === "required";
  const source = effective?.scope;
  return {
    own,
    inherited,
    effective,
    latest,
    revision,
    compatible,
    enabled,
    required,
    locked: inherited?.state === "required",
    updateAvailable: Boolean(effective && revision && latest && revision.id !== latest.id),
    label: !compatible
      ? "Not compatible"
      : required
        ? `Required by ${skillScopeLabel(source ?? "system")}`
        : enabled
          ? source === "personal"
            ? "On · Your choice"
            : `On · ${skillScopeLabel(source ?? "system")} default`
          : source === "personal"
            ? "Off · Your choice"
            : "Off",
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
    .filter((state) => state.compatible);
  if (!states.length) return false;
  const query = filters.query.trim().toLocaleLowerCase();
  // Search the displayed pinned versions as well as the latest publication.
  if (
    query &&
    ![entry.revisions[0], ...states.map((state) => state.revision)].some(
      (revision) =>
        revision &&
        `${revision.content.name} ${revision.content.description} ${revision.content.key}`
          .toLocaleLowerCase()
          .includes(query),
    )
  )
    return false;
  switch (filters.availability) {
    case "enabled":
      return states.some((state) => state.enabled);
    case "disabled":
      return states.every((state) => !state.enabled);
    case "required":
      return states.some((state) => state.required);
    case "updates":
      return states.some((state) => state.updateAvailable);
    default:
      return true;
  }
}

export type SkillEditorDraft = {
  content: SkillContent;
  entry?: SkillLibraryEntry;
  warnings?: string[];
};

export type SkillViewMode =
  | { kind: "browse"; lastTarget: "project" | "system" }
  | {
      kind: "manage";
      target: "project" | "system";
    };

export type SkillSurfaceState =
  | { kind: "browser"; selectedId?: string; retainedDraft?: SkillEditorDraft }
  | { kind: "editor"; selectedId?: string; draft: SkillEditorDraft }
  | { kind: "import"; selectedId?: string };

export type SkillActivityState =
  | { kind: "idle"; status: string; error: string }
  | { kind: "loading"; status: string; error: string }
  | { kind: "saving"; refreshing: boolean; status: string; error: string };

export const initialSkillFilters = (): SkillFilters => ({
  query: "",
  owner: "all",
  role: "all",
  availability: "all",
});

export const initialSkillViewMode = (): SkillViewMode => ({
  kind: "browse",
  lastTarget: "project",
});

export const initialSkillSurface = (): SkillSurfaceState => ({
  kind: "browser",
});

export const initialSkillActivity = (): SkillActivityState => ({
  kind: "idle",
  status: "",
  error: "",
});

function defaultNewSkillContent(): SkillContent {
  return {
    key: "custom-skill",
    name: "",
    description: "",
    instructions: "",
    roles: ["planning", "build"],
    references: [],
  };
}

export function activeSkillDraft(surface: SkillSurfaceState): SkillEditorDraft | undefined {
  if (surface.kind === "editor") return surface.draft;
  if (surface.kind === "browser") return surface.retainedDraft;
  return undefined;
}

export function openSkillEditor(
  surface: SkillSurfaceState,
  entry?: SkillLibraryEntry,
): SkillSurfaceState {
  const existing = activeSkillDraft(surface);
  const draft: SkillEditorDraft = existing ?? {
    ...(entry ? { entry } : {}),
    content: entry?.revisions[0]?.content ?? defaultNewSkillContent(),
  };
  return {
    kind: "editor",
    ...(surface.selectedId ? { selectedId: surface.selectedId } : {}),
    draft,
  };
}

export function openSkillSourceUpdateEditor(
  surface: SkillSurfaceState,
  entry: SkillLibraryEntry,
  content: SkillContent,
  warnings: string[],
): SkillSurfaceState {
  return {
    kind: "editor",
    ...(surface.selectedId ? { selectedId: surface.selectedId } : {}),
    draft: { entry, content, warnings },
  };
}

export function closeSkillEditor(surface: SkillSurfaceState): SkillSurfaceState {
  const retained = activeSkillDraft(surface);
  return {
    kind: "browser",
    ...(surface.selectedId ? { selectedId: surface.selectedId } : {}),
    ...(retained ? { retainedDraft: retained } : {}),
  };
}

export function discardSkillDraft(surface: SkillSurfaceState): SkillSurfaceState {
  return {
    kind: "browser",
    ...(surface.selectedId ? { selectedId: surface.selectedId } : {}),
  };
}

export function openSkillImport(surface: SkillSurfaceState): SkillSurfaceState {
  if (activeSkillDraft(surface)) return surface;
  return {
    kind: "import",
    ...(surface.selectedId ? { selectedId: surface.selectedId } : {}),
  };
}

export function closeSkillImport(surface: SkillSurfaceState): SkillSurfaceState {
  return {
    kind: "browser",
    ...(surface.selectedId ? { selectedId: surface.selectedId } : {}),
  };
}

export function applySkillImportPreview(
  surface: SkillSurfaceState,
  preview: SkillEditorDraft,
): SkillSurfaceState {
  return {
    kind: "editor",
    ...(surface.selectedId ? { selectedId: surface.selectedId } : {}),
    draft: preview,
  };
}

export function selectSkillEntry(
  surface: SkillSurfaceState,
  selectedId: string | undefined,
): SkillSurfaceState {
  if (surface.kind === "editor") {
    return {
      kind: "editor",
      draft: surface.draft,
      ...(selectedId ? { selectedId } : {}),
    };
  }
  if (surface.kind === "import") {
    return {
      kind: "import",
      ...(selectedId ? { selectedId } : {}),
    };
  }
  return {
    kind: "browser",
    ...(surface.retainedDraft ? { retainedDraft: surface.retainedDraft } : {}),
    ...(selectedId ? { selectedId } : {}),
  };
}

export function enterSkillManageMode(mode: SkillViewMode): SkillViewMode {
  return mode.kind === "manage" ? mode : { kind: "manage", target: mode.lastTarget };
}

export function exitSkillManageMode(mode: SkillViewMode): SkillViewMode {
  return mode.kind === "browse" ? mode : { kind: "browse", lastTarget: mode.target };
}

export function setSkillManageTarget(
  mode: SkillViewMode,
  target: "project" | "system",
): SkillViewMode {
  return mode.kind === "manage"
    ? { kind: "manage", target }
    : { kind: "browse", lastTarget: target };
}

export function canManageSkills(view: SkillLibraryView | undefined) {
  return Boolean(view?.canManageProject || view?.canManageSystem);
}

export function resolveManagementScope(
  view: SkillLibraryView | undefined,
  projectId: string | undefined,
  mode: SkillViewMode,
): "project" | "system" {
  const target = mode.kind === "manage" ? mode.target : mode.lastTarget;
  return view?.canManageProject && projectId
    ? view?.canManageSystem
      ? target
      : "project"
    : "system";
}

export function resolveSkillScope(
  view: SkillLibraryView | undefined,
  projectId: string | undefined,
  mode: SkillViewMode,
): SkillScope {
  return mode.kind === "manage" && canManageSkills(view)
    ? resolveManagementScope(view, projectId, mode)
    : "personal";
}

export function activeSkillFilterCount(filters: SkillFilters) {
  return [filters.owner, filters.role, filters.availability].filter((value) => value !== "all")
    .length;
}

export function visibleSkillEntries(
  view: SkillLibraryView | undefined,
  mode: SkillViewMode,
  scope: SkillScope,
  filters: SkillFilters,
) {
  const managing = mode.kind === "manage";
  return (view?.entries ?? [])
    .filter(
      (entry) =>
        entry.revisions.length &&
        (!managing ||
          (entry.scope !== "personal" && (scope !== "system" || entry.scope === "system"))) &&
        matchesSkill(entry, view?.choices ?? [], scope, filters),
    )
    .toSorted((a, b) =>
      (a.revisions[0]?.content.name ?? "").localeCompare(b.revisions[0]?.content.name ?? ""),
    );
}

export function skillActivityBusy(activity: SkillActivityState) {
  return activity.kind === "saving";
}

export function skillActivityLoading(activity: SkillActivityState) {
  return activity.kind === "loading" || (activity.kind === "saving" && activity.refreshing);
}

export function skillActivityStatusText(activity: SkillActivityState) {
  if (activity.kind === "saving") return "Saving…";
  if (activity.kind === "loading") return "Loading skills…";
  return activity.status;
}

export function beginSkillLoad(activity: SkillActivityState): SkillActivityState {
  if (activity.kind === "saving") return { ...activity, refreshing: true };
  return { kind: "loading", status: activity.status, error: activity.error };
}

export function finishSkillLoad(activity: SkillActivityState): SkillActivityState {
  if (activity.kind === "saving") return { ...activity, refreshing: false };
  return { kind: "idle", status: activity.status, error: activity.error };
}

export function finishSkillMutation(activity: SkillActivityState): SkillActivityState {
  if (activity.kind !== "saving") return activity;
  return { kind: "idle", status: activity.status, error: activity.error };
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

export function skillInvocationQuery(text: string, start: number, end = start) {
  if (start !== end) return null;
  return /(?:^|\s)\/([a-z0-9-]*)$/.exec(text.slice(0, start))?.[1] ?? null;
}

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
