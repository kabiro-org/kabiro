import { t } from "../../app/i18n/client";
import { LibraryFilterSelect } from "../../app/ui/library-chrome";
import type { createSettingsAction } from "../../shared/settings-action";

export type LibraryScope = "personal" | "project" | "system";

export const libraryChoiceOptions = (
  scope: LibraryScope,
  inheritLabel: string,
  disableEnable = false,
) => [
  { value: "inherit", label: inheritLabel },
  {
    value: "enable",
    label: t("settingsOps.optionEnable"),
    ...(disableEnable ? { disabled: true } : {}),
  },
  { value: "disable", label: t("settingsOps.optionDisable") },
  ...(scope !== "personal"
    ? [
        {
          value: "required",
          label: t("settingsOps.optionRequired"),
          ...(disableEnable ? { disabled: true } : {}),
        },
      ]
    : []),
];

export const LibraryScopeField = (props: {
  label: string;
  value: LibraryScope;
  disabled: boolean;
  canManageProject: boolean;
  canManageSystem: boolean;
  hasProject: boolean;
  personalLabel: string;
  projectLabel: string;
  systemLabel: string;
  onChange: (scope: LibraryScope) => void;
}) => (
  <LibraryFilterSelect
    label={props.label}
    value={props.value}
    disabled={props.disabled}
    options={[
      { value: "personal", label: props.personalLabel },
      ...(props.canManageProject && props.hasProject
        ? [{ value: "project", label: props.projectLabel }]
        : []),
      ...(props.canManageSystem ? [{ value: "system", label: props.systemLabel }] : []),
    ]}
    onChange={(value) => props.onChange(value as LibraryScope)}
  />
);

export const createLibraryMutator =
  (
    action: ReturnType<typeof createSettingsAction>,
    reload: () => Promise<unknown>,
    onReloadError?: () => void,
  ) =>
  async (run: () => Promise<unknown>, notice: string) => {
    const outcome = await action.run(
      async () => {
        await run();
        await reload();
        return notice;
      },
      { notice: (text) => text },
    );
    if (outcome.ok) onReloadError?.();
    return outcome.ok;
  };
