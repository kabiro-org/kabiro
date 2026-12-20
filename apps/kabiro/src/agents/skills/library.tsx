import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Repeat, Show, untrack } from "solid-js";
import {
  type LibraryChoice,
  type LibraryCoverKey,
  type SkillContent,
  type SkillLibraryEntry,
  type SkillLibraryView,
  type SkillRole,
  type SkillScope,
  skillContentInput,
} from "#domain/skills-and-mcp";
import { formatPlural, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  LIBRARY_SCREEN_CLASS,
  LibraryAvailabilitySelect,
  LibraryBrowserShell,
  LibraryCoverCard,
  LibraryDetailShell,
  LibraryRoleFieldset,
  LibraryStatusFooter,
  libraryAvailabilityHeading,
  libraryScopeOptions,
  localizedLibraryRole,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import { MarkdownReader } from "../../planning/editor/markdown-reader";
import {
  getSkillLibrary,
  saveSkill,
  saveSkillChoice,
  saveSkillCover,
} from "../../platform/server-functions/agents";
import { createSettingsAction } from "../../shared/settings-action";
import {
  defaultNewSkillContent,
  resolveSkillScope,
  type SkillChoiceState,
  type SkillEditorDraft,
  skillAvailability,
  skillCover,
  visibleSkillEntries,
} from "./library-state";
import { createLibraryMutator, LibraryScopeField, libraryChoiceOptions } from "./library-ui";

const BADGE_CLASS =
  "skill-state inline-block text-xs leading-[var(--leading-body)] text-ink-muted data-[state=enabled]:rounded-xs data-[state=enabled]:bg-accent data-[state=enabled]:px-2 data-[state=enabled]:py-0.5 data-[state=enabled]:text-river-deep data-[state=required]:rounded-xs data-[state=required]:bg-accent data-[state=required]:px-2 data-[state=required]:py-0.5 data-[state=required]:text-river-deep";
const ROLES = ["planning", "build"] as const;
const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);

function entryBadge(entry: SkillLibraryEntry, choices: LibraryChoice[], scope: SkillScope) {
  const states = ROLES.filter((r) => entry.current.content.roles.includes(r)).map((r) =>
    skillAvailability(entry, choices, scope, r),
  );
  if (states.some((s) => s.required))
    return { state: "required", label: t("settingsOps.optionRequired") };
  if (states.some((s) => s.enabled)) return { state: "enabled", label: t("common.enabled") };
  return { state: "disabled", label: t("settingsOps.skillsAvailabilityOff") };
}

function SkillDetail(props: {
  entry: SkillLibraryEntry;
  view: SkillLibraryView;
  scope: SkillScope;
  projectId?: string | undefined;
  projectName?: string | undefined;
  busy: boolean;
  onChoose: (e: SkillLibraryEntry, s: SkillScope, r: SkillRole, st: SkillChoiceState) => void;
  onClose: () => void;
  onEdit: (entry: SkillLibraryEntry) => void;
  onSaveCover: (entry: SkillLibraryEntry, key: LibraryCoverKey) => Promise<boolean>;
}) {
  const rev = () => props.entry.current;
  const roles = () => ROLES.filter((r) => rev().content.roles.includes(r));

  return (
    <LibraryDetailShell
      variant="skill"
      ariaLabel={t("settingsOps.skillsDetailAria")}
      actionsLabel={t("settingsOps.skillsActionsAria")}
      coverSrc={skillCover(props.entry.id, props.entry.coverKey)}
      coverKey={props.entry.coverKey}
      busy={props.busy}
      onSaveCover={(key) => props.onSaveCover(props.entry, key)}
      title={rev().content.name}
      description={rev().content.description}
      origin={`${localizedLibraryScope(props.entry.scope)} · ${t("common.versionNumber", {
        version: rev().revision,
      })} · /${rev().content.key}`}
      onClose={props.onClose}
      canEdit={props.entry.editable}
      editLabel={t("settingsOps.skillsEditSkill")}
      editDisabled={props.busy}
      onEdit={() => props.onEdit(props.entry)}
    >
      <div class="mx-auto grid w-full max-w-[65ch] gap-5">
        <section class="skill-reading [&>h4]:text-lg">
          <h4>{t("common.instructions")}</h4>
          <MarkdownReader
            value={rev().content.instructions}
            label={t("settingsOps.skillsInstructionsAria")}
            class="skill-instructions mt-3 leading-[1.75] [&>*+*]:mt-3 [&_:is(h1,h2,h3,h4)]:mt-4 [&_:is(h1,h2,h3,h4)]:text-md [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(ul,ol)]:pl-5"
          />
        </section>

        <Show when={rev().content.references.length > 0}>
          <section class="grid gap-2 border-t border-line-subtle pt-4">
            <For each={rev().content.references} keyed={(ref) => ref.path}>
              {(ref) => (
                <details class="rounded-sm border border-line-subtle px-3 py-2">
                  <summary class="cursor-pointer font-mono text-xs">{ref().path}</summary>
                  <pre class="mt-2 overflow-auto whitespace-pre-wrap text-xs">{ref().body}</pre>
                </details>
              )}
            </For>
          </section>
        </Show>

        <section
          class="skill-availability border-t border-line-subtle pt-4"
          aria-label={t("settingsOps.skillsAvailabilityAria")}
        >
          <h4>{libraryAvailabilityHeading(props.scope, props.projectName)}</h4>
          <Show when={props.scope !== "system" && !props.projectId}>
            <p class="mt-2 text-ink-muted">{t("settingsOps.skillsSelectProjectHint")}</p>
          </Show>
          <For each={roles()}>
            {(role) => {
              const st = () =>
                skillAvailability(props.entry, props.view.choices, props.scope, role);
              const inheritedOn = () =>
                Boolean(st().inherited && st().inherited?.state !== "disable");
              return (
                <LibraryAvailabilitySelect
                  label={localizedLibraryRole(role)}
                  ariaLabel={t("settingsOps.skillsChoiceAria", {
                    name: rev().content.name,
                    role: localizedLibraryRole(role),
                  })}
                  value={st().locked ? "inherit" : (st().own?.state ?? "inherit")}
                  disabled={
                    props.busy || st().locked || (props.scope !== "system" && !props.projectId)
                  }
                  options={libraryChoiceOptions(
                    props.scope,
                    t(
                      inheritedOn()
                        ? "settingsOps.skillsFollowDefaultsOn"
                        : "settingsOps.skillsFollowDefaultsOff",
                    ),
                  )}
                  onChange={(v) =>
                    props.onChoose(props.entry, props.scope, role, v as SkillChoiceState)
                  }
                />
              );
            }}
          </For>
          <p class="skill-help mt-3 text-ink-muted">
            {rev().content.manualOnly
              ? t("settingsOps.skillsHelpManualOnly", { key: rev().content.key })
              : t("settingsOps.skillsHelpAutomatic")}
          </p>
        </section>
      </div>
    </LibraryDetailShell>
  );
}

function SkillEditor(props: {
  draft: SkillEditorDraft;
  scope: SkillScope;
  projectId?: string | undefined;
  canManageProject: boolean;
  canManageSystem: boolean;
  onSaved: (saved: { libraryId: string; revisionId: string; scope: SkillScope }) => void;
  onCancel: () => void;
}) {
  const initial = untrack(() => ({
    content: structuredClone(props.draft.content),
    scope: props.draft.entry?.scope ?? props.scope,
    libraryId: props.draft.entry?.id ?? crypto.randomUUID(),
  }));
  const [content, setContent] = createSignal(initial.content);
  const [scope, setScope] = createSignal<SkillScope>(initial.scope);
  const saveAction = createSettingsAction({ fallbackError: t("settingsOps.skillsErrSaveFailed") });
  const update = (patch: Partial<SkillContent>) => setContent((cur) => ({ ...cur, ...patch }));

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saveAction.busy()) return;
    const cur = content();
    const parsed = skillContentInput.safeParse({
      ...cur,
      key: props.draft.entry ? cur.key : slugify(cur.name) || "custom-skill",
    });
    if (!parsed.success)
      return saveAction.setError(
        parsed.error.issues[0]?.message ?? t("settingsOps.skillsErrCheckSkill"),
      );
    const targetScope = scope();
    await saveAction.run(async () => {
      const saved = await saveSkill({
        data: {
          libraryId: initial.libraryId,
          revisionId: crypto.randomUUID(),
          expectedRevision: props.draft.entry?.current.revision ?? 0,
          scope: targetScope,
          ...(props.projectId ? { projectId: props.projectId } : {}),
          content: parsed.data,
        },
      });
      props.onSaved({ ...saved, scope: targetScope });
    });
  }

  return (
    <form
      class="skill-editor grid max-w-[800px] gap-3"
      aria-label={t("settingsOps.skillsEditorAria")}
      onSubmit={(e) => void save(e)}
    >
      <div class="flex items-center">
        <button
          type="button"
          class="inline-flex min-h-7 items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
          disabled={saveAction.busy()}
          onClick={() => props.onCancel()}
        >
          <Icon name="chevron-left" />
          <span>{t("settingsOps.backToLibrary")}</span>
        </button>
      </div>
      <h3>{t(props.draft.entry ? "settingsOps.skillsEditSkill" : "settingsOps.skillsNewSkill")}</h3>
      <label>
        {t("common.name")}
        <Input
          name="skill-name"
          required
          maxlength={100}
          value={content().name}
          disabled={saveAction.busy()}
          onValueChange={(name) => {
            const key = slugify(name);
            update({ name, ...(!props.draft.entry && key.length > 1 ? { key } : {}) });
          }}
        />
      </label>
      <label>
        {t("settingsOps.fieldWhenToUse")}
        <Textarea
          required
          rows={2}
          maxlength={500}
          value={content().description}
          disabled={saveAction.busy()}
          onValueChange={(description) => update({ description })}
        />
      </label>
      <label>
        {t("common.instructions")}
        <Textarea
          required
          rows={10}
          maxlength={24000}
          value={content().instructions}
          disabled={saveAction.busy()}
          onValueChange={(instructions) => update({ instructions })}
        />
      </label>
      <LibraryScopeField
        label={t("common.availableTo")}
        value={scope()}
        disabled={saveAction.busy() || Boolean(props.draft.entry)}
        canManageProject={props.canManageProject}
        canManageSystem={props.canManageSystem}
        hasProject={Boolean(props.projectId)}
        personalLabel={t("settingsOps.scopeOnlyMe")}
        projectLabel={t("settingsOps.scopeThisProject")}
        systemLabel={t("settingsOps.skillsScopeEveryone")}
        onChange={(next) => {
          if (!props.draft.entry) setScope(next);
        }}
      />
      <label>
        {t("settingsOps.skillsInvocationName")}
        <Input
          value={content().key}
          disabled={saveAction.busy()}
          onValueChange={(key) => update({ key })}
        />
      </label>
      <LibraryRoleFieldset
        legend={t("settingsOps.skillsAvailableIn")}
        roles={content().roles}
        disabled={saveAction.busy()}
        fieldsetClass="skill-roles m-0 grid min-w-0 gap-3 rounded-sm border border-line-subtle p-3"
        labelClass="model-checkbox flex! items-center gap-2"
        onChange={(roles) => update({ roles })}
      />
      <label class="model-checkbox flex! items-center gap-2">
        <Checkbox
          checked={content().manualOnly ?? false}
          onCheckedChange={(checked) => update({ manualOnly: checked === true })}
        />
        {t("settingsOps.skillsManualOnlyCheckbox", { key: content().key })}
      </label>
      <Repeat count={content().references.length}>
        {(i) => (
          <label>
            {content().references[i]?.path}
            <Textarea
              rows={4}
              value={content().references[i]?.body ?? ""}
              disabled={saveAction.busy()}
              onValueChange={(body) =>
                update({
                  references: content().references.map((v, idx) =>
                    idx === i ? { ...v, body } : v,
                  ),
                })
              }
            />
          </label>
        )}
      </Repeat>
      <button
        type="button"
        class="quiet-button justify-self-start"
        disabled={saveAction.busy() || content().references.length >= 8}
        onClick={() =>
          update({
            references: [
              ...content().references,
              { path: `references/note-${content().references.length + 1}.md`, body: "" },
            ],
          })
        }
      >
        {t("settingsOps.skillsAddReference")}
      </button>
      <Show when={saveAction.error()}>
        <p role="alert">{saveAction.error()}</p>
      </Show>
      <footer class="model-settings-actions flex-wrap">
        <button
          type="button"
          class="quiet-button"
          disabled={saveAction.busy()}
          onClick={() => props.onCancel()}
        >
          {t("settingsOps.backToLibrary")}
        </button>
        <button type="submit" class="primary-button" disabled={saveAction.busy()}>
          {t(saveAction.busy() ? "common.saving" : "settingsOps.skillsSaveBtn")}
        </button>
      </footer>
    </form>
  );
}

export function SkillLibrary(props: {
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
  active?: boolean | undefined;
  navigation?: JSX.Element;
}) {
  const [search, setSearch] = createSignal("");
  const [selectedScope, setSelectedScope] = createSignal<SkillScope>("personal");
  const [selectedId, setSelectedId] = createSignal<string | undefined>();
  const [editing, setEditing] = createSignal<SkillEditorDraft | undefined>();
  const mutation = createSettingsAction({ fallbackError: t("settingsOps.skillsLoadError") });

  const query = createAsyncRead<SkillLibraryView, string | null>({
    scope: createMemo(() => (props.active === false ? undefined : (props.projectId ?? null))),
    fetch: (projectId, signal) =>
      getSkillLibrary({
        data: projectId ? { projectId } : undefined,
        ...(signal ? { signal } : {}),
      }),
    fallbackError: t("settingsOps.skillsLoadError"),
    onSuccess: (next) => {
      if (!next.canManageProject && !next.canManageSystem) setSelectedScope("personal");
    },
  });

  const view = query.data;
  const scope = () =>
    resolveSkillScope(
      view(),
      props.projectId,
      selectedScope() !== "personal",
      selectedScope() === "system" ? "system" : "project",
    );
  const selectedPair = () => {
    const library = view();
    const entry = library?.entries.find((e) => e.id === selectedId());
    return entry && library ? { entry, library } : undefined;
  };
  const entries = () =>
    visibleSkillEntries(view(), scope() !== "personal", scope(), {
      query: search(),
      owner: "all",
      role: "all",
      availability: "all",
    });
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
  const mutate = createLibraryMutator(
    mutation,
    () => query.reload(),
    () => {
      if (query.error()) mutation.setError(t("settingsOps.skillsRefreshError"));
    },
  );
  const choose = (
    entry: SkillLibraryEntry,
    target: SkillScope,
    role: SkillRole,
    state: SkillChoiceState,
  ) =>
    void mutate(
      () =>
        saveSkillChoice({
          data: {
            libraryId: entry.id,
            scope: target,
            ...(props.projectId ? { projectId: props.projectId } : {}),
            role,
            state,
          },
        }),
      t("settingsOps.skillsSavedNotice"),
    );
  const startEdit = (entry?: SkillLibraryEntry) => {
    mutation.reset();
    setEditing({
      ...(entry ? { entry } : {}),
      content: entry?.current.content ?? defaultNewSkillContent(),
    });
  };

  return (
    <div
      class="skill-library @container/skill-library"
      data-detail={selectedPair() ? "true" : "false"}
    >
      <header
        class="skill-library-heading workspace-heading relative mb-3 items-center [&[hidden]]:hidden!"
        hidden={Boolean(selectedPair()) && !editing()}
      >
        <div class="skill-library-title workspace-heading-title flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2>{t("common.skills")}</h2>
          <Show when={!editing() && view()}>
            <span class="text-xs tabular-nums text-ink-muted" aria-live="polite">
              {formatPlural(entries().length, {
                one: "settingsOps.skillsCountOne",
                other: "settingsOps.skillsCountOther",
              })}
            </span>
          </Show>
        </div>
        <WorkspaceActionBar
          label={t("settingsOps.skillsLibraryActionsAria")}
          leading={props.navigation}
        >
          <Show when={!editing()}>
            <Input
              type="search"
              class="h-[34px] min-h-[34px]! w-[clamp(150px,18vw,220px)] font-normal"
              aria-label={t("settingsOps.skillsSearchAria")}
              placeholder={t("settingsOps.skillsSearchPlaceholder")}
              value={search()}
              onValueChange={setSearch}
            />
            <button
              type="button"
              class="workspace-action"
              data-primary="true"
              disabled={mutation.busy()}
              onClick={() => startEdit()}
            >
              {t("settingsOps.skillsAddBtn")}
            </button>
          </Show>
        </WorkspaceActionBar>
      </header>

      <Show when={editing()}>
        {(editor) => (
          <div class={LIBRARY_SCREEN_CLASS}>
            <SkillEditor
              draft={editor()}
              scope={editor().entry?.scope ?? scope()}
              projectId={props.projectId}
              canManageProject={view()?.canManageProject ?? false}
              canManageSystem={view()?.canManageSystem ?? false}
              onCancel={() => setEditing(undefined)}
              onSaved={(saved) => {
                setEditing(undefined);
                setSelectedId(saved.libraryId);
                setSelectedScope(saved.scope);
                void mutate(async () => saved, t("settingsOps.skillsSavedNotice"));
              }}
            />
          </div>
        )}
      </Show>

      <LibraryBrowserShell
        variant="skills"
        hidden={Boolean(editing())}
        detailOpen={Boolean(selectedPair())}
        scopeVisible={!selectedPair() && scopeOptions().length > 1}
        scopeSkeleton={!selectedPair() && !view() && Boolean(props.canManageHint)}
        scopeLabel={t("settingsOps.skillsScopeAria")}
        scopeOptions={scopeOptions()}
        scopeValue={scope()}
        projectName={props.projectName}
        onScopeChange={(next) => {
          setSelectedId(undefined);
          setSelectedScope(next);
          if (next !== "personal") void query.reload();
        }}
        loaded={Boolean(view())}
        galleryAriaLabel={t("settingsOps.skillsGalleryAria")}
        showEmpty={Boolean(view()) && !entries().length}
        emptyTitle={t("settingsOps.skillsEmptyTitle")}
        emptyBody={t("settingsOps.skillsEmptyBody")}
        onClearFilters={() => setSearch("")}
        detail={
          <Show when={selectedPair()}>
            {(pair) => (
              <SkillDetail
                entry={pair().entry}
                view={pair().library}
                scope={scope()}
                projectId={props.projectId}
                projectName={props.projectName}
                busy={mutation.busy()}
                onChoose={choose}
                onClose={() => setSelectedId(undefined)}
                onEdit={startEdit}
                onSaveCover={(item, key) =>
                  mutate(
                    () => saveSkillCover({ data: { libraryId: item.id, key } }),
                    "Cover updated.",
                  )
                }
              />
            )}
          </Show>
        }
      >
        <For each={entries()} keyed={(entry) => entry.id}>
          {(entry) => {
            const badge = () => entryBadge(entry(), view()?.choices ?? [], scope());
            return (
              <LibraryCoverCard
                variant="skill"
                src={skillCover(entry().id, entry().coverKey)}
                title={entry().current.content.name}
                description={entry().current.content.description}
                pressed={selectedId() === entry().id}
                onClick={() => setSelectedId(entry().id)}
                footer={
                  <div class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
                    <span class={BADGE_CLASS} data-state={badge().state}>
                      {badge().label}
                    </span>
                    <span>{localizedLibraryScope(entry().scope)}</span>
                  </div>
                }
              />
            );
          }}
        </For>
      </LibraryBrowserShell>

      <LibraryStatusFooter
        statusText={
          mutation.busy()
            ? t("common.saving")
            : query.loading()
              ? t("settingsOps.skillsLoading")
              : mutation.notice()
        }
        errorText={mutation.error() || query.error() || undefined}
        retryLabel={t("settingsOps.skillsReloadLibrary")}
        retryDisabled={mutation.busy() || query.loading()}
        onRetry={() => {
          mutation.clearError();
          void query.reload();
        }}
      />
    </div>
  );
}
