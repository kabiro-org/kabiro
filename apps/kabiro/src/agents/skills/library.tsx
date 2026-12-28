import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Repeat, Show, untrack } from "solid-js";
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
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsAuthorityBadge, SettingsScopeTabs } from "../../app/ui/settings-controls";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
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

const SCROLL =
  "min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!";
const SKILL_GRID =
  "grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4";
const BADGE_CLASS =
  "skill-state inline-block text-xs leading-[var(--leading-body)] text-ink-muted data-[state=enabled]:rounded-xs data-[state=enabled]:bg-accent data-[state=enabled]:px-2 data-[state=enabled]:py-0.5 data-[state=enabled]:text-river-deep";
const AUTHORITY_META = {
  system: ["settingsOps.authorityKabiroLabel", "settingsOps.authorityKabiroDetail"],
  project: ["settingsOps.authorityProjectLabel", "settingsOps.authorityProjectDetail"],
  personal: ["settingsOps.authorityPersonalLabel", "settingsOps.authorityPersonalDetail"],
} as const;
const ROLES = ["planning", "build"] as const;

const roleLabel = (r: SkillRole) => t(r === "planning" ? "common.planning" : "common.build");
const scopeLabel = (s: SkillScope) =>
  t(
    s === "personal"
      ? "settingsOps.scopeOnlyMe"
      : s === "project"
        ? "common.project"
        : "common.brandName",
  );
const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
const entryEnabled = (e: SkillLibraryEntry, c: LibraryChoice[], s: SkillScope) =>
  ROLES.some((r) => e.current.content.roles.includes(r) && skillAvailability(e, c, s, r).enabled);

const availabilityHeading = (s: SkillScope, projectName?: string) =>
  s === "personal"
    ? projectName
      ? t("settingsOps.availabilityForYouInProject", { project: projectName })
      : t("settingsOps.availabilityForYou")
    : s === "project"
      ? t("settingsOps.availabilityProjectDefaults", {
          project: projectName ?? t("common.thisProjectLower"),
        })
      : t("settingsOps.availabilityKabiroDefaults");

const BackButton = (p: { disabled?: boolean; class?: string; onClick: () => void }) => (
  <div class={p.class ? `flex items-center ${p.class}` : "flex items-center"}>
    <button
      type="button"
      class="skill-back inline-flex min-h-7 items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
      disabled={p.disabled}
      onClick={() => p.onClick()}
    >
      <Icon name="chevron-left" />
      <span>{t("settingsOps.backToLibrary")}</span>
    </button>
  </div>
);

const CoverImage = (p: { src: string; lazy?: boolean }) => (
  <img
    class="skill-cover aspect-[3/4] block h-auto w-full rounded-xs object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
    src={p.src}
    width="384"
    height="512"
    alt=""
    loading={p.lazy ? "lazy" : undefined}
    decoding="async"
  />
);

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
      <BackButton disabled={saveAction.busy()} onClick={props.onCancel} />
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
      <div class="grid gap-1">
        <span class="text-sm font-medium">{t("common.availableTo")}</span>
        <ChoiceSelect
          class="w-full"
          aria-label={t("common.availableTo")}
          value={scope()}
          disabled={saveAction.busy() || Boolean(props.draft.entry)}
          options={[
            { value: "personal", label: t("settingsOps.scopeOnlyMe") },
            ...(props.canManageProject && props.projectId
              ? [{ value: "project", label: t("settingsOps.scopeThisProject") }]
              : []),
            ...(props.canManageSystem
              ? [{ value: "system", label: t("settingsOps.skillsScopeEveryone") }]
              : []),
          ]}
          onChange={(v) => setScope(v as SkillScope)}
        />
      </div>
      <label>
        {t("settingsOps.skillsInvocationName")}
        <Input
          value={content().key}
          disabled={saveAction.busy()}
          onValueChange={(key) => update({ key })}
        />
      </label>
      <fieldset class="skill-roles m-0 grid min-w-0 gap-3 rounded-sm border border-line-subtle p-3">
        <legend>{t("settingsOps.skillsAvailableIn")}</legend>
        <For each={ROLES}>
          {(role) => (
            <label class="model-checkbox flex! items-center gap-2">
              <Checkbox
                checked={content().roles.includes(role)}
                disabled={saveAction.busy()}
                onCheckedChange={(c) =>
                  update({
                    roles:
                      c === true
                        ? [...content().roles, role]
                        : content().roles.filter((v) => v !== role),
                  })
                }
              />
              {roleLabel(role)}
            </label>
          )}
        </For>
      </fieldset>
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
  const entries = () => visibleSkillEntries(view(), scope() !== "personal", scope(), search());
  const scopeOptions = () => [
    {
      id: "personal" as const,
      label: t("settingsOps.skillsScopePersonalLabel"),
      hint: t("settingsOps.skillsScopePersonalHint"),
    },
    ...(view()?.canManageProject && props.projectId
      ? [
          {
            id: "project" as const,
            label: t("common.projectNamed", {
              name: props.projectName ?? t("settingsOps.scopeThisProject"),
            }),
            hint: t("common.projectScopeHint"),
          },
        ]
      : []),
    ...(view()?.canManageSystem
      ? [
          {
            id: "system" as const,
            label: t("common.brandName"),
            hint: t("settingsOps.skillsScopeSystemHint"),
          },
        ]
      : []),
  ];

  const mutate = async (run: () => Promise<unknown>, notice: string) => {
    const outcome = await mutation.run(
      async () => {
        await run();
        await query.reload();
        return notice;
      },
      { notice: (text) => text },
    );
    if (outcome.ok && query.error()) mutation.setError(t("settingsOps.skillsRefreshError"));
  };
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
  const errorText = () => mutation.error() || query.error() || undefined;
  const statusText = () =>
    mutation.busy()
      ? t("common.saving")
      : query.loading()
        ? t("settingsOps.skillsLoading")
        : mutation.notice();

  return (
    <div
      class="skill-library @container/skill-library"
      data-detail={selectedEntry() ? "true" : "false"}
    >
      <header
        class="skill-library-heading workspace-heading relative mb-3 items-center @max-[760px]/skill-library:mb-4 [&[hidden]]:hidden!"
        hidden={Boolean(selectedEntry() || editing())}
      >
        <div class="skill-library-title workspace-heading-title flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 class="leading-[var(--leading-label)] @max-[760px]/skill-library:text-lg">
            {t("common.skills")}
          </h2>
          <Show when={view()}>
            <span class="skill-result-count text-xs tabular-nums text-ink-muted" aria-live="polite">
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
        </WorkspaceActionBar>
      </header>
      <div class={`skill-editor-screen ${SCROLL}`} hidden={!editing()}>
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
      </div>
      <div
        class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
        hidden={Boolean(editing())}
      >
        {!selectedEntry() && scopeOptions().length > 1 ? (
          <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3">
            <SettingsScopeTabs
              label={t("settingsOps.skillsScopeAria")}
              options={scopeOptions()}
              value={scope()}
              onChange={(next) => {
                setSelectedId(undefined);
                setSelectedScope(next);
                if (next !== "personal") void query.reload();
              }}
            />
            <SettingsAuthorityBadge
              tone={scope()}
              label={t(AUTHORITY_META[scope()][0])}
              detail={t(
                AUTHORITY_META[scope()][1],
                scope() === "project"
                  ? { project: props.projectName ?? t("common.thisProjectLower") }
                  : undefined,
              )}
            />
          </div>
        ) : !selectedEntry() && !view() && props.canManageHint ? (
          <div
            class="mb-4 flex min-h-[42px] items-center border-b border-line-subtle pb-3"
            aria-hidden="true"
          >
            <span class="settings-skeleton-bar h-8 w-56 rounded-pill" />
          </div>
        ) : null}
        <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
          <div class={`skill-gallery-scroll ${SCROLL}`} hidden={Boolean(selectedEntry())}>
            <Show
              when={Boolean(view())}
              fallback={
                <div class={SKILL_GRID} aria-busy="true">
                  <Repeat count={8}>
                    {() => (
                      <span
                        class="settings-skeleton-bar aspect-[3/4] w-full rounded-xs"
                        aria-hidden="true"
                      />
                    )}
                  </Repeat>
                </div>
              }
            >
              <section
                class={`skill-gallery ${SKILL_GRID}`}
                aria-label={t("settingsOps.skillsGalleryAria")}
              >
                <For each={entries()} keyed={(e) => e.id}>
                  {(entry) => {
                    const on = () => entryEnabled(entry(), view()?.choices ?? [], scope());
                    return (
                      <article
                        class="skill-gallery-card min-w-0"
                        aria-label={entry().current.content.name}
                      >
                        <button
                          type="button"
                          class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
                          aria-pressed={selectedId() === entry().id ? "true" : "false"}
                          onClick={() => setSelectedId(entry().id)}
                        >
                          <CoverImage src={skillCover(entry().id)} lazy />
                          <span class="skill-tile-caption mt-2 block">
                            <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
                              {entry().current.content.name}
                            </span>
                            <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">
                              {entry().current.content.description}
                            </span>
                          </span>
                        </button>
                        <div class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
                          <span class={BADGE_CLASS} data-state={on() ? "enabled" : "disabled"}>
                            {t(on() ? "common.enabled" : "settingsOps.skillsAvailabilityOff")}
                          </span>
                          <span>{scopeLabel(entry().scope)}</span>
                        </div>
                      </article>
                    );
                  }}
                </For>
              </section>
            </Show>
            <Show when={Boolean(view()) && !entries().length}>
              <div class="skill-library-empty grid justify-items-start gap-3 py-6">
                <h3>{t("settingsOps.skillsEmptyTitle")}</h3>
                <p>{t("settingsOps.skillsEmptyBody")}</p>
                <Button variant="quiet" size="md" onClick={() => setSearch("")}>
                  {t("common.clearFilters")}
                </Button>
              </div>
            </Show>
          </div>
          <Show when={selectedEntry()}>
            {(entry) => {
              const rev = () => entry().current;
              return (
                <section
                  class={`skill-gallery-detail [overflow-wrap:anywhere] ${SCROLL}`}
                  aria-label={t("settingsOps.skillsDetailAria")}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Escape" &&
                      !e.defaultPrevented &&
                      !document.querySelector('[role="listbox"], [role="menu"]')
                    ) {
                      e.preventDefault();
                      setSelectedId(undefined);
                    }
                  }}
                >
                  <BackButton class="mb-3" onClick={() => setSelectedId(undefined)} />
                  <header class="skill-detail-heading mb-6 grid grid-cols-[150px_minmax(0,1fr)] items-center gap-6 @max-[440px]/skill-library:grid-cols-[90px_minmax(0,1fr)]">
                    <CoverImage src={skillCover(entry().id)} />
                    <div class="skill-detail-introduction [&>p]:mt-3 [&>p]:max-w-[48ch] [&>p]:text-md">
                      <div class="workspace-heading">
                        <h3
                          class="workspace-heading-title w-fit max-w-full text-2xl! leading-[var(--leading-label)] tracking-[var(--tracking-tight)]"
                          tabindex="-1"
                          ref={(el) => el.focus({ preventScroll: true })}
                        >
                          {rev().content.name}
                        </h3>
                        <WorkspaceActionBar label={t("settingsOps.skillsActionsAria")}>
                          <Show when={entry().editable}>
                            <button
                              type="button"
                              class="workspace-action"
                              data-primary="true"
                              disabled={mutation.busy()}
                              onClick={() => startEdit(entry())}
                            >
                              {t("settingsOps.skillsEditSkill")}
                            </button>
                          </Show>
                        </WorkspaceActionBar>
                      </div>
                      <p>{rev().content.description}</p>
                      <p class="skill-detail-origin mt-4! text-xs! text-ink-muted">
                        {`${scopeLabel(entry().scope)} · ${t("common.versionNumber", { version: rev().revision })} · /${rev().content.key}`}
                      </p>
                    </div>
                  </header>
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
                              <summary class="cursor-pointer font-mono text-xs">
                                {ref().path}
                              </summary>
                              <pre class="mt-2 overflow-auto whitespace-pre-wrap text-xs">
                                {ref().body}
                              </pre>
                            </details>
                          )}
                        </For>
                      </section>
                    </Show>
                    <section
                      class="skill-availability border-t border-line-subtle pt-4"
                      aria-label={t("settingsOps.skillsAvailabilityAria")}
                    >
                      <h4>{availabilityHeading(scope(), props.projectName)}</h4>
                      <Show when={scope() !== "system" && !props.projectId}>
                        <p class="mt-2 text-ink-muted">
                          {t("settingsOps.skillsSelectProjectHint")}
                        </p>
                      </Show>
                      <For
                        each={ROLES.filter((r) => rev().content.roles.includes(r))}
                        keyed={(r) => r}
                      >
                        {(role) => {
                          const st = () =>
                            skillAvailability(entry(), view()?.choices ?? [], scope(), role());
                          return (
                            <div class="skill-choice mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 [&>small]:text-xs [&>small]:text-ink-muted">
                              <div class="col-span-full grid gap-1">
                                <span class="text-sm font-medium">{roleLabel(role())}</span>
                                <ChoiceSelect
                                  class="w-full"
                                  aria-label={t("settingsOps.skillsChoiceAria", {
                                    name: rev().content.name,
                                    role: roleLabel(role()),
                                  })}
                                  value={st().own?.state ?? "inherit"}
                                  disabled={
                                    mutation.busy() || (scope() !== "system" && !props.projectId)
                                  }
                                  options={[
                                    {
                                      value: "inherit",
                                      label: t(
                                        st().inherited && st().inherited?.state !== "disable"
                                          ? "settingsOps.skillsFollowDefaultsOn"
                                          : "settingsOps.skillsFollowDefaultsOff",
                                      ),
                                    },
                                    { value: "enable", label: t("settingsOps.optionEnable") },
                                    { value: "disable", label: t("settingsOps.optionDisable") },
                                  ]}
                                  onChange={(v) => choose(entry(), role(), v as SkillChoiceState)}
                                />
                              </div>
                            </div>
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
                </section>
              );
            }}
          </Show>
        </div>
      </div>
      <Show when={errorText()}>
        {(err) => (
          <div class="skill-library-error mt-3 flex flex-wrap items-center gap-3 text-danger">
            <p role="alert">{err()}</p>
            <Button
              variant="quiet"
              size="md"
              disabled={mutation.busy() || query.loading()}
              onClick={() => {
                mutation.clearError();
                void query.reload();
              }}
            >
              {t("settingsOps.skillsReloadLibrary")}
            </Button>
          </div>
        )}
      </Show>
      <p role="status" class="skill-library-status text-ink-muted not-empty:mt-3">
        {statusText()}
      </p>
    </div>
  );
}
