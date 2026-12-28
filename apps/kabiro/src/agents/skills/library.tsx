import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import {
  type LibraryChoice,
  type SkillContent,
  type SkillLibraryEntry,
  type SkillLibraryView,
  type SkillRole,
  type SkillScope,
  skillContentInput,
} from "#domain/skills-and-mcp";
import { formatPlural, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Input, Textarea } from "../../app/ui/input";
import {
  LibraryBackButton,
  LibraryCoverCard,
  LibraryDetailShell,
  LibraryRoleFieldset,
  LibraryShell,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import { MarkdownReader } from "../../planning/editor/markdown-reader";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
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
import { createLibraryMutator, LibraryAvailabilitySection, LibraryScopeField } from "./library-ui";

const BADGE_CLASS =
  "skill-state inline-block text-xs leading-[var(--leading-body)] text-ink-muted data-[state=enabled]:rounded-xs data-[state=enabled]:bg-accent data-[state=enabled]:px-2 data-[state=enabled]:py-0.5 data-[state=enabled]:text-river-deep";
const ROLES = ["planning", "build"] as const;
const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
const entryEnabled = (e: SkillLibraryEntry, c: LibraryChoice[], s: SkillScope) =>
  ROLES.some((r) => e.current.content.roles.includes(r) && skillAvailability(e, c, s, r).enabled);

function SkillEditor(props: {
  draft: SkillEditorDraft;
  scope: SkillScope;
  projectId?: string | undefined;
  canManageProject: boolean;
  canManageSystem: boolean;
  onSaved: (saved: { libraryId: string; revision: number; scope: SkillScope }) => void;
  onCancel: () => void;
}) {
  const [content, setContent] = createSignal(untrack(() => structuredClone(props.draft.content)));
  const [scope, setScope] = createSignal<SkillScope>(
    untrack(() => props.draft.entry?.scope ?? props.scope),
  );
  const [libraryId, setLibraryId] = createSignal(
    untrack(() => props.draft.entry?.id ?? crypto.randomUUID()),
  );
  createChangeEffect(
    () => props.draft,
    (draft) => {
      setContent(structuredClone(draft.content));
      setScope(draft.entry?.scope ?? props.scope);
      setLibraryId(draft.entry?.id ?? crypto.randomUUID());
    },
  );
  const saveAction = createSettingsAction({ fallbackError: t("settingsOps.skillsErrSaveFailed") });
  const update = (patch: Partial<SkillContent>) => setContent((cur) => ({ ...cur, ...patch }));

  async function save(e: SubmitEvent) {
    e.preventDefault();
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
      const saved = await rpc.saveSkill({
        libraryId: libraryId(),
        scope: targetScope,
        ...(props.projectId ? { projectId: props.projectId } : {}),
        content: parsed.data,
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
      <LibraryBackButton disabled={saveAction.busy()} onClick={props.onCancel} />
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
        onChange={setScope}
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
          onCheckedChange={(c) => update({ manualOnly: c === true })}
        />
        {t("settingsOps.skillsManualOnlyCheckbox", { key: content().key })}
      </label>
      <Show when={saveAction.error()}>
        <p role="alert">{saveAction.error()}</p>
      </Show>
      <footer class="model-settings-actions flex-wrap">
        <Button variant="quiet" size="md" disabled={saveAction.busy()} onClick={props.onCancel}>
          {t("settingsOps.backToLibrary")}
        </Button>
        <Button type="submit" variant="primary" size="md" disabled={saveAction.busy()}>
          {t(saveAction.busy() ? "common.saving" : "settingsOps.skillsSaveBtn")}
        </Button>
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
      rpc.getSkillLibrary(projectId ? { projectId } : undefined, signal),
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
  const selectedEntry = () => view()?.entries.find((e) => e.id === selectedId());
  const entries = () =>
    visibleSkillEntries(view(), scope() !== "personal", scope(), {
      query: search(),
      owner: "all",
      role: "all",
      availability: "all",
    });
  const mutate = createLibraryMutator(
    mutation,
    () => query.reload(),
    () => {
      if (query.error()) mutation.setError(t("settingsOps.skillsRefreshError"));
    },
  );
  const choose = (entry: SkillLibraryEntry, role: SkillRole, state: SkillChoiceState) =>
    void mutate(
      () =>
        rpc.saveSkillChoice({
          libraryId: entry.id,
          scope: scope(),
          ...(props.projectId ? { projectId: props.projectId } : {}),
          role,
          state,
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
    <LibraryShell
      variant="skills"
      title={t("common.skills")}
      count={
        view()
          ? formatPlural(entries().length, {
              one: "settingsOps.skillsCountOne",
              other: "settingsOps.skillsCountOther",
            })
          : ""
      }
      actionsLabel={t("settingsOps.skillsLibraryActionsAria")}
      navigation={props.navigation}
      addLabel={t("settingsOps.skillsAddBtn")}
      addDisabled={mutation.busy()}
      onAdd={() => startEdit()}
      searchLabel={t("settingsOps.skillsSearchAria")}
      searchPlaceholder={t("settingsOps.skillsSearchPlaceholder")}
      query={search()}
      onQuery={setSearch}
      editing={Boolean(editing())}
      editor={
        <Show when={editing()}>
          {(draft) => (
            <SkillEditor
              draft={draft()}
              scope={draft().entry?.scope ?? scope()}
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
          )}
        </Show>
      }
      detailOpen={Boolean(selectedEntry())}
      caps={view()}
      canManageHint={props.canManageHint}
      includeProject={Boolean(props.projectId)}
      projectName={props.projectName}
      scopeLabel={t("settingsOps.skillsScopeAria")}
      scopeValue={scope()}
      scopeCopy={{
        personalLabel: t("settingsOps.skillsScopePersonalLabel"),
        personalHint: t("settingsOps.skillsScopePersonalHint"),
        systemHint: t("settingsOps.skillsScopeSystemHint"),
        fallbackProject: t("settingsOps.scopeThisProject"),
      }}
      onScopeChange={(next) => {
        setSelectedId(undefined);
        setSelectedScope(next);
        if (next !== "personal") void query.reload();
      }}
      galleryAriaLabel={t("settingsOps.skillsGalleryAria")}
      showEmpty={Boolean(view()) && !entries().length}
      emptyTitle={t("settingsOps.skillsEmptyTitle")}
      emptyBody={t("settingsOps.skillsEmptyBody")}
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
      detail={
        <Show when={selectedEntry()}>
          {(entry) => {
            const rev = () => entry().current;
            return (
              <LibraryDetailShell
                variant="skill"
                ariaLabel={t("settingsOps.skillsDetailAria")}
                actionsLabel={t("settingsOps.skillsActionsAria")}
                coverSrc={skillCover(entry().id)}
                title={rev().content.name}
                description={rev().content.description}
                origin={`${localizedLibraryScope(entry().scope)} · ${t("common.versionNumber", { version: rev().revision })} · /${rev().content.key}`}
                onClose={() => setSelectedId(undefined)}
                canEdit={entry().editable}
                editLabel={t("settingsOps.skillsEditSkill")}
                editDisabled={mutation.busy()}
                onEdit={() => startEdit(entry())}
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
                            <pre class="mt-2 overflow-auto whitespace-pre-wrap text-xs">
                              {ref().body}
                            </pre>
                          </details>
                        )}
                      </For>
                    </section>
                  </Show>
                  <LibraryAvailabilitySection
                    class="skill-availability border-t border-line-subtle pt-4"
                    ariaLabel={t("settingsOps.skillsAvailabilityAria")}
                    scope={scope()}
                    projectId={props.projectId}
                    projectName={props.projectName}
                    selectProjectHint={t("settingsOps.skillsSelectProjectHint")}
                    roles={ROLES.filter((r) => rev().content.roles.includes(r))}
                    itemName={rev().content.name}
                    rowState={(role) => {
                      const st = skillAvailability(entry(), view()?.choices ?? [], scope(), role);
                      return {
                        value: st.own?.state ?? "inherit",
                        disabled: mutation.busy() || (scope() !== "system" && !props.projectId),
                        inheritLabel: t(
                          st.inherited && st.inherited.state !== "disable"
                            ? "settingsOps.skillsFollowDefaultsOn"
                            : "settingsOps.skillsFollowDefaultsOff",
                        ),
                      };
                    }}
                    onChoose={(role, v) => choose(entry(), role, v as SkillChoiceState)}
                    footer={
                      <p class="skill-help mt-3 text-ink-muted">
                        {rev().content.manualOnly
                          ? t("settingsOps.skillsHelpManualOnly", { key: rev().content.key })
                          : t("settingsOps.skillsHelpAutomatic")}
                      </p>
                    }
                  />
                </div>
              </LibraryDetailShell>
            );
          }}
        </Show>
      }
    >
      <For each={entries()} keyed={(e) => e.id}>
        {(entry) => {
          const on = () => entryEnabled(entry(), view()?.choices ?? [], scope());
          return (
            <LibraryCoverCard
              variant="skill"
              src={skillCover(entry().id)}
              title={entry().current.content.name}
              description={entry().current.content.description}
              pressed={selectedId() === entry().id}
              onClick={() => setSelectedId(entry().id)}
              footer={
                <div class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
                  <span class={BADGE_CLASS} data-state={on() ? "enabled" : "disabled"}>
                    {t(on() ? "common.enabled" : "settingsOps.skillsAvailabilityOff")}
                  </span>
                  <span>{localizedLibraryScope(entry().scope)}</span>
                </div>
              }
            />
          );
        }}
      </For>
    </LibraryShell>
  );
}
