import type { EnvironmentSettingsView, EnvironmentWrite } from "#domain/project";
import { t } from "../../app/i18n/client";

export const grants = ["runtime", "verification"] as const;
export type EnvironmentVariable = EnvironmentWrite["variables"][number];

export const grantLabel = (grant: (typeof grants)[number]): string =>
  t(grant === "runtime" ? "settingsCore.envGrantRuntime" : "settingsCore.envGrantVerification");

export const isVariableChanged = (
  v: EnvironmentVariable,
  savedView: EnvironmentSettingsView | undefined,
): boolean => {
  const saved = savedView?.variables.find((item) => item.name === v.name);
  return !saved || v.value !== undefined || grants.some((g) => saved[g] !== v[g]);
};

export const isEnvironmentDirty = (
  variables: EnvironmentVariable[],
  savedView: EnvironmentSettingsView | undefined,
): boolean =>
  Boolean(
    savedView &&
      (variables.length !== savedView.variables.length ||
        variables.some((v) => isVariableChanged(v, savedView))),
  );

export function filterVariables(
  variables: EnvironmentVariable[],
  search: string,
  editingIndex: number | undefined,
) {
  const q = search.trim().toLowerCase();
  return variables
    .map((variable, index) => ({ variable, index }))
    .filter(
      ({ variable, index }) => editingIndex === index || variable.name.toLowerCase().includes(q),
    )
    .sort((a, b) => a.variable.name.localeCompare(b.variable.name));
}

export function mergeImportedVariables(
  items: EnvironmentVariable[],
  entries: Array<{ name: string; value: string }>,
): EnvironmentVariable[] {
  const out = [...items];
  for (const e of entries) {
    const i = out.findIndex((item) => item.name === e.name);
    if (i < 0) out.push({ ...e, runtime: true, verification: false });
    else if (out[i]) out[i] = { ...out[i], value: e.value };
  }
  return out;
}
