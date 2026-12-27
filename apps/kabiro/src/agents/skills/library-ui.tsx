import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import type { SkillRole } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import {
  LibraryFilterSelect,
  libraryAvailabilityHeading,
  localizedLibraryRole,
} from "../../app/ui/library-chrome";
import type { createSettingsAction } from "../../shared/settings-action";

export type LibraryScope = "personal" | "project" | "system";

const libraryChoiceOptions = (inheritLabel: string, disableEnable = false) => [
  { value: "inherit", label: inheritLabel },
  {
    value: "enable",
    label: t("settingsOps.optionEnable"),
    ...(disableEnable ? { disabled: true } : {}),
  },
  { value: "disable", label: t("settingsOps.optionDisable") },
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

export function LibraryAvailabilitySection(props: {
  class: string;
  ariaLabel: string;
  scope: LibraryScope;
  projectId?: string | undefined;
  projectName?: string | undefined;
  selectProjectHint: string;
  roles: readonly SkillRole[];
  itemName: string;
  roleLabel?: (role: SkillRole) => string;
  rowState: (role: SkillRole) => {
    value: string;
    disabled: boolean;
    inheritLabel: string;
    disableEnable?: boolean;
    below?: JSX.Element;
  };
  onChoose: (role: SkillRole, state: string) => void;
  footer?: JSX.Element;
}) {
  return (
    <section class={props.class} aria-label={props.ariaLabel}>
      <h4>{libraryAvailabilityHeading(props.scope, props.projectName)}</h4>
      <Show when={props.scope !== "system" && !props.projectId}>
        <p class="mt-2 text-ink-muted">{props.selectProjectHint}</p>
      </Show>
      <For each={props.roles} keyed={(r) => r}>
        {(role) => {
          const st = () => props.rowState(role());
          return (
            <div class="skill-choice mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 [&>small]:text-xs [&>small]:text-ink-muted">
              <LibraryFilterSelect
                class="col-span-full"
                label={props.roleLabel ? props.roleLabel(role()) : localizedLibraryRole(role())}
                ariaLabel={t("settingsOps.skillsChoiceAria", {
                  name: props.itemName,
                  role: localizedLibraryRole(role()),
                })}
                value={st().value}
                disabled={st().disabled}
                options={libraryChoiceOptions(st().inheritLabel, st().disableEnable)}
                onChange={(v) => props.onChoose(role(), v)}
                below={st().below}
              />
            </div>
          );
        }}
      </For>
      {props.footer}
    </section>
  );
}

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
