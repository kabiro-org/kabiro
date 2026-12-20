import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import {
  type MCPDefinition,
  type MCPLibraryEntry,
  type MCPLibraryView,
  type MCPRole,
  mcpSaveContent,
  recommendedMCPs,
} from "#domain/skills-and-mcp";
import {
  createLibraryMutator,
  type LibraryScope,
  LibraryScopeField,
} from "../../agents/skills/library-ui";
import { formatPlural, t } from "../../app/i18n/client";
import { createAsyncRead, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  LIBRARY_GALLERY_CLASS,
  LIBRARY_SCREEN_CLASS,
  LibraryBrowserShell,
  LibraryCoverCard,
  LibraryFilterSelect,
  LibraryHeader,
  LibraryRoleFieldset,
  LibraryStatusFooter,
  libraryScopeOptions,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import { getMCPLibrary, saveMCPDefinition } from "../../platform/server-functions/integrations";
import { createSettingsAction } from "../../shared/settings-action";
import { MCP_ACTIONS_CLASS, MCPDetailView } from "./detail-view";
import {
  defaultMCPContent,
  filterMCPEntries,
  type MCPDraft,
  mcpAuthOptions,
  mcpCover,
  mcpHost,
  mcpRecommendationDescription,
  mcpStateLabel,
} from "./library-state";

export function MCPLibrary(props: {
  active?: boolean | undefined;
  navigation?: JSX.Element;
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
}) {
  const [scope, setScope] = createSignal<LibraryScope>("personal");
  const [query, setQuery] = createSignal("");
  const [filtersOpen, setFiltersOpen] = createSignal(false);
  const [owner, setOwner] = createSignal<"all" | "system" | "project" | "personal">("all");
  const [workType, setWorkType] = createSignal<"all" | MCPRole>("all");
  const [selected, setSelected] = createSignal<string | undefined>();
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [draft, setDraft] = createSignal<MCPDraft | null>(null);
  const action = createSettingsAction({ fallbackError: "The MCP action failed. Try again." });

  const libraryQuery = createAsyncRead<MCPLibraryView, string | null>({
    scope: createMemo(() => (props.active === false ? undefined : (props.projectId ?? null))),
    readSource: (pid) => ({
      projectId: pid ?? SYSTEM_SCOPE_PROJECT_ID,
      scope: "sources",
      resourceId: pid ?? SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (projectId, signal) =>
      getMCPLibrary({ data: projectId ? { projectId } : undefined, ...(signal ? { signal } : {}) }),
    fallbackError: "Could not load connections.",
    shouldRefresh: () => !untrack(() => action.busy() || Boolean(action.error())),
    onSuccess: (res) => {
      const s = untrack(scope);
      if ((s === "system" && !res.canManageSystem) || (s === "project" && !res.canManageProject))
        setScope("personal");
    },
  });
  const view = libraryQuery.data;
  const mutate = createLibraryMutator(action, () => libraryQuery.reload());
  const editor = () => editorOpen() && Boolean(draft());
  const entry = createMemo(() => view()?.entries.find((i) => i.id === selected()));
  const entries = createMemo(() =>
    filterMCPEntries(view()?.entries ?? [], {
      query: query(),
      scope: scope(),
      owner: owner(),
      workType: workType(),
    }),
  );
  const scopeOptions = createMemo(() =>
    libraryScopeOptions({
      canManageProject: Boolean(view()?.canManageProject),
      canManageSystem: Boolean(view()?.canManageSystem),
      projectName: props.projectName,
      fallbackProjectLabel: t("common.project"),
      personalLabel: t("settingsOps.mcpScopePersonalLabel"),
      personalHint: t("settingsOps.mcpScopePersonalHint"),
      systemHint: t("settingsOps.mcpScopeSystemHint"),
    }),
  );
  const patchContent = (v: Partial<MCPDefinition>) =>
    setDraft((p) => (p ? { ...p, content: { ...p.content, ...v } } : p));

  async function saveDraft(e: SubmitEvent) {
    e.preventDefault();
    const cur = draft();
    if (!cur) return;
    const parsed = mcpSaveContent.safeParse(cur.content);
    if (!parsed.success)
      return void action.setError(parsed.error.issues[0]?.message ?? "Check the MCP definition");
    const libraryId = cur.entry?.id ?? crypto.randomUUID();
    await mutate(async () => {
      await saveMCPDefinition({
        data: {
          libraryId,
          revisionId: crypto.randomUUID(),
          expectedRevision: cur.entry?.current.revision ?? 0,
          scope: cur.scope,
          ...(cur.scope === "project" && cur.projectId ? { projectId: cur.projectId } : {}),
          content: parsed.data,
        },
      });
      setDraft(null);
      setEditorOpen(false);
      setSelected(libraryId);
      setScope(cur.scope);
    }, "MCP definition saved. Connect it before enabling.");
  }

  onSettled(() => {
    const ac = new AbortController();
    const onReturn = () => {
      if (
        props.active !== false &&
        entry()?.connection?.state === "authorizing" &&
        document.visibilityState === "visible" &&
        !action.busy() &&
        !libraryQuery.loading()
      )
        void libraryQuery.reload();
    };
    document.addEventListener("visibilitychange", onReturn, { signal: ac.signal });
    window.addEventListener("focus", onReturn, { signal: ac.signal });
    return () => ac.abort();
  });

  function edit(content?: MCPDefinition, item?: MCPLibraryEntry) {
    setDraft(
      (prev) =>
        prev ?? {
          content: content ?? defaultMCPContent(),
          scope: item?.scope ?? scope(),
          ...(props.projectId ? { projectId: props.projectId } : {}),
          ...(props.projectName ? { projectName: props.projectName } : {}),
          ...(item ? { entry: item } : {}),
        },
    );
    setEditorOpen(true);
  }

  return (
    <div
      class="skill-library mcp-library @container/skill-library [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:grid [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:min-w-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:gap-2 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:border-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:p-0 [&_legend]:mb-2 [&_legend]:font-medium"
      data-detail={entry() ? "true" : "false"}
    >
      <LibraryHeader
        title={t("common.mcpConnections")}
        count={
          view()
            ? formatPlural(entries().length, {
                one: "settingsOps.mcpSourcesCountOne",
                other: "settingsOps.mcpSourcesCountOther",
              })
            : ""
        }
        hidden={Boolean(entry()) || editor()}
        subtitle={t("settingsOps.mcpHeaderSubtitle")}
        actionsLabel={t("settingsOps.mcpLibraryActionsAria")}
        navigation={props.navigation}
        actions={
          <button
            type="button"
            class="workspace-action"
            data-primary="true"
            disabled={action.busy()}
            onClick={() => edit()}
          >
            {t(draft() ? "settingsOps.resumeDraft" : "settingsOps.mcpAddBtn")}
          </button>
        }
        searchLabel={t("settingsOps.mcpSearchAria")}
        searchPlaceholder={t("settingsOps.mcpSearchPlaceholder")}
        query={query()}
        onQuery={setQuery}
        filtersOpen={filtersOpen()}
        onFiltersOpen={setFiltersOpen}
        filterCount={(owner() !== "all" ? 1 : 0) + (workType() !== "all" ? 1 : 0)}
        owner={owner()}
        onOwner={setOwner}
        includePersonalOwner
        workType={workType()}
        onWorkType={setWorkType}
      />
      <LibraryStatusFooter
        statusText={libraryQuery.loading() ? t("common.loadingConnections") : action.notice()}
        errorText={libraryQuery.error() || undefined}
        actionError={action.error() || undefined}
        retryLabel={t("common.retryLoading")}
        retryDisabled={libraryQuery.loading() || action.busy()}
        onRetry={() => void libraryQuery.reload()}
      />
      <div class={LIBRARY_SCREEN_CLASS} hidden={!editor()}>
        <Show when={draft()}>
          {(cur) => (
            <form
              class="skill-editor mcp-editor grid max-w-[680px] gap-3"
              onSubmit={(e) => void saveDraft(e)}
            >
              <button
                type="button"
                class="quiet-button skill-back mb-4 inline-flex items-center justify-self-start gap-2 border-transparent bg-transparent [background-image:none] pl-0 text-river-deep shadow-none [backdrop-filter:none] [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:rotate-90"
                onClick={() => setEditorOpen(false)}
              >
                <Icon name="chevron" />
                {t("settingsOps.backToLibrary")}
              </button>
              <h3>
                {t(
                  cur().entry ? "settingsOps.mcpEditorEditTitle" : "settingsOps.mcpEditorAddTitle",
                )}
              </h3>
              <p>{t("settingsOps.mcpEditorDefaultDesc")}</p>
              {cur().scope === "project" && cur().projectId !== props.projectId && (
                <p>
                  {t("settingsOps.mcpEditorDraftWrongProject", {
                    project: cur().projectName ?? t("settingsOps.mcpEditorOriginalProject"),
                  })}
                </p>
              )}
              <label>
                {t("common.name")}
                <Input
                  required
                  maxlength={100}
                  value={cur().content.name}
                  onValueChange={(name) => patchContent({ name })}
                />
              </label>
              <label>
                {t("settingsOps.fieldWhenToUse")}
                <Textarea
                  rows={3}
                  maxlength={2000}
                  value={cur().content.description}
                  onValueChange={(description) => patchContent({ description })}
                />
              </label>
              <label>
                {t("settingsOps.mcpEditorEndpointLabel")}
                <Input
                  required
                  type="url"
                  placeholder="https://example.com/mcp"
                  value={cur().content.endpoint}
                  onValueChange={(endpoint) => patchContent({ endpoint })}
                />
              </label>
              <p class="skill-help mt-4 text-ink-muted">{t("settingsOps.mcpEditorEndpointHelp")}</p>
              <LibraryFilterSelect
                label={t("settingsOps.mcpEditorAuthLabel")}
                value={cur().content.authentication}
                options={mcpAuthOptions()}
                onChange={(v) =>
                  patchContent({ authentication: v as MCPDefinition["authentication"] })
                }
              />
              <LibraryRoleFieldset
                legend={t("settingsOps.mcpEditorAvailableFor")}
                roles={cur().content.roles}
                labelClass="mcp-checkbox flex! items-start gap-2 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center"
                onChange={(roles) => patchContent({ roles })}
              />
              <LibraryScopeField
                label={t("settingsOps.mcpEditorSaveIn")}
                value={cur().scope}
                disabled={Boolean(cur().entry)}
                canManageProject={Boolean(view()?.canManageProject)}
                canManageSystem={Boolean(view()?.canManageSystem)}
                hasProject={Boolean(cur().projectId)}
                personalLabel={t("settingsOps.skillsPersonalLibrary")}
                projectLabel={t("settingsOps.skillsScopeLibrary", {
                  scope: cur().projectName ?? t("common.project"),
                })}
                systemLabel={t("settingsOps.mcpEditorKabiroLibrary")}
                onChange={(next) => setDraft((p) => (p ? { ...p, scope: next } : p))}
              />
              <div class={MCP_ACTIONS_CLASS}>
                <button type="submit" class="primary-button" disabled={action.busy()}>
                  {t("settingsOps.mcpEditorSaveDefinition")}
                </button>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={action.busy()}
                  onClick={() => {
                    setDraft(null);
                    setEditorOpen(false);
                    action.clearError();
                  }}
                >
                  {t("settingsOps.discardDraft")}
                </button>
              </div>
            </form>
          )}
        </Show>
      </div>
      <LibraryBrowserShell
        variant="mcp"
        hidden={editor()}
        detailOpen={Boolean(entry())}
        scopeVisible={
          !entry() && (Boolean(view()?.canManageProject) || Boolean(view()?.canManageSystem))
        }
        scopeSkeleton={!entry() && !view() && Boolean(props.canManageHint)}
        scopeLabel={t("settingsOps.mcpScopeAria")}
        scopeOptions={scopeOptions()}
        scopeValue={scope()}
        projectName={props.projectName}
        onScopeChange={setScope}
        loaded={Boolean(view())}
        galleryAriaLabel={t("settingsOps.mcpGalleryAria")}
        showEmpty={Boolean(view()) && !entries().length && Boolean(query())}
        emptyTitle={t("settingsOps.mcpEmptyTitle")}
        emptyBody={t("settingsOps.mcpEmptyBody")}
        onClearFilters={() => setQuery("")}
        afterGallery={
          <section
            class="mcp-recommendations has-[>h3]:mt-6 [&>h3+.skill-gallery]:mt-4"
            aria-label={t("settingsOps.mcpRecommendationsAria")}
          >
            {entries().length > 0 && <h3>{t("settingsOps.mcpRecommendedHeading")}</h3>}
            <div class={LIBRARY_GALLERY_CLASS.mcp}>
              <For each={recommendedMCPs} keyed={(s) => s.endpoint}>
                {(s) => (
                  <LibraryCoverCard
                    variant="mcp"
                    src={mcpCover(s().provider)}
                    title={s().name}
                    subtitle={mcpHost(s().endpoint)}
                    description={mcpRecommendationDescription(s().provider, s().description)}
                    disabled={Boolean(draft())}
                    onClick={() => edit(s())}
                  />
                )}
              </For>
            </div>
          </section>
        }
        detail={
          <Show when={entry()}>
            {(item) => (
              <MCPDetailView
                item={item()}
                scope={scope()}
                choices={view()?.choices ?? []}
                projectId={props.projectId}
                projectName={props.projectName}
                busy={action.busy()}
                hasDraft={Boolean(draft())}
                mutate={mutate}
                onClose={() => setSelected(undefined)}
                onEdit={edit}
              />
            )}
          </Show>
        }
      >
        <For each={entries()} keyed={(item) => item.id}>
          {(item) => (
            <LibraryCoverCard
              variant="mcp"
              src={mcpCover(item().current.content.provider, item().coverKey)}
              title={item().current.content.name}
              subtitle={mcpHost(item().current.content.endpoint)}
              description={item().current.content.description}
              onClick={() => {
                setSelected(item().id);
                action.clearError();
              }}
              footer={
                <div class="mcp-card-meta mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                  <span
                    class="mcp-connection-state flex items-center gap-1 data-[state=ready]:text-river-deep [&_svg]:size-[14px]! [&_svg]:shrink-0"
                    data-state={item().connection?.state ?? "disconnected"}
                  >
                    <Icon name="link" />
                    {mcpStateLabel(item().connection?.state)}
                  </span>
                  <span>{localizedLibraryScope(item().scope, "personal")}</span>
                </div>
              }
            />
          )}
        </For>
      </LibraryBrowserShell>
    </div>
  );
}
