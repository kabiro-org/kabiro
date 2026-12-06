import { createSignal, For, Show, untrack } from "solid-js";
import type { LibraryCoverKey } from "#domain/conversation/library-covers";
import type {
  SkillLibraryEntry,
  SkillLibraryView,
  SkillScope,
} from "#domain/conversation/skill-library";
import type { SkillRole } from "#domain/conversation/skills";
import { t } from "../i18n/client";
import { ChoiceSelect } from "../ui/select";
import { LibraryCoverPicker } from "../library-covers/picker";
import { SettingsDialog } from "../ui/settings-dialog";
import { WorkspaceActionBar } from "../ui/workspace-actions";
import { type ChooseSkill, SkillChoiceControls } from "./choice-controls";
import { skillCover } from "./cover";
import { skillAvailability } from "./gallery-state";
import { SkillRevisionDetails, SkillRevisionSource } from "./revision-details";

function localizedSkillRole(role: SkillRole) {
  return role === "planning" ? t("settingsOps.rolePlanning") : t("settingsOps.roleBuild");
}

function localizedSkillScope(scope: SkillScope) {
  return scope === "personal"
    ? t("settingsOps.scopeOnlyMe")
    : scope === "project"
      ? t("settingsOps.scopeProject")
      : t("settingsOps.scopeKabiro");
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

export function SkillGalleryDetail(props: {
  entry: SkillLibraryEntry;
  view: SkillLibraryView;
  scope: SkillScope;
  projectId?: string | undefined;
  projectName?: string | undefined;
  busy: boolean;
  hasDraft: boolean;
  preferredRole: "all" | SkillRole;
  onChoose: ChooseSkill;
  onClose: () => void;
  onEdit: (entry: SkillLibraryEntry) => void;
  onCheckSource: (entry: SkillLibraryEntry) => void;
  onShare: (entry: SkillLibraryEntry, target: "project" | "system") => void;
  onHeading: (element: HTMLHeadingElement) => void;
  onCover: (key: LibraryCoverKey, expectedVersion: number) => Promise<boolean>;
}) {
  const [reading, setReading] = createSignal<SkillRole>(
    untrack(() => (props.preferredRole === "build" ? "build" : "planning")),
  );
  const [target, setTarget] = createSignal<"project" | "system">(
    untrack(() => (props.projectId ? "project" : "system")),
  );
  const [shareOpen, setShareOpen] = createSignal(false);
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const roles = () =>
    (["planning", "build"] as const).filter(
      (role) => skillAvailability(props.entry, props.view.choices, props.scope, role).compatible,
    );
  const readingRole = () => (roles().includes(reading()) ? reading() : (roles()[0] ?? "build"));
  const state = () =>
    skillAvailability(props.entry, props.view.choices, props.scope, readingRole());
  const pending = () =>
    props.view.proposals.some(
      (proposal) => proposal.revisionId === state().latest?.id && proposal.target === target(),
    );
  const canEdit = () => props.entry.editable;
  return (
    <section
      class="skill-gallery-detail min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [overflow-wrap:anywhere] [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] animate-[window-in_var(--duration-normal)_var(--ease-enter)] motion-reduce:animate-none"
      aria-label={t("settingsOps.skillsDetailAria")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !(event.target instanceof HTMLSelectElement)) {
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
        }
      }}
    >
      <header class="skill-detail-heading mb-6 grid grid-cols-[150px_minmax(0,1fr)] items-center gap-6 @max-[680px]/skill-library:grid-cols-[110px_minmax(0,1fr)] @max-[440px]/skill-library:grid-cols-[90px_minmax(0,1fr)] @max-[440px]/skill-library:gap-5">
        <img
          class="skill-cover block aspect-[3/4] h-auto w-full rounded-xs object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
          src={skillCover(props.entry.id, props.entry.cover)}
          width="384"
          height="512"
          alt=""
          decoding="async"
        />
        <div class="skill-detail-introduction [&>p]:mt-3 [&>p]:max-w-[48ch] [&>p]:text-md @max-[440px]/skill-library:[&>p]:text-sm">
          <div class="workspace-heading">
            <h3
              class="workspace-heading-title w-fit max-w-full text-[32px]! leading-[var(--leading-label)] tracking-[var(--tracking-tight)] @max-[440px]/skill-library:text-2xl!"
              tabindex="-1"
              ref={props.onHeading}
            >
              {state().revision?.content.name}
            </h3>
            <WorkspaceActionBar label={t("settingsOps.skillsActionsAria")}>
              <button type="button" class="workspace-action" onClick={props.onClose}>
                {t("settingsOps.backToLibrary")}
              </button>
              <Show when={canEdit()}>
                <button
                  type="button"
                  class="workspace-action"
                  data-primary="true"
                  disabled={props.busy || props.hasDraft}
                  title={props.hasDraft ? t("settingsOps.skillsEditDraftBlockedTitle") : undefined}
                  onClick={() => props.onEdit(props.entry)}
                >
                  {t("settingsOps.skillsEditSkill")}
                </button>
              </Show>
            </WorkspaceActionBar>
          </div>
          <p>{state().revision?.content.description}</p>
          <Show when={canEdit() && props.hasDraft}>
            <p class="skill-detail-origin mt-4! text-xs! text-ink-muted" role="status">
              {t("settingsOps.skillsEditDraftBlockedThis")}
            </p>
          </Show>
          <p class="skill-detail-origin mt-4! text-xs! text-ink-muted">
            {props.entry.scope === "personal"
              ? t("settingsOps.skillsPersonalLibrary")
              : t("settingsOps.skillsScopeLibrary", {
                  scope: localizedSkillScope(props.entry.scope),
                })}
          </p>
          <For
            each={roles().filter(
              (role) =>
                skillAvailability(props.entry, props.view.choices, props.scope, role).required,
            )}
          >
            {(role) => (
              <p
                class="skill-state mt-3! inline-block text-xs! leading-[var(--leading-body)] text-ink-muted data-[state=enabled]:rounded-xs data-[state=enabled]:bg-accent data-[state=enabled]:px-2 data-[state=enabled]:py-0.5 data-[state=enabled]:text-river-deep data-[state=required]:rounded-xs data-[state=required]:bg-accent data-[state=required]:px-2 data-[state=required]:py-0.5 data-[state=required]:text-river-deep"
                data-state="required"
              >
                {t("settingsOps.skillsRequiredRoleStatus", {
                  role: localizedSkillRole(role),
                  status: localizedAvailabilityLabel(
                    skillAvailability(props.entry, props.view.choices, props.scope, role),
                  ),
                })}
              </p>
            )}
          </For>
        </div>
      </header>
      <Show when={canEdit()}>
        <LibraryCoverPicker
          kind="skill"
          cover={props.entry.cover}
          busy={props.busy}
          onSave={props.onCover}
        />
      </Show>
      <Show
        when={
          new Set(
            roles().map(
              (role) =>
                skillAvailability(props.entry, props.view.choices, props.scope, role).revision?.id,
            ),
          ).size > 1
        }
      >
        <div class="skill-reading-role mx-auto mt-4 grid w-full max-w-[65ch] gap-1 text-ink-muted">
          <span class="text-sm font-medium">{t("settingsOps.skillsReadVersionFor")}</span>
          <ChoiceSelect
            aria-label={t("settingsOps.skillsReadVersionFor")}
            value={readingRole()}
            options={roles().map((role) => ({ value: role, label: localizedSkillRole(role) }))}
            onChange={(value) => setReading(value as SkillRole)}
          />
        </div>
      </Show>
      <Show when={state().revision}>
        {(revision) => (
          <SkillRevisionDetails
            revision={revision()}
            expanded
            reading
            busy={props.busy || props.hasDraft}
            onCheckUpdate={canEdit() ? () => props.onCheckSource(props.entry) : undefined}
          />
        )}
      </Show>
      <section
        class="skill-availability mx-auto mt-5 w-full max-w-[65ch] border-y border-line-subtle py-4"
        aria-label={t("settingsOps.skillsAvailabilityAria")}
      >
        <h4>
          {props.scope === "personal"
            ? props.projectName
              ? t("settingsOps.availabilityForYouInProject", { project: props.projectName })
              : t("settingsOps.availabilityForYou")
            : props.scope === "project"
              ? t("settingsOps.availabilityProjectDefaults", {
                  project: props.projectName ?? t("settingsOps.scopeThisProjectLower"),
                })
              : t("settingsOps.availabilityKabiroDefaults")}
        </h4>
        <Show when={props.scope !== "system" && !props.projectId}>
          <p>{t("settingsOps.skillsSelectProjectHint")}</p>
        </Show>
        <For each={roles()}>
          {(role) => (
            <SkillChoiceControls
              entry={props.entry}
              choices={props.view.choices}
              scope={props.scope}
              role={role}
              busy={props.busy}
              projectId={props.projectId}
              onChoose={props.onChoose}
            />
          )}
        </For>
        <p class="skill-help mt-4 text-ink-muted">
          {state().revision?.content.manualOnly
            ? t("settingsOps.skillsHelpManualOnly", {
                key: state().revision?.content.key ?? "",
              })
            : t("settingsOps.skillsHelpAutomatic")}
        </p>
      </section>
      <Show when={state().revision}>
        {(revision) => (
          <SkillRevisionSource
            revision={revision()}
            busy={props.busy || props.hasDraft}
            onCheckUpdate={canEdit() ? () => props.onCheckSource(props.entry) : undefined}
          />
        )}
      </Show>
      <Show when={canEdit() && props.hasDraft}>
        <p class="skill-help mt-4 text-ink-muted">
          {t("settingsOps.skillsEditDraftBlockedAnother")}
        </p>
      </Show>
      <Show when={props.entry.scope === "personal" && props.scope === "personal"}>
        <section class="settings-section skill-sharing mx-auto mt-5 w-full max-w-[65ch] [&>:not(summary)]:mt-3">
          <div class="settings-rows">
            <div class="settings-row">
              <div class="settings-row-copy">
                <strong>{t("settingsOps.skillsShareTitle")}</strong>
                <small>
                  {pending()
                    ? t("settingsOps.skillsSharePendingDesc")
                    : t("settingsOps.skillsShareProposeDesc", {
                        version: state().latest?.revision ?? "",
                      })}
                </small>
              </div>
              <div class="settings-row-control">
                <Show when={!shareOpen()}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={props.busy}
                    onClick={() => setShareOpen(true)}
                  >
                    {pending()
                      ? t("settingsOps.skillsShareProposedBtn")
                      : t("settingsOps.skillsShareBtn")}
                  </button>
                </Show>
              </div>
            </div>
            <Show when={shareOpen()}>
              <div class="grid gap-3 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] p-4">
                <p class="m-0 text-xs text-ink-muted">
                  {t("settingsOps.skillsShareDialogBody", {
                    version: state().latest?.revision ?? "",
                  })}
                </p>
                <div class="control-field">
                  <span class="text-sm font-medium">{t("settingsOps.shareWith")}</span>
                  <ChoiceSelect
                    aria-label={t("settingsOps.skillsShareScopeAria", {
                      name: state().latest?.content.name ?? "",
                    })}
                    value={target()}
                    disabled={props.busy}
                    options={[
                      ...(props.projectId
                        ? [
                            {
                              value: "project",
                              label: props.projectName ?? t("settingsOps.scopeThisProject"),
                            },
                          ]
                        : []),
                      { value: "system", label: t("settingsOps.scopeKabiro") },
                    ]}
                    onChange={(value) => setTarget(value as "project" | "system")}
                  />
                </div>
                <Show when={pending()}>
                  <p class="m-0 text-xs text-ink-muted">
                    {t("settingsOps.skillsSharePendingDesc")}
                  </p>
                </Show>
                <div class="control-actions justify-end">
                  <button type="button" class="quiet-button" onClick={() => setShareOpen(false)}>
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    class="primary-button"
                    disabled={props.busy || pending()}
                    onClick={() => {
                      props.onShare(props.entry, target());
                      setShareOpen(false);
                    }}
                  >
                    {pending()
                      ? t("settingsOps.skillsShareProposedBtn")
                      : t("settingsOps.skillsProposeSharingBtn")}
                  </button>
                </div>
              </div>
            </Show>
          </div>
        </section>
      </Show>
      <Show when={props.entry.revisions.length > 1}>
        <section class="settings-section skill-version-history mx-auto mt-5 w-full max-w-[65ch] [&_section]:mt-3">
          <div class="settings-rows">
            <div class="settings-row">
              <div class="settings-row-copy">
                <strong>{t("settingsOps.skillsVersionHistoryTitle")}</strong>
                <small>
                  {t("settingsOps.skillsVersionHistoryDesc", {
                    count: props.entry.revisions.length,
                  })}
                </small>
              </div>
              <div class="settings-row-control">
                <button type="button" class="quiet-button" onClick={() => setHistoryOpen(true)}>
                  {t("settingsOps.viewHistory")}
                </button>
              </div>
            </div>
          </div>
          <SettingsDialog
            open={historyOpen()}
            title={t("settingsOps.skillsVersionHistoryDialogTitle", {
              count: props.entry.revisions.length,
            })}
            subtitle={t("settingsOps.skillsVersionHistoryDialogSubtitle")}
            wide
            onClose={() => setHistoryOpen(false)}
            footer={
              <button type="button" class="primary-button" onClick={() => setHistoryOpen(false)}>
                {t("common.done")}
              </button>
            }
          >
            <For each={props.entry.revisions}>
              {(revision) => (
                <section>
                  <h4>{t("settingsOps.skillsVersionHeading", { version: revision.revision })}</h4>
                  <SkillRevisionDetails revision={revision} />
                </section>
              )}
            </For>
          </SettingsDialog>
        </section>
      </Show>
    </section>
  );
}
