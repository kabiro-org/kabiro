import { createPatch } from "diff";
import { createSignal, Show } from "solid-js";
import type {
  LibraryChoice,
  SkillLibraryEntry,
  SkillScope,
} from "#conversation-domain/skill-library";
import type { SkillRole } from "#conversation-domain/skills";
import { t } from "../i18n/client";
import { SettingsDialog } from "../ui/settings-dialog";
import { type SkillChoiceState, skillAvailability } from "./gallery-state";

function localizedSkillRole(role: SkillRole) {
  return role === "planning" ? t("settingsOps.rolePlanning") : t("settingsOps.roleBuild");
}

function localizedSkillScope(scope: SkillScope) {
  return scope === "personal"
    ? t("settingsOps.scopeOnlyMe")
    : scope === "project"
      ? t("settingsOps.scopeProject")
      : t("settingsOps.scopeFactory");
}

function localizedAvailabilityLabel(state: ReturnType<typeof skillAvailability>) {
  if (!state.compatible) return t("settingsOps.skillsAvailabilityIncompatible");
  const source = state.effective?.scope;
  if (state.required) {
    return t("settingsOps.skillsAvailabilityRequiredBy", {
      scope: localizedSkillScope(source ?? "system"),
    });
  }
  if (state.enabled) {
    return source === "personal"
      ? t("settingsOps.skillsAvailabilityOnPersonal")
      : t("settingsOps.skillsAvailabilityOnDefault", {
          scope: localizedSkillScope(source ?? "system"),
        });
  }
  return source === "personal"
    ? t("settingsOps.skillsAvailabilityOffPersonal")
    : t("settingsOps.skillsAvailabilityOff");
}

export type ChooseSkill = (
  entry: SkillLibraryEntry,
  scope: SkillScope,
  role: SkillRole,
  state: SkillChoiceState,
  revisionId?: string,
) => void;

export function SkillChoiceControls(props: {
  entry: SkillLibraryEntry;
  choices: LibraryChoice[];
  scope: SkillScope;
  role: SkillRole;
  busy: boolean;
  projectId?: string | undefined;
  onChoose: ChooseSkill;
}) {
  const [updateOpen, setUpdateOpen] = createSignal(false);
  const state = () => skillAvailability(props.entry, props.choices, props.scope, props.role);
  return (
    <Show when={state().compatible}>
      <div class="skill-choice mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 @max-[440px]/skill-library:grid-cols-1 @max-[440px]/skill-library:justify-items-start [&>label]:col-span-full @max-[440px]/skill-library:[&>label]:w-full [&_select]:w-full [&>small]:text-xs [&>small]:text-ink-muted">
        <label>
          <span>{localizedSkillRole(props.role)}</span>
          <select
            aria-label={t("settingsOps.skillsChoiceAria", {
              name: props.entry.revisions[0]?.content.name ?? "",
              role: localizedSkillRole(props.role),
            })}
            value={state().locked ? "inherit" : (state().own?.state ?? "inherit")}
            disabled={
              props.busy || state().locked || (props.scope !== "system" && !props.projectId)
            }
            onChange={(event) =>
              props.onChoose(
                props.entry,
                props.scope,
                props.role,
                event.currentTarget.value as SkillChoiceState,
              )
            }
          >
            <option value="inherit">
              {state().inherited && state().inherited?.state !== "disable"
                ? t("settingsOps.skillsFollowDefaultsOn")
                : t("settingsOps.skillsFollowDefaultsOff")}
            </option>
            <option value="enable">{t("settingsOps.optionEnable")}</option>
            <option value="disable">{t("settingsOps.optionDisable")}</option>
            <Show when={props.scope !== "personal"}>
              <option value="required">{t("settingsOps.optionRequired")}</option>
            </Show>
          </select>
        </label>
        <span
          class="skill-state inline-block text-xs leading-[var(--leading-body)] text-ink-muted data-[state=enabled]:rounded-xs data-[state=enabled]:bg-accent data-[state=enabled]:px-2 data-[state=enabled]:py-0.5 data-[state=enabled]:text-river-deep data-[state=required]:rounded-xs data-[state=required]:bg-accent data-[state=required]:px-2 data-[state=required]:py-0.5 data-[state=required]:text-river-deep"
          data-state={state().required ? "required" : state().enabled ? "enabled" : "disabled"}
        >
          {localizedAvailabilityLabel(state())}
        </span>
        <Show when={state().revision}>
          {(revision) => (
            <small>
              {t("settingsOps.skillsVersionForNewWork", { version: revision().revision })}
            </small>
          )}
        </Show>
        <Show when={state().updateAvailable}>
          <button
            type="button"
            class="quiet-button skill-update col-span-full mt-2 rounded-l-none rounded-r-xs border-0 border-s-2 border-s-river bg-metadata px-3 py-2 [&>:not(summary)]:mt-2"
            onClick={() => setUpdateOpen(true)}
          >
            {t("settingsOps.skillsUpdateAvailable", { version: state().latest?.revision ?? "" })}
          </button>
          <SettingsDialog
            open={updateOpen()}
            title={t("settingsOps.skillsUpdateAvailable", {
              version: state().latest?.revision ?? "",
            })}
            subtitle={t("settingsOps.skillsUpdateSubtitle", {
              role: localizedSkillRole(props.role),
            })}
            wide
            onClose={() => setUpdateOpen(false)}
          >
            <p>{t("settingsOps.skillsUpdateBody", { role: localizedSkillRole(props.role) })}</p>
            <pre>
              {createPatch(
                props.entry.revisions[0]?.content.key ?? "skill",
                JSON.stringify(state().revision?.content, null, 2),
                JSON.stringify(state().latest?.content, null, 2),
                `v${state().revision?.revision}`,
                `v${state().latest?.revision}`,
              )}
            </pre>
            <Show when={!state().locked} fallback={<p>{t("settingsOps.skillsUpdateLocked")}</p>}>
              <div class="control-actions">
                <button type="button" class="quiet-button" onClick={() => setUpdateOpen(false)}>
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  class="primary-button"
                  disabled={
                    props.busy ||
                    !state().latest?.content.roles.includes(props.role) ||
                    (props.scope !== "system" && !props.projectId)
                  }
                  onClick={() => {
                    setUpdateOpen(false);
                    props.onChoose(
                      props.entry,
                      props.scope,
                      props.role,
                      state().effective?.state === "required"
                        ? "required"
                        : state().enabled
                          ? "enable"
                          : "disable",
                      state().latest?.id,
                    );
                  }}
                >
                  {t("settingsOps.skillsUseVersionForRole", {
                    version: state().latest?.revision ?? "",
                    role: localizedSkillRole(props.role),
                  })}
                </button>
              </div>
            </Show>
          </SettingsDialog>
        </Show>
      </div>
    </Show>
  );
}
