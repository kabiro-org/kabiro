import type { JSX } from "@solidjs/web";
import { createPatch } from "diff";
import { createSignal, For, Show, untrack } from "solid-js";
import type {
  LibraryChoice,
  LibraryCoverKey,
  SkillLibraryEntry,
  SkillLibraryView,
  SkillRevision,
  SkillRole,
  SkillScope,
} from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import { LibraryCoverPicker } from "../../integrations/library-covers/picker";
import { MarkdownReader } from "../../planning/editor/markdown-reader";
import { type SkillChoiceState, skillAvailability, skillCover } from "./library-state";

export type ChooseSkill = (
  entry: SkillLibraryEntry,
  scope: SkillScope,
  role: SkillRole,
  state: SkillChoiceState,
  revisionId?: string,
) => void;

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

function SkillChoiceControls(props: {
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
        <div class="col-span-full grid gap-1">
          <span class="text-sm font-medium">{localizedSkillRole(props.role)}</span>
          <ChoiceSelect
            class="w-full"
            aria-label={t("settingsOps.skillsChoiceAria", {
              name: props.entry.revisions[0]?.content.name ?? "",
              role: localizedSkillRole(props.role),
            })}
            value={state().locked ? "inherit" : (state().own?.state ?? "inherit")}
            disabled={
              props.busy || state().locked || (props.scope !== "system" && !props.projectId)
            }
            options={[
              {
                value: "inherit",
                label:
                  state().inherited && state().inherited?.state !== "disable"
                    ? t("settingsOps.skillsFollowDefaultsOn")
                    : t("settingsOps.skillsFollowDefaultsOff"),
              },
              { value: "enable", label: t("settingsOps.optionEnable") },
              { value: "disable", label: t("settingsOps.optionDisable") },
              ...(props.scope !== "personal"
                ? [{ value: "required", label: t("settingsOps.optionRequired") }]
                : []),
            ]}
            onChange={(value) =>
              props.onChoose(props.entry, props.scope, props.role, value as SkillChoiceState)
            }
          />
        </div>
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
  onHeading: (element: HTMLHeadingElement) => void;
  onCover: (key: LibraryCoverKey, expectedVersion: number) => Promise<boolean>;
}) {
  const [reading, setReading] = createSignal<SkillRole>(
    untrack(() => (props.preferredRole === "build" ? "build" : "planning")),
  );
  const roles = () =>
    (["planning", "build"] as const).filter(
      (role) => skillAvailability(props.entry, props.view.choices, props.scope, role).compatible,
    );
  const readingRole = () => (roles().includes(reading()) ? reading() : (roles()[0] ?? "build"));
  const state = () =>
    skillAvailability(props.entry, props.view.choices, props.scope, readingRole());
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
      <Show when={props.entry.revisions.length > 1}>
        <SkillDialogRow
          class="settings-section skill-version-history mx-auto mt-5 w-full max-w-[65ch] [&_section]:mt-3"
          rowTitle={t("settingsOps.skillsVersionHistoryTitle")}
          rowSubtitle={t("settingsOps.skillsVersionHistoryDesc", {
            count: props.entry.revisions.length,
          })}
          buttonLabel={t("settingsOps.viewHistory")}
          dialogTitle={t("settingsOps.skillsVersionHistoryDialogTitle", {
            count: props.entry.revisions.length,
          })}
          dialogSubtitle={t("settingsOps.skillsVersionHistoryDialogSubtitle")}
        >
          <For each={props.entry.revisions}>
            {(revision) => (
              <section>
                <h4>{t("settingsOps.skillsVersionHeading", { version: revision.revision })}</h4>
                <SkillRevisionDetails revision={revision} />
              </section>
            )}
          </For>
        </SkillDialogRow>
      </Show>
    </section>
  );
}

type RevisionDetailsProps = {
  revision: SkillRevision;
  onCheckUpdate?: (() => void) | undefined;
  busy?: boolean | undefined;
  expanded?: boolean | undefined;
  reading?: boolean | undefined;
};

export function SkillDialogRow(props: {
  class: string;
  rowTitle: string;
  rowSubtitle: JSX.Element;
  buttonLabel: string;
  dialogTitle: string;
  dialogSubtitle?: string;
  children: JSX.Element;
}) {
  const [open, setOpen] = createSignal(false);
  return (
    <section class={props.class}>
      <div class="settings-rows">
        <div class="settings-row">
          <div class="settings-row-copy">
            <strong>{props.rowTitle}</strong>
            <small>{props.rowSubtitle}</small>
          </div>
          <div class="settings-row-control">
            <button type="button" class="quiet-button" onClick={() => setOpen(true)}>
              {props.buttonLabel}
            </button>
          </div>
        </div>
      </div>
      <SettingsDialog
        open={open()}
        title={props.dialogTitle}
        subtitle={props.dialogSubtitle}
        wide
        onClose={() => setOpen(false)}
        footer={
          <button type="button" class="primary-button" onClick={() => setOpen(false)}>
            {t("common.done")}
          </button>
        }
      >
        {props.children}
      </SettingsDialog>
    </section>
  );
}

export function SkillRevisionDetails(props: RevisionDetailsProps) {
  return (
    <Show
      when={props.reading}
      fallback={
        <section class="skill-details mt-5 [&>:is(details,a,button)]:mt-3">
          <h4 class="m-0! text-sm font-semibold!">
            {t("settingsOps.skillsInstructionsAndSource")}
          </h4>
          <MarkdownReader
            value={props.revision.content.instructions}
            label={t("settingsOps.skillsInstructionsAria")}
            class="skill-instructions mt-4 max-w-[65ch] leading-[var(--leading-body)] [&>*+*]:mt-3 [&_:is(h1,h2,h3,h4)]:mt-5 [&_:is(h1,h2,h3,h4)]:text-md [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(ul,ol)]:pl-5"
          />
          <SkillSource {...props} />
        </section>
      }
    >
      <section class="skill-reading mx-auto w-full max-w-[65ch] [&>h4]:text-lg">
        <h4>{t("settingsOps.skillsInstructionsTitle")}</h4>
        <MarkdownReader
          value={props.revision.content.instructions}
          label={t("settingsOps.skillsInstructionsAria")}
          class="skill-instructions mt-4 max-w-[65ch] leading-[1.8] [&>*+*]:mt-4 [&_:is(h1,h2,h3,h4)]:mt-5 [&_:is(h1,h2,h3,h4)]:text-md [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(ul,ol)]:pl-5"
        />
      </section>
    </Show>
  );
}

function SkillRevisionSource(props: RevisionDetailsProps) {
  return (
    <SkillDialogRow
      class="settings-section skill-details skill-revision-source mx-auto mt-5 w-full max-w-[65ch] [&>:is(details,a,button)]:mt-3"
      rowTitle={t("settingsOps.skillsSourceFilesVersionTitle")}
      rowSubtitle={
        <>
          {t("settingsOps.skillsVersionHeading", { version: props.revision.revision })} ·{" "}
          <code>/{props.revision.content.key}</code>
        </>
      }
      buttonLabel={t("settingsOps.skillsInspectSourceBtn")}
      dialogTitle={t("settingsOps.skillsSourceFilesVersionTitle")}
      dialogSubtitle={t("settingsOps.skillsSourceFilesVersionSubtitle", {
        version: props.revision.revision,
        key: props.revision.content.key,
      })}
    >
      <SkillSource {...props} />
    </SkillDialogRow>
  );
}

function SkillSource(props: RevisionDetailsProps) {
  return (
    <div class="skill-source-flat">
      <For each={props.revision.content.references}>
        {(file) => (
          <section>
            <h4>{file.path}</h4>
            <pre>{file.body}</pre>
          </section>
        )}
      </For>
      <For each={props.revision.content.files}>
        {(file) => (
          <section>
            <h4>{file.path}</h4>
            <pre>
              {file.encoding === "utf8"
                ? file.body
                : t("settingsOps.skillsBinaryAssetChars", { count: file.body.length })}
            </pre>
          </section>
        )}
      </For>
      <Show when={props.revision.content.origin}>
        {(origin) => (
          <section>
            <h4>{t("settingsOps.skillsOriginHeading")}</h4>
            <a href={origin().repository} target="_blank" rel="noopener noreferrer">
              {origin().repository}
            </a>
            <p>
              {t("settingsOps.skillsOriginMeta", {
                commit: origin().commit,
                path: origin().path,
                licence: origin().licence,
              })}
            </p>
            <Show when={props.onCheckUpdate}>
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy}
                onClick={() => props.onCheckUpdate?.()}
              >
                {t("settingsOps.skillsCheckSourceUpdatesBtn")}
              </button>
            </Show>
            <h4>{t("settingsOps.skillsLicenceHeading")}</h4>
            <pre>{origin().licenceText}</pre>
          </section>
        )}
      </Show>
      <Show when={props.revision.content.review}>
        <p>{props.revision.content.review?.adaptations}</p>
      </Show>
      <Show when={props.revision.content.sourceSkill}>
        <section>
          <h4>{t("settingsOps.skillsOriginalSkillMd")}</h4>
          <pre>{props.revision.content.sourceSkill}</pre>
        </section>
      </Show>
    </div>
  );
}
