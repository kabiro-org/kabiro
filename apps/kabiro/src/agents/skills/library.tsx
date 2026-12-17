import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import type {
  LibraryCoverKey,
  SkillContent,
  SkillLibraryEntry,
  SkillLibraryView,
  SkillRole,
  SkillScope,
} from "#domain/skills-and-mcp";
import { formatPlural, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import {
  createLibraryFilters,
  LIBRARY_SCREEN_CLASS,
  LIBRARY_SCROLL_CLASS,
  LibraryAvailabilitySelect,
  LibraryCoverCard,
  LibraryDetailShell,
  LibraryFilterSelect,
  LibraryGalleryGrid,
  LibraryHeader,
  LibraryScopeHeader,
  libraryAvailabilityHeading,
  libraryScopeOptions,
  localizedLibraryRole,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import { LibraryCoverPicker } from "../../app/ui/library-cover-picker";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { MarkdownReader } from "../../planning/editor/markdown-reader";
import {
  checkSkillSourceUpdate,
  getSkillLibrary,
  previewRepositorySkill,
  previewSkillImport,
  saveSkillChoice,
  saveSkillCover,
} from "../../platform/server-functions/agents";
import { createSettingsAction } from "../../shared/settings-action";
import {
  decodeUploadedFile,
  defaultNewSkillContent,
  resolveManagementScope,
  resolveSkillScope,
  type SkillChoiceState,
  type SkillEditorDraft,
  type SkillFilters,
  skillAvailability,
  skillCover,
  skillSummary,
  visibleSkillEntries,
} from "./library-state";
import { SkillRevisionEditor } from "./revision-editor";

const SKILL_STATE_CLASS =
  "skill-state inline-block text-xs leading-[var(--leading-body)] text-ink-muted data-[state=enabled]:rounded-xs data-[state=enabled]:bg-accent data-[state=enabled]:px-2 data-[state=enabled]:py-0.5 data-[state=enabled]:text-river-deep data-[state=required]:rounded-xs data-[state=required]:bg-accent data-[state=required]:px-2 data-[state=required]:py-0.5 data-[state=required]:text-river-deep";

function localizedAvailabilityLabel(state: ReturnType<typeof skillAvailability>) {
  if (!state.compatible) return t("settingsOps.skillsAvailabilityIncompatible");
  const source = state.effective?.scope;
  if (state.required)
    return t("settingsOps.skillsAvailabilityRequiredBy", {
      scope: localizedLibraryScope(source ?? "system"),
    });
  if (state.enabled)
    return source === "personal"
      ? t("settingsOps.skillsAvailabilityOnPersonal")
      : t("settingsOps.skillsAvailabilityOnDefault", {
          scope: localizedLibraryScope(source ?? "system"),
        });
  return source === "personal"
    ? t("settingsOps.skillsAvailabilityOffPersonal")
    : t("settingsOps.skillsAvailabilityOff");
}

function SkillDetail(props: {
  entry: SkillLibraryEntry;
  view: SkillLibraryView;
  scope: SkillScope;
  projectId?: string | undefined;
  projectName?: string | undefined;
  busy: boolean;
  hasDraft: boolean;
  onChoose: (
    entry: SkillLibraryEntry,
    scope: SkillScope,
    role: SkillRole,
    state: SkillChoiceState,
  ) => void;
  onClose: () => void;
  onEdit: (entry: SkillLibraryEntry) => void;
  onSaveCover: (entry: SkillLibraryEntry, key: LibraryCoverKey) => Promise<boolean>;
  onCheckSource: (entry: SkillLibraryEntry) => void;
  onHeading: (el: HTMLHeadingElement) => void;
}) {
  const [sourceOpen, setSourceOpen] = createSignal(false);
  const rev = () => props.entry.current;
  const roles = () =>
    (["planning", "build"] as const).filter((r) => rev().content.roles.includes(r));

  return (
    <LibraryDetailShell
      variant="skill"
      ariaLabel={t("settingsOps.skillsDetailAria")}
      actionsLabel={t("settingsOps.skillsActionsAria")}
      coverSrc={skillCover(props.entry.id, props.entry.coverKey)}
      title={rev().content.name}
      description={rev().content.description}
      origin={
        props.entry.scope === "personal"
          ? t("settingsOps.skillsPersonalLibrary")
          : t("settingsOps.skillsScopeLibrary", { scope: localizedLibraryScope(props.entry.scope) })
      }
      onClose={props.onClose}
      onHeading={props.onHeading}
      canEdit={props.entry.editable}
      editLabel={t("settingsOps.skillsEditSkill")}
      editDisabled={props.busy || props.hasDraft}
      editTitle={props.hasDraft ? t("settingsOps.skillsEditDraftBlockedTitle") : undefined}
      onEdit={() => props.onEdit(props.entry)}
      headerExtra={
        <>
          <Show when={props.entry.editable && props.hasDraft}>
            <p class="skill-detail-origin mt-4! text-xs! text-ink-muted" role="status">
              {t("settingsOps.skillsEditDraftBlockedThis")}
            </p>
          </Show>
          <For
            each={roles().filter(
              (r) => skillAvailability(props.entry, props.view.choices, props.scope, r).required,
            )}
          >
            {(role) => (
              <p class={`mt-3! text-xs! ${SKILL_STATE_CLASS}`} data-state="required">
                {t("settingsOps.skillsRequiredRoleStatus", {
                  role: localizedLibraryRole(role),
                  status: localizedAvailabilityLabel(
                    skillAvailability(props.entry, props.view.choices, props.scope, role),
                  ),
                })}
              </p>
            )}
          </For>
        </>
      }
    >
      <Show when={props.entry.editable}>
        <LibraryCoverPicker
          kind="skill"
          coverKey={props.entry.coverKey}
          busy={props.busy}
          onSave={(key) => props.onSaveCover(props.entry, key)}
        />
      </Show>
      <section class="skill-reading mx-auto w-full max-w-[65ch] [&>h4]:text-lg">
        <h4>{t("common.instructions")}</h4>
        <MarkdownReader
          value={rev().content.instructions}
          label={t("settingsOps.skillsInstructionsAria")}
          class="skill-instructions mt-4 max-w-[65ch] leading-[1.8] [&>*+*]:mt-4 [&_:is(h1,h2,h3,h4)]:mt-5 [&_:is(h1,h2,h3,h4)]:text-md [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(ul,ol)]:pl-5"
        />
      </section>
      <section
        class="skill-availability mx-auto mt-5 w-full max-w-[65ch] border-y border-line-subtle py-4"
        aria-label={t("settingsOps.skillsAvailabilityAria")}
      >
        <h4>{libraryAvailabilityHeading(props.scope, props.projectName)}</h4>
        <Show when={props.scope !== "system" && !props.projectId}>
          <p>{t("settingsOps.skillsSelectProjectHint")}</p>
        </Show>
        <For each={roles()}>
          {(role) => {
            const state = () =>
              skillAvailability(props.entry, props.view.choices, props.scope, role);
            return (
              <Show when={state().compatible}>
                <LibraryAvailabilitySelect
                  label={localizedLibraryRole(role)}
                  ariaLabel={t("settingsOps.skillsChoiceAria", {
                    name: rev().content.name,
                    role: localizedLibraryRole(role),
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
                    props.onChoose(props.entry, props.scope, role, value as SkillChoiceState)
                  }
                  trailing={
                    <span
                      class={SKILL_STATE_CLASS}
                      data-state={
                        state().required ? "required" : state().enabled ? "enabled" : "disabled"
                      }
                    >
                      {localizedAvailabilityLabel(state())}
                    </span>
                  }
                />
              </Show>
            );
          }}
        </For>
        <p class="skill-help mt-4 text-ink-muted">
          {rev().content.manualOnly
            ? t("settingsOps.skillsHelpManualOnly", { key: rev().content.key })
            : t("settingsOps.skillsHelpAutomatic")}
        </p>
      </section>
      <section class="settings-section skill-details skill-revision-source mx-auto mt-5 w-full max-w-[65ch] [&>:is(details,a,button)]:mt-3">
        <div class="settings-rows">
          <div class="settings-row">
            <div class="settings-row-copy">
              <strong>{t("settingsOps.skillsSourceFilesVersionTitle")}</strong>
              <small>
                {t("common.versionNumber", { version: rev().revision })} ·{" "}
                <code>/{rev().content.key}</code>
              </small>
            </div>
            <div class="settings-row-control">
              <button type="button" class="quiet-button" onClick={() => setSourceOpen(true)}>
                {t("settingsOps.skillsInspectSourceBtn")}
              </button>
            </div>
          </div>
        </div>
        <SettingsDialog
          open={sourceOpen()}
          title={t("settingsOps.skillsSourceFilesVersionTitle")}
          subtitle={t("settingsOps.skillsSourceFilesVersionSubtitle", {
            version: rev().revision,
            key: rev().content.key,
          })}
          wide
          onClose={() => setSourceOpen(false)}
          footer={
            <button type="button" class="primary-button" onClick={() => setSourceOpen(false)}>
              {t("common.done")}
            </button>
          }
        >
          <div class="skill-source-flat">
            <For each={rev().content.references}>
              {(file) => (
                <section>
                  <h4>{file.path}</h4>
                  <pre>{file.body}</pre>
                </section>
              )}
            </For>
            <For each={rev().content.files}>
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
            <Show when={rev().content.origin}>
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
                  <Show when={props.entry.editable}>
                    <button
                      type="button"
                      class="quiet-button"
                      disabled={props.busy || props.hasDraft}
                      onClick={() => props.onCheckSource(props.entry)}
                    >
                      {t("settingsOps.skillsCheckSourceUpdatesBtn")}
                    </button>
                  </Show>
                  <h4>{t("settingsOps.skillsLicenceHeading")}</h4>
                  <pre>{origin().licenceText}</pre>
                </section>
              )}
            </Show>
            <Show when={rev().content.review}>
              <p>{rev().content.review?.adaptations}</p>
            </Show>
            <Show when={rev().content.sourceSkill}>
              <section>
                <h4>{t("settingsOps.skillsOriginalSkillMd")}</h4>
                <pre>{rev().content.sourceSkill}</pre>
              </section>
            </Show>
          </div>
        </SettingsDialog>
      </section>
      <Show when={props.entry.editable && props.hasDraft}>
        <p class="skill-help mt-4 text-ink-muted">
          {t("settingsOps.skillsEditDraftBlockedAnother")}
        </p>
      </Show>
    </LibraryDetailShell>
  );
}

export function SkillLibrary(props: {
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
  active?: boolean | undefined;
  navigation?: JSX.Element;
}) {
  const filters = createLibraryFilters();
  const [filtersOpen, setFiltersOpen] = createSignal(false);
  const [managing, setManaging] = createSignal(false);
  const [manageTarget, setManageTarget] = createSignal<"project" | "system">("project");
  const [panel, setPanel] = createSignal<"browser" | "editor" | "import">("browser");
  const [selectedId, setSelectedId] = createSignal<string | undefined>();
  const [draft, setDraft] = createSignal<SkillEditorDraft | undefined>();
  const mutation = createSettingsAction({ fallbackError: t("settingsOps.skillsLoadError") });

  const activeScope = createMemo<string | null | undefined>(() =>
    props.active === false ? undefined : (props.projectId ?? null),
  );
  const query = createLiveQuery<SkillLibraryView, string | null>({
    scope: activeScope,
    readSource: () => null,
    fetch: (projectId, signal) =>
      getSkillLibrary({ data: projectId ? [projectId] : [], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsOps.skillsLoadError"),
    staleCacheKey: (projectId) => `skills:library:${projectId ?? "system"}`,
    onSuccess: (next) => {
      if (!next.canManageProject && !next.canManageSystem) setManaging(false);
    },
  });
  const view = query.data;
  const canManage = () => Boolean(view()?.canManageProject || view()?.canManageSystem);
  const managementScope = () => resolveManagementScope(view(), props.projectId, manageTarget());
  const scope = () => resolveSkillScope(view(), props.projectId, managing(), manageTarget());
  const draftKey = () => {
    const cur = draft();
    return cur
      ? `${cur.entry?.id ?? "new"}:${cur.content.key}:${cur.warnings?.length ?? 0}`
      : undefined;
  };
  const error = () => mutation.error() || query.error();
  const selectedEntry = () => view()?.entries.find((entry) => entry.id === selectedId());
  const entries = () => visibleSkillEntries(view(), managing(), scope(), filters.state);
  const scopeOptions = createMemo(() =>
    libraryScopeOptions({
      canManageProject: Boolean(view()?.canManageProject),
      canManageSystem: Boolean(view()?.canManageSystem),
      includeProject: Boolean(props.projectId),
      projectName: props.projectName,
      fallbackProjectLabel: t("settingsOps.scopeThisProject"),
      personalLabel: t("settingsOps.skillsScopePersonalLabel"),
      personalHint: t("settingsOps.skillsScopePersonalHint"),
      systemHint: t("settingsOps.skillsScopeSystemHint"),
    }),
  );

  let detailHeading: HTMLHeadingElement | undefined;
  let newButton: HTMLButtonElement | undefined;
  let importButton: HTMLButtonElement | undefined;
  let libraryRoot: HTMLDivElement | undefined;
  let galleryScroll: HTMLDivElement | undefined;
  let savedScroll = 0;

  const focusHeading = (resolve: () => HTMLHeadingElement | null | undefined, container: string) =>
    requestAnimationFrame(() => {
      const heading = resolve();
      heading?.closest(container)?.scrollTo(0, 0);
      heading?.focus({ preventScroll: true });
    });
  const focusWorkflow = (selector: string) =>
    focusHeading(
      () => libraryRoot?.querySelector<HTMLHeadingElement>(selector),
      ".skill-editor-screen",
    );

  async function mutate(run: () => Promise<unknown>, message: string) {
    const outcome = await mutation.run(
      async () => {
        const result = await run();
        await query.reload();
        return typeof result === "string" ? result : message;
      },
      { notice: (text) => text },
    );
    if (outcome.ok && query.error()) mutation.setError(t("settingsOps.skillsRefreshError"));
    return outcome.ok;
  }

  const choose = (
    entry: SkillLibraryEntry,
    target: SkillScope,
    role: SkillRole,
    nextState: SkillChoiceState,
  ) =>
    void mutate(
      () =>
        saveSkillChoice({
          data: [
            {
              libraryId: entry.id,
              scope: target,
              ...(props.projectId ? { projectId: props.projectId } : {}),
              role,
              state: nextState,
            },
          ],
        }),
      target === "personal"
        ? "Choice saved for your new work in this Project"
        : `Default saved for new ${target === "system" ? "Kabiro" : "Project"} work`,
    );

  function checkSource(entry: SkillLibraryEntry) {
    if (draft()) return;
    void mutate(async () => {
      const rev = entry.current;
      const result = await checkSkillSourceUpdate({
        data: props.projectId ? [rev.id, props.projectId] : [rev.id],
      });
      if (result.current) return "The pinned source is current";
      setDraft({
        entry,
        content: { ...result.content, key: rev.content.key, name: rev.content.name },
        warnings: [
          ...result.warnings,
          "A newer pinned source is available. Compare it with the saved version under Files, source & options. Kabiro adaptations and your edits are not merged automatically.",
        ],
      });
      setPanel("editor");
      focusWorkflow(".skill-editor h3");
    }, "Source check complete");
  }

  function openSkill(id: string) {
    savedScroll = galleryScroll?.scrollTop ?? 0;
    setFiltersOpen(false);
    setSelectedId(id);
    focusHeading(() => detailHeading, ".skill-gallery-detail");
  }

  function closeSkill() {
    const id = selectedId();
    setSelectedId(undefined);
    requestAnimationFrame(() => {
      if (galleryScroll) galleryScroll.scrollTop = savedScroll;
      (
        document.getElementById(`skill-open-${id}`) ??
        document.querySelector<HTMLInputElement>(".skill-search input")
      )?.focus({ preventScroll: true });
    });
  }

  function edit(entry?: SkillLibraryEntry) {
    mutation.reset();
    setDraft(
      (cur) =>
        cur ?? {
          ...(entry ? { entry } : {}),
          content: entry?.current.content ?? defaultNewSkillContent(),
        },
    );
    setPanel("editor");
    focusWorkflow(".skill-editor h3");
  }

  const returnFromEditor = () =>
    requestAnimationFrame(() =>
      selectedEntry() ? detailHeading?.focus({ preventScroll: true }) : newButton?.focus(),
    );

  function handleSaved(saved: { libraryId: string; revisionId: string; scope: SkillScope }) {
    setDraft(undefined);
    setPanel("browser");
    setSelectedId(saved.libraryId);
    if (saved.scope === "personal") setManaging(false);
    else if (managing()) setManageTarget(saved.scope);
    void mutate(async () => saved, t("settingsOps.skillsSavedNotice")).then(() => {
      if (selectedEntry()?.id === saved.libraryId)
        focusHeading(() => detailHeading, ".skill-gallery-detail");
    });
  }

  return (
    <div
      class="skill-library @container/skill-library"
      data-detail={selectedEntry() ? "true" : "false"}
      ref={(el) => {
        libraryRoot = el;
      }}
    >
      <LibraryHeader
        title={t("common.skills")}
        count={
          view()
            ? formatPlural(entries().length, {
                one: "settingsOps.skillsCountOne",
                other: "settingsOps.skillsCountOther",
              })
            : ""
        }
        showTools={panel() === "browser"}
        hidden={Boolean(selectedEntry()) && panel() === "browser"}
        actionsLabel={t("settingsOps.skillsLibraryActionsAria")}
        navigation={props.navigation}
        actions={
          <>
            <Show when={panel() === "browser"}>
              <button
                ref={(el) => {
                  importButton = el;
                }}
                type="button"
                class="workspace-action"
                disabled={mutation.busy() || Boolean(draft())}
                title={draft() ? t("settingsOps.skillsImportDraftBlockedTitle") : undefined}
                onClick={() => {
                  if (draft()) return;
                  mutation.reset();
                  setPanel("import");
                  focusWorkflow(".skill-import-panel h3");
                }}
              >
                {t("common.import")}
              </button>
            </Show>
            <button
              ref={(el) => {
                newButton = el;
              }}
              type="button"
              class="workspace-action"
              data-primary="true"
              hidden={panel() === "editor"}
              disabled={mutation.busy() || panel() === "import"}
              onClick={() => edit()}
            >
              {draft() ? t("settingsOps.resumeDraft") : t("settingsOps.skillsAddBtn")}
            </button>
          </>
        }
        searchLabel={t("settingsOps.skillsSearchAria")}
        searchPlaceholder={t("settingsOps.skillsSearchPlaceholder")}
        query={filters.state.query}
        onQuery={(query) => filters.patch({ query })}
        filtersOpen={filtersOpen()}
        onFiltersOpen={setFiltersOpen}
        filterCount={filters.activeCount()}
        owner={filters.state.owner}
        onOwner={(owner) => filters.patch({ owner: owner as SkillFilters["owner"] })}
        includePersonalOwner={!managing()}
        workType={filters.state.role}
        onWorkType={(role) => filters.patch({ role: role as SkillFilters["role"] })}
        extraFilters={
          <LibraryFilterSelect
            label={t("settingsOps.skillsFilterAvailability")}
            value={filters.state.availability}
            options={[
              { value: "all", label: t("settingsOps.skillsFilterAnyAvailability") },
              { value: "enabled", label: t("common.enabled") },
              { value: "disabled", label: t("settingsOps.skillsAvailabilityOff") },
              { value: "required", label: t("settingsOps.optionRequired") },
            ]}
            onChange={(availability) =>
              filters.patch({ availability: availability as SkillFilters["availability"] })
            }
          />
        }
      />
      <div class={LIBRARY_SCREEN_CLASS} hidden={panel() !== "editor"}>
        <Show keyed when={draftKey()}>
          {(_key) => (
            <Show when={draft()}>
              {(editor) => (
                <SkillRevisionEditor
                  content={editor().content}
                  entry={editor().entry}
                  warnings={editor().warnings}
                  scope={editor().entry?.scope ?? scope()}
                  projectId={props.projectId}
                  canManageProject={view()?.canManageProject ?? false}
                  canManageSystem={view()?.canManageSystem ?? false}
                  onCancel={() => {
                    setPanel("browser");
                    returnFromEditor();
                  }}
                  onDiscard={() => {
                    setDraft(undefined);
                    setPanel("browser");
                    returnFromEditor();
                  }}
                  onSaved={handleSaved}
                />
              )}
            </Show>
          )}
        </Show>
      </div>
      <div class={LIBRARY_SCREEN_CLASS} hidden={panel() !== "import"}>
        <SkillImportPanel
          onCancel={() => {
            setPanel("browser");
            requestAnimationFrame(() => importButton?.focus({ preventScroll: true }));
          }}
          onPreview={(preview) => {
            mutation.reset();
            setDraft(preview);
            setPanel("editor");
            focusWorkflow(".skill-editor h3");
          }}
        />
      </div>
      <div
        class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
        hidden={panel() !== "browser"}
      >
        <LibraryScopeHeader
          visible={!selectedEntry() && canManage()}
          skeleton={!selectedEntry() && !view() && Boolean(props.canManageHint)}
          label={t("settingsOps.skillsScopeAria")}
          options={scopeOptions()}
          value={managing() ? managementScope() : "personal"}
          projectName={props.projectName}
          onChange={(next) => {
            setSelectedId(undefined);
            if (next === "personal") return setManaging(false);
            const entering = !managing();
            setManaging(true);
            setManageTarget(next);
            filters.patch({ owner: "all" });
            if (entering) void query.reload();
          }}
        />
        <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
          <div
            class={LIBRARY_SCROLL_CLASS}
            hidden={Boolean(selectedEntry())}
            ref={(el) => {
              galleryScroll = el;
            }}
          >
            <LibraryGalleryGrid
              variant="skills"
              loaded={Boolean(view())}
              ariaLabel={t("settingsOps.skillsGalleryAria")}
              showEmpty={Boolean(view()) && !entries().length}
              emptyTitle={t("settingsOps.skillsEmptyTitle")}
              emptyBody={t("settingsOps.skillsEmptyBody")}
              onClearFilters={filters.reset}
            >
              <For each={entries()}>
                {(entry) => (
                  <LibraryCoverCard
                    variant="skill"
                    id={`skill-open-${entry.id}`}
                    src={skillCover(entry.id, entry.coverKey)}
                    title={entry.current.content.name}
                    description={skillSummary(entry.current.content)}
                    pressed={selectedId() === entry.id}
                    onClick={() => openSkill(entry.id)}
                  />
                )}
              </For>
            </LibraryGalleryGrid>
          </div>
          <Show when={selectedEntry()}>
            {(entry) => (
              <Show when={view()}>
                {(library) => (
                  <SkillDetail
                    entry={entry()}
                    view={library()}
                    scope={scope()}
                    projectId={props.projectId}
                    projectName={props.projectName}
                    busy={mutation.busy()}
                    hasDraft={Boolean(draft())}
                    onChoose={choose}
                    onClose={closeSkill}
                    onEdit={edit}
                    onSaveCover={async (item, key) =>
                      Boolean(
                        await mutate(
                          () => saveSkillCover({ data: [{ libraryId: item.id, key }] }),
                          "Cover updated.",
                        ),
                      )
                    }
                    onCheckSource={checkSource}
                    onHeading={(el) => {
                      detailHeading = el;
                    }}
                  />
                )}
              </Show>
            )}
          </Show>
        </div>
      </div>
      <p role="status" class="skill-library-status text-ink-muted not-empty:mt-3">
        {mutation.busy()
          ? t("common.saving")
          : query.loading()
            ? t("settingsOps.skillsLoading")
            : mutation.notice()}
      </p>
      <Show when={error()}>
        <div class="skill-library-error mt-3 flex flex-wrap items-center gap-3 text-danger">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={mutation.busy() || query.loading()}
            onClick={() => {
              mutation.clearError();
              void query.reload();
            }}
          >
            {t("settingsOps.skillsReloadLibrary")}
          </button>
        </div>
      </Show>
    </div>
  );
}

function SkillImportPanel(props: {
  onPreview: (preview: { content: SkillContent; warnings: string[] }) => void;
  onCancel: () => void;
}) {
  const [source, setSource] = createSignal("file");
  const importAction = createSettingsAction({
    fallbackError: t("settingsOps.skillsImportPreviewError"),
  });
  const [repository, setRepository] = createSignal("");
  const [commit, setCommit] = createSignal("");
  const [path, setPath] = createSignal("");

  const preview = (run: () => Promise<{ content: SkillContent; warnings: string[] }>) =>
    importAction.run(async () => props.onPreview(await run()));

  async function files(list: FileList | null) {
    if (!list?.length) return;
    await preview(async () => {
      const selected = [...list];
      const root = selected.find((file) => file.name === "SKILL.md");
      if (!root) throw new Error(t("settingsOps.skillsImportMissingSkillMd"));
      const prefix = root.webkitRelativePath
        ? root.webkitRelativePath.slice(0, -"SKILL.md".length)
        : "";
      if (selected.length > 65 || selected.reduce((sum, file) => sum + file.size, 0) > 1_400_000)
        throw new Error(t("settingsOps.skillsImportTooLarge"));
      const encodedFiles = [];
      for (const file of selected) {
        const relative = file.webkitRelativePath || file.name;
        if (prefix && !relative.startsWith(prefix))
          throw new Error(t("settingsOps.skillsImportIncompleteDir"));
        encodedFiles.push({
          path: relative.slice(prefix.length),
          ...(await decodeUploadedFile(file)),
        });
      }
      return previewSkillImport({ data: [{ files: encodedFiles }] });
    });
  }

  return (
    <section
      class="skill-import-panel grid max-w-[800px] gap-3 [&_form]:grid [&_form]:gap-3"
      aria-label={t("settingsOps.skillsImportTitle")}
    >
      <header>
        <h3 tabindex="-1">{t("settingsOps.skillsImportTitle")}</h3>
        <p>{t("settingsOps.skillsImportDesc")}</p>
      </header>
      <LibraryFilterSelect
        label={t("settingsOps.skillsImportSource")}
        value={source()}
        disabled={importAction.busy()}
        options={[
          { value: "file", label: t("settingsOps.skillsImportSourceFile") },
          { value: "directory", label: t("settingsOps.skillsImportSourceDirectory") },
          { value: "repository", label: t("settingsOps.skillsImportSourceRepository") },
        ]}
        onChange={(value) => {
          setSource(value);
          importAction.clearError();
        }}
      />
      <Show when={source() === "file"}>
        <label>
          SKILL.md
          <input
            type="file"
            accept=".md"
            disabled={importAction.busy()}
            onChange={(event) => void files(event.currentTarget.files)}
          />
        </label>
      </Show>
      <Show when={source() === "directory"}>
        <p>{t("settingsOps.skillsImportDirHelp")}</p>
        <label>
          {t("settingsOps.skillsImportSourceDirectory")}
          <input
            type="file"
            multiple
            {...{ webkitdirectory: "" }}
            disabled={importAction.busy()}
            onChange={(event) => void files(event.currentTarget.files)}
          />
        </label>
      </Show>
      <Show when={source() === "repository"}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void preview(() =>
              previewRepositorySkill({
                data: [{ repository: repository(), commit: commit(), path: path() }],
              }),
            );
          }}
        >
          <p>{t("settingsOps.skillsImportRepoHelp")}</p>
          <label>
            {t("settingsOps.skillsImportRepoUrl")}
            <Input
              required
              type="url"
              placeholder="https://github.com/owner/repository"
              disabled={importAction.busy()}
              value={repository()}
              onValueChange={setRepository}
            />
          </label>
          <label>
            {t("settingsOps.skillsImportExactCommit")}
            <Input
              required
              pattern="[a-f0-9]{40}"
              placeholder={t("settingsOps.skillsImportCommitPlaceholder")}
              disabled={importAction.busy()}
              value={commit()}
              onValueChange={setCommit}
            />
          </label>
          <label>
            {t("settingsOps.skillsImportSkillPath")}
            <Input
              required
              placeholder="skills/my-skill/SKILL.md"
              disabled={importAction.busy()}
              value={path()}
              onValueChange={setPath}
            />
          </label>
          <button class="primary-button" type="submit" disabled={importAction.busy()}>
            {t("common.previewImport")}
          </button>
        </form>
      </Show>
      <Show when={importAction.error()}>
        <p role="alert">{importAction.error()}</p>
      </Show>
      <p role="status">{importAction.busy() ? t("settingsOps.skillsImportPreparing") : ""}</p>
      <button
        type="button"
        class="quiet-button"
        disabled={importAction.busy()}
        onClick={props.onCancel}
      >
        {t("settingsOps.backToLibrary")}
      </button>
    </section>
  );
}
