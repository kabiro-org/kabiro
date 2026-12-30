import type { EnvironmentSettingsView, EnvironmentWrite } from "#domain/project";
import { t } from "../../app/i18n/client";

export const grants = ["runtime", "verification"] as const;
export type EnvironmentVariable = EnvironmentWrite["variables"][number];
export type DraftEnvironmentVariable = EnvironmentVariable & { id: string };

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
  variables: DraftEnvironmentVariable[],
  search: string,
  editingID: string | undefined,
): DraftEnvironmentVariable[] {
  const q = search.trim().toLowerCase();
  return variables
    .filter((v) => editingID === v.id || v.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function mergeImportedVariables(
  items: DraftEnvironmentVariable[],
  entries: Array<{ name: string; value: string }>,
  defaultVerification = false,
): DraftEnvironmentVariable[] {
  const out = [...items];
  for (const e of entries) {
    const i = out.findIndex((item) => item.name === e.name);
    if (i < 0)
      out.push({ id: crypto.randomUUID(), ...e, runtime: true, verification: defaultVerification });
    else if (out[i]) out[i] = { ...out[i], value: e.value };
  }
  return out;
}

const pendingSecretPrefills = new Map<string, readonly string[]>();

export function stageEnvironmentSecretPrefill(projectID: string, names: readonly string[]) {
  const clean = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (clean.length) {
    pendingSecretPrefills.set(projectID, clean);
    if (pendingSecretPrefills.size > 128) {
      const oldest = pendingSecretPrefills.keys().next().value;
      if (oldest !== undefined) pendingSecretPrefills.delete(oldest);
    }
  }
}

export function consumeEnvironmentSecretPrefill(projectID: string): string[] {
  const names = pendingSecretPrefills.get(projectID);
  if (!names) return [];
  pendingSecretPrefills.delete(projectID);
  return [...names];
}
