import type { EnvironmentSettingsView, EnvironmentWrite } from "#domain/project";
import { t } from "../../app/i18n/client";

export const grants = ["runtime", "verification"] as const;
export type EnvironmentGrant = (typeof grants)[number];

export const grantLabel = (grant: EnvironmentGrant): string =>
  t(grant === "runtime" ? "settingsCore.envGrantRuntime" : "settingsCore.envGrantVerification");

export type EnvironmentVariable = EnvironmentWrite["variables"][number];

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

export function filterVariables(
  variables: EnvironmentVariable[],
  search: string,
  editingIndex: number | undefined,
): Array<{ variable: EnvironmentVariable; index: number }> {
  const query = search.trim().toLowerCase();
  return variables
    .map((variable, index) => ({ variable, index }))
    .filter(
      ({ variable, index }) =>
        editingIndex === index || variable.name.toLowerCase().includes(query),
    )
    .sort((left, right) => left.variable.name.localeCompare(right.variable.name));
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
