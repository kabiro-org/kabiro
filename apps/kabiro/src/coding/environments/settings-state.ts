import {
  type EnvironmentSettingsView,
  type EnvironmentWrite,
  parseEnvironmentPaste,
} from "#domain/project";
import { t } from "../../app/i18n/client";

export const grants = ["runtime", "verification"] as const;
export type EnvironmentGrant = (typeof grants)[number];

export const grantLabel = (grant: EnvironmentGrant): string =>
  t(grant === "runtime" ? "settingsCore.envGrantRuntime" : "settingsCore.envGrantVerification");

export type EnvironmentVariable = EnvironmentWrite["variables"][number];

export type VariableEditorState = { kind: "idle" } | { kind: "editing"; index: number };

export type EnvImportState =
  | { kind: "closed" }
  | {
      kind: "open";
      text: string;
      shown: boolean;
      result:
        | { kind: "idle" }
        | { kind: "preview"; entries: Array<{ name: string; value: string }> }
        | { kind: "error"; message: string };
    };

export type VariableFilters = {
  open: boolean;
  search: string;
  usage: "all" | EnvironmentGrant;
  state: "all" | "saved" | "draft";
};

export const defaultVariableFilters = (open = false): VariableFilters => ({
  open,
  search: "",
  usage: "all",
  state: "all",
});

export const activeFilterCount = (filters: VariableFilters, sort: string): number =>
  [filters.usage !== "all", filters.state !== "all", sort !== "name-asc"].filter(Boolean).length;

export function isVariableChanged(
  variable: EnvironmentVariable,
  savedView: EnvironmentSettingsView | undefined,
): boolean {
  const saved = savedView?.variables.find((item) => item.name === variable.name);
  return (
    !saved ||
    variable.value !== undefined ||
    grants.some((grant) => saved[grant] !== variable[grant])
  );
}

export const isEnvironmentDirty = (
  variables: EnvironmentVariable[],
  savedView: EnvironmentSettingsView | undefined,
): boolean =>
  Boolean(
    savedView &&
      (variables.length !== savedView.variables.length ||
        variables.some((variable) => isVariableChanged(variable, savedView))),
  );

export function filterAndSortVariables(
  variables: EnvironmentVariable[],
  savedView: EnvironmentSettingsView | undefined,
  filters: VariableFilters,
  sort: string,
  editor: VariableEditorState,
): Array<{ variable: EnvironmentVariable; index: number }> {
  const query = filters.search.trim().toLowerCase();
  const editingIndex = editor.kind === "editing" ? editor.index : undefined;
  return variables
    .map((variable, index) => ({ variable, index }))
    .filter(({ variable, index }) => {
      if (editingIndex === index) return true;
      const dirty = isVariableChanged(variable, savedView);
      return (
        variable.name.toLowerCase().includes(query) &&
        (filters.usage === "all" || variable[filters.usage]) &&
        (filters.state === "all" || (filters.state === "draft" ? dirty : !dirty))
      );
    })
    .sort((left, right) => {
      const aChanged = isVariableChanged(left.variable, savedView);
      const bChanged = isVariableChanged(right.variable, savedView);
      if (sort === "draft-first" && aChanged !== bChanged) return aChanged ? -1 : 1;
      const names = left.variable.name.localeCompare(right.variable.name);
      return sort === "name-desc" ? -names : names;
    });
}

export function mergeImportedVariables(
  items: EnvironmentVariable[],
  entries: Array<{ name: string; value: string }>,
): EnvironmentVariable[] {
  const result = [...items];
  for (const entry of entries) {
    const index = result.findIndex((item) => item.name === entry.name);
    if (index < 0) result.push({ ...entry, runtime: true, verification: false });
    else if (result[index]) result[index] = { ...result[index], value: entry.value };
  }
  return result;
}

export function previewEnvironmentImport(state: EnvImportState): EnvImportState {
  if (state.kind !== "open") return state;
  try {
    return { ...state, result: { kind: "preview", entries: parseEnvironmentPaste(state.text) } };
  } catch {
    return { ...state, result: { kind: "error", message: t("settingsCore.envImportError") } };
  }
}
