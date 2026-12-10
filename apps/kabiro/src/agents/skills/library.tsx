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
import { serverCall } from "../../platform/server-functions/result";
import {
  checkSkillSourceUpdate,
  getSkillLibrary,
  previewRepositorySkill,
  previewSkillImport,
  saveSkillChoice,
  saveSkillCover,
} from "../../platform/server-functions/skills";
import { plainErrorMessage } from "../../shared/command-error";
import { type ChooseSkill, SkillGalleryDetail } from "./gallery-detail";
import { SkillLibraryGallery, SkillLibraryHeader, SkillManageContextBar } from "./library-gallery";
import * as state from "./library-state";
import { type SkillFilters, skillAvailability } from "./library-state";
import { SkillRevisionEditor } from "./revision-editor";

export function SkillLibrary(props: {
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
  active?: boolean | undefined;
  navigation?: JSX.Element;
}) {
  const [filters, setFilters] = createSignal<SkillFilters>(state.initialSkillFilters());
  const [filtersOpen, setFiltersOpen] = createSignal(false);
  const [mode, setMode] = createSignal(state.initialSkillViewMode());
  const [surface, setSurface] = createSignal(state.initialSkillSurface());
  const [activity, setActivity] = createSignal(state.initialSkillActivity());

  const activeScope = createMemo<string | null | undefined>(() =>
    props.active === false ? undefined : (props.projectId ?? null),
  );
  const query = createLiveQuery<SkillLibraryView, string | null>({
    scope: activeScope,
    readSource: () => null,
    fetch: (projectId, signal) =>
      serverCall(
        projectId
          ? getSkillLibrary({ data: [projectId], ...(signal ? { signal } : {}) })
          : getSkillLibrary({ data: [], ...(signal ? { signal } : {}) }),
      ),
    fallbackError: t("settingsOps.skillsLoadError"),
    staleCacheKey: (projectId) => `skills:library:${projectId ?? "system"}`,
    onSuccess: (next) => {
      if (!next.canManageProject && !next.canManageSystem) setMode(state.exitSkillManageMode);
    },
  });
  const view = query.data;

  const managing = () => mode().kind === "manage";
  const canManage = () => state.canManageSkills(view());
  const managementScope = () => state.resolveManagementScope(view(), props.projectId, mode());
  const scope = () => state.resolveSkillScope(view(), props.projectId, mode());
  const draft = () => state.activeSkillDraft(surface());
  const draftKey = () => {
    const current = draft();
    if (!current) return undefined;
    return `${current.entry?.id ?? "new"}:${current.content.key}:${current.warnings?.length ?? 0}`;
  };
  const busy = () => state.skillActivityBusy(activity());
  const loading = () => query.loading() || state.skillActivityLoading(activity());
  const error = () => activity().error || query.error();
  const selectedEntry = () => view()?.entries.find((entry) => entry.id === surface().selectedId);
  const entries = () => state.visibleSkillEntries(view(), mode(), scope(), filters());

  let detailHeading: HTMLHeadingElement | undefined;
  let newButton: HTMLButtonElement | undefined;
  let importButton: HTMLButtonElement | undefined;
  let libraryRoot: HTMLDivElement | undefined;
  let galleryScroll: HTMLDivElement | undefined;
  let savedScroll = 0;

  function clearFeedback() {
    setActivity((current) => ({ ...current, status: "", error: "" }));
  }
  function focusWorkflow(selector: string) {
    requestAnimationFrame(() => {
      const heading = libraryRoot?.querySelector<HTMLHeadingElement>(selector);
      heading?.closest(".skill-editor-screen")?.scrollTo(0, 0);
      heading?.focus({ preventScroll: true });
    });
  }
  const report = (cause: unknown) => {
    const message =
      cause instanceof Error ? plainErrorMessage(cause.message) : t("settingsOps.skillsLoadError");
    setActivity((current) => ({ ...current, error: message }));
  };

  async function mutate(action: () => Promise<unknown>, message: string) {
    if (busy()) return false;
    setActivity({ kind: "saving", refreshing: false, status: "", error: "" });
    try {
      const result = await action();
      const nextStatus = typeof result === "string" ? result : message;
      setActivity((current) => ({ ...current, status: nextStatus }));
      await query.reload();
      if (query.error()) {
        setActivity((current) => ({
          ...current,
          error: t("settingsOps.skillsRefreshError"),
        }));
      }
      return true;
    } catch (cause) {
      report(cause);
      return false;
    } finally {
      setActivity(state.finishSkillMutation);
    }
  }

  const choose: ChooseSkill = (entry, target, selectedRole, nextState, revisionId) => {
    const current = skillAvailability(entry, view()?.choices ?? [], target, selectedRole);
    const selectedRevision = revisionId ?? current.revision?.id;
    const projectId = props.projectId;
    void mutate(
      () =>
        serverCall(
          saveSkillChoice({
            data: [
              {
                libraryId: entry.id,
                scope: target,
                ...(projectId ? { projectId } : {}),
                role: selectedRole,
                state: nextState,
                ...(selectedRevision ? { revisionId: selectedRevision } : {}),
                expectedVersion: current.own?.version ?? 0,
              },
            ],
          }),
        ),
      target === "personal"
        ? "Choice saved for your new work in this Project"
        : `Default saved for new ${target === "system" ? "Kabiro" : "Project"} work`,
    );
  };

  function checkSource(entry: SkillLibraryEntry) {
    if (draft()) return;
    const projectId = props.projectId;
    void mutate(async () => {
      const revision = entry.revisions[0];
      if (!revision) return;
      const result = await serverCall(
        projectId
          ? checkSkillSourceUpdate({ data: [revision.id, projectId] })
          : checkSkillSourceUpdate({ data: [revision.id] }),
      );
      if (result.current) return "The pinned source is current";
      setSurface((current) =>
        state.openSkillSourceUpdateEditor(
          current,
          entry,
          { ...result.content, key: revision.content.key, name: revision.content.name },
          [
            ...result.warnings,
            "A newer pinned source is available. Compare it with the saved version under Files, source & options. Kabiro adaptations and your edits are not merged automatically.",
          ],
        ),
      );
      focusWorkflow(".skill-editor h3");
    }, "Source check complete");
  }

  function saveCover(libraryId: string, key: LibraryCoverKey, expectedVersion: number) {
    return mutate(
      () => serverCall(saveSkillCover({ data: [{ libraryId, key, expectedVersion }] })),
      "Cover saved.",
    );
  }

  function openSkill(id: string) {
    savedScroll = galleryScroll?.scrollTop ?? 0;
    setFiltersOpen(false);
    setSurface((current) => state.selectSkillEntry(current, id));
    requestAnimationFrame(() => {
      detailHeading?.closest(".skill-gallery-detail")?.scrollTo(0, 0);
      detailHeading?.focus({ preventScroll: true });
    });
  }
  function closeSkill() {
    const id = surface().selectedId;
    setSurface((current) => state.selectSkillEntry(current, undefined));
    requestAnimationFrame(() => {
      if (galleryScroll) galleryScroll.scrollTop = savedScroll;
      const target =
        document.getElementById(`skill-open-${id}`) ??
        document.querySelector<HTMLInputElement>(".skill-search input");
      target?.focus({ preventScroll: true });
    });
  }
  function edit(entry?: SkillLibraryEntry) {
    clearFeedback();
    setSurface((current) => state.openSkillEditor(current, entry));
    focusWorkflow(".skill-editor h3");
  }
  function returnFromEditor() {
    requestAnimationFrame(() =>
      selectedEntry() ? detailHeading?.focus({ preventScroll: true }) : newButton?.focus(),
    );
  }
  function handleSaved(saved: { libraryId: string; revisionId: string; scope: SkillScope }) {
    setSurface({ kind: "browser", selectedId: saved.libraryId });
    if (saved.scope === "personal") setMode(state.exitSkillManageMode);
    else if (managing())
      setMode((current) =>
        state.setSkillManageTarget(current, saved.scope as "project" | "system"),
      );
    void mutate(async () => saved, t("settingsOps.skillsSavedNotice")).then(() => {
      if (selectedEntry()?.id === saved.libraryId) {
        requestAnimationFrame(() => {
          detailHeading?.closest(".skill-gallery-detail")?.scrollTo(0, 0);
          detailHeading?.focus({ preventScroll: true });
        });
      }
    });
  }

  return (
    <div
      class="skill-library @container/skill-library"
      data-detail={selectedEntry() ? "true" : "false"}
      ref={(element) => {
        libraryRoot = element;
      }}
    >
      <SkillLibraryHeader
        hidden={Boolean(selectedEntry()) && surface().kind === "browser"}
        browsing={surface().kind === "browser"}
        editorOpen={surface().kind === "editor"}
        importing={surface().kind === "import"}
        hasView={Boolean(view())}
        entryCount={entries().length}
        navigation={props.navigation}
        busy={busy()}
        hasDraft={Boolean(draft())}
        managing={managing()}
        filters={filters()}
        filtersOpen={filtersOpen()}
        onImportButtonRef={(element) => {
          importButton = element;
        }}
        onNewButtonRef={(element) => {
          newButton = element;
        }}
        onOpenImport={() => {
          clearFeedback();
          setSurface(state.openSkillImport);
          focusWorkflow(".skill-import-panel h3");
        }}
        onAddSkill={() => edit()}
        onUpdateFilters={(patch) => setFilters((current) => ({ ...current, ...patch }))}
        onFiltersOpenChange={setFiltersOpen}
      />
      <div
        class="skill-editor-screen min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
        hidden={surface().kind !== "editor"}
      >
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
                    setSurface(state.closeSkillEditor);
                    returnFromEditor();
                  }}
                  onDiscard={() => {
                    setSurface(state.discardSkillDraft);
                    returnFromEditor();
                  }}
                  onSaved={handleSaved}
                />
              )}
            </Show>
          )}
        </Show>
      </div>
      <div
        class="skill-editor-screen min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
        hidden={surface().kind !== "import"}
      >
        <SkillImportPanel
          onCancel={() => {
            setSurface(state.closeSkillImport);
            requestAnimationFrame(() => importButton?.focus({ preventScroll: true }));
          }}
          onPreview={(preview) => {
            clearFeedback();
            setSurface((current) => state.applySkillImportPreview(current, preview));
            focusWorkflow(".skill-editor h3");
          }}
        />
      </div>
      <div
        class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
        hidden={surface().kind !== "browser"}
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
              setMode(state.exitSkillManageMode);
              setSurface((current) => state.selectSkillEntry(current, undefined));
            }}
            onEnterManage={(target) => {
              setMode((current) =>
                state.setSkillManageTarget(state.enterSkillManageMode(current), target),
              );
              setFilters((current) => ({ ...current, owner: "all" }));
              setSurface((current) => state.selectSkillEntry(current, undefined));
              void query.reload();
            }}
            onChangeTarget={(target) => {
              setMode((current) => state.setSkillManageTarget(current, target));
              setFilters((current) => ({ ...current, owner: "all" }));
              setSurface((current) => state.selectSkillEntry(current, undefined));
            }}
          />
        </Show>
        <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
          <SkillLibraryGallery
            hidden={Boolean(selectedEntry())}
            managing={managing()}
            view={view()}
            entries={entries()}
            scope={scope()}
            roleFilter={filters().role}
            selectedId={surface().selectedId}
            onGalleryRef={(element) => {
              galleryScroll = element;
            }}
            onOpenSkill={openSkill}
            onClearFilters={() => setFilters(state.initialSkillFilters())}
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
                    busy={busy()}
                    hasDraft={Boolean(draft())}
                    preferredRole={filters().role}
                    onChoose={choose}
                    onClose={closeSkill}
                    onEdit={edit}
                    onCheckSource={checkSource}
                    onCover={(key, expectedVersion) => saveCover(entry().id, key, expectedVersion)}
                    onHeading={(element) => {
                      detailHeading = element;
                    }}
                  />
                )}
              </Show>
            )}
          </Show>
        </div>
      </div>
      <p role="status" class="skill-library-status text-ink-muted not-empty:mt-3">
        {activity().kind === "saving"
          ? t("common.saving")
          : loading()
            ? t("settingsOps.skillsLoading")
            : activity().status}
      </p>
      <Show when={error()}>
        <div class="skill-library-error mt-3 flex flex-wrap items-center gap-3 text-danger">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={busy() || loading()}
            onClick={() => {
              setActivity((current) => ({ ...current, error: "" }));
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
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [repository, setRepository] = createSignal("");
  const [commit, setCommit] = createSignal("");
  const [path, setPath] = createSignal("");
  async function preview(action: () => Promise<{ content: SkillContent; warnings: string[] }>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      props.onPreview(await action());
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsOps.skillsImportPreviewError"),
      );
    } finally {
      setBusy(false);
    }
  }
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
      const files = [];
      for (const file of selected) {
        const relative = file.webkitRelativePath || file.name;
        if (prefix && !relative.startsWith(prefix))
          throw new Error(t("settingsOps.skillsImportIncompleteDir"));
        const { body, encoding } = await state.decodeUploadedFile(file);
        files.push({ path: relative.slice(prefix.length), body, encoding });
      }
      return serverCall(previewSkillImport({ data: [{ files }] }));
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
          disabled={busy()}
          options={[
            { value: "file", label: t("settingsOps.skillsImportSourceFile") },
            { value: "directory", label: t("settingsOps.skillsImportSourceDirectory") },
            { value: "repository", label: t("settingsOps.skillsImportSourceRepository") },
          ]}
          onChange={(value) => {
            setSource(value);
            setError("");
          }}
        />
      </div>
      <Show when={source() === "file"}>
        <label>
          SKILL.md
          <input
            type="file"
            accept=".md"
            disabled={busy()}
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
            disabled={busy()}
            onChange={(event) => void files(event.currentTarget.files)}
          />
        </label>
      </Show>
      <Show when={source() === "repository"}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void preview(() =>
              serverCall(
                previewRepositorySkill({
                  data: [
                    {
                      repository: repository(),
                      commit: commit(),
                      path: path(),
                    },
                  ],
                }),
              ),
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
              disabled={busy()}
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
              disabled={busy()}
              value={commit()}
              onValueChange={setCommit}
            />
          </label>
          <label>
            {t("settingsOps.skillsImportSkillPath")}
            <Input
              required
              placeholder="skills/my-skill/SKILL.md"
              disabled={busy()}
              value={path()}
              onValueChange={setPath}
            />
          </label>
          <button class="primary-button" type="submit" disabled={busy()}>
            {t("settingsOps.skillsImportPreviewBtn")}
          </button>
        </form>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <p role="status">{busy() ? t("settingsOps.skillsImportPreparing") : ""}</p>
      <button type="button" class="quiet-button" disabled={busy()} onClick={props.onCancel}>
        {t("settingsOps.backToLibrary")}
      </button>
    </section>
  );
}
