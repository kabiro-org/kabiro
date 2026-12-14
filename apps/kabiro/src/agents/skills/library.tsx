import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";
import type {
  LibraryCoverKey,
  SkillContent,
  SkillLibraryEntry,
  SkillLibraryView,
  SkillScope,
} from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsScopeBarSkeleton } from "../../app/ui/settings-controls";
import {
  checkSkillSourceUpdate,
  getSkillLibrary,
  previewRepositorySkill,
  previewSkillImport,
  saveSkillChoice,
  saveSkillCover,
} from "../../platform/server-functions/agents";
import { createSettingsAction } from "../../shared/settings-action";
import { type ChooseSkill, SkillGalleryDetail } from "./gallery-detail";
import { SkillLibraryGallery, SkillLibraryHeader, SkillManageContextBar } from "./library-gallery";
import {
  decodeUploadedFile,
  defaultNewSkillContent,
  initialSkillFilters,
  resolveManagementScope,
  resolveSkillScope,
  type SkillEditorDraft,
  type SkillFilters,
  visibleSkillEntries,
} from "./library-state";
import { SkillRevisionEditor } from "./revision-editor";

const SKILL_SCREEN_CLASS =
  "skill-editor-screen min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!";

export function SkillLibrary(props: {
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
  active?: boolean | undefined;
  navigation?: JSX.Element;
}) {
  const [filters, setFilters] = createSignal<SkillFilters>(initialSkillFilters());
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
      projectId
        ? getSkillLibrary({ data: [projectId], ...(signal ? { signal } : {}) })
        : getSkillLibrary({ data: [], ...(signal ? { signal } : {}) }),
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
  const entries = () => visibleSkillEntries(view(), managing(), scope(), filters());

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

  const choose: ChooseSkill = (entry, target, role, nextState) => {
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
  };

  function checkSource(entry: SkillLibraryEntry) {
    if (draft()) return;
    void mutate(async () => {
      const rev = entry.current;
      const result = await (props.projectId
        ? checkSkillSourceUpdate({ data: [rev.id, props.projectId] })
        : checkSkillSourceUpdate({ data: [rev.id] }));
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
      <SkillLibraryHeader
        hidden={Boolean(selectedEntry()) && panel() === "browser"}
        browsing={panel() === "browser"}
        editorOpen={panel() === "editor"}
        importing={panel() === "import"}
        hasView={Boolean(view())}
        entryCount={entries().length}
        navigation={props.navigation}
        busy={mutation.busy()}
        hasDraft={Boolean(draft())}
        managing={managing()}
        filters={filters()}
        filtersOpen={filtersOpen()}
        onImportButtonRef={(el) => {
          importButton = el;
        }}
        onNewButtonRef={(el) => {
          newButton = el;
        }}
        onOpenImport={() => {
          if (draft()) return;
          mutation.reset();
          setPanel("import");
          focusWorkflow(".skill-import-panel h3");
        }}
        onAddSkill={() => edit()}
        onUpdateFilters={(patch) => setFilters((cur) => ({ ...cur, ...patch }))}
        onFiltersOpenChange={setFiltersOpen}
      />
      <div class={SKILL_SCREEN_CLASS} hidden={panel() !== "editor"}>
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
      <div class={SKILL_SCREEN_CLASS} hidden={panel() !== "import"}>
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
        <Show
          when={!selectedEntry() && canManage()}
          fallback={
            <Show when={!selectedEntry() && !view() && props.canManageHint}>
              <SettingsScopeBarSkeleton />
            </Show>
          }
        >
          <SkillManageContextBar
            managing={managing()}
            managementScope={managementScope()}
            canManageProject={Boolean(view()?.canManageProject)}
            canManageSystem={Boolean(view()?.canManageSystem)}
            projectId={props.projectId}
            projectName={props.projectName}
            onExitManage={() => {
              setManaging(false);
              setSelectedId(undefined);
            }}
            onEnterManage={(target) => {
              setManaging(true);
              setManageTarget(target);
              setFilters((cur) => ({ ...cur, owner: "all" }));
              setSelectedId(undefined);
              void query.reload();
            }}
            onChangeTarget={(target) => {
              setManageTarget(target);
              setFilters((cur) => ({ ...cur, owner: "all" }));
              setSelectedId(undefined);
            }}
          />
        </Show>
        <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
          <SkillLibraryGallery
            hidden={Boolean(selectedEntry())}
            view={view()}
            entries={entries()}
            selectedId={selectedId()}
            onGalleryRef={(el) => {
              galleryScroll = el;
            }}
            onOpenSkill={openSkill}
            onClearFilters={() => setFilters(initialSkillFilters())}
          />
          <Show when={selectedEntry()}>
            {(entry) => (
              <Show when={view()}>
                {(library) => (
                  <SkillGalleryDetail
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
                    onCheckSource={checkSource}
                    onCover={(key: LibraryCoverKey, expectedVersion: number) =>
                      mutate(
                        () =>
                          saveSkillCover({
                            data: [{ libraryId: entry().id, key, expectedVersion }],
                          }),
                        "Cover saved.",
                      )
                    }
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
        const { body, encoding } = await decodeUploadedFile(file);
        encodedFiles.push({ path: relative.slice(prefix.length), body, encoding });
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
      <div class="grid gap-1">
        <span class="text-sm font-medium">{t("settingsOps.skillsImportSource")}</span>
        <ChoiceSelect
          aria-label={t("settingsOps.skillsImportSource")}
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
      </div>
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
