import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import {
  type MCPDefinition,
  type MCPLibraryView,
  mcpSaveContent,
  recommendedMCPs,
} from "#domain/skills-and-mcp";
import { formatPlural, t } from "../../app/i18n/client";
import { createLiveQuery, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  LIBRARY_GALLERY_CLASS,
  LIBRARY_SCREEN_CLASS,
  LIBRARY_SCROLL_CLASS,
  LibraryCoverCard,
  LibraryFilterSelect,
  LibraryGalleryGrid,
  LibraryHeader,
  LibraryRoleFieldset,
  LibraryScopeHeader,
  libraryScopeOptions,
  localizedLibraryScope,
} from "../../app/ui/library-chrome";
import { getMCPLibrary, saveMCPDefinition } from "../../platform/server-functions/integrations";
import { createSettingsAction, type SettingsAction } from "../../shared/settings-action";
import { MCPLibraryDetail } from "./library-detail";
import {
  cover,
  createMCPNavigation,
  endpointHost,
  filterMCPEntries,
  initialMCPDetailState,
  localizedMCPState,
  type MCPDraftState,
  type MCPEntry,
  type MCPMonitoringSetup,
  type MCPScope,
  openMCPDraft,
  resolvePendingMCPSave,
  syncMCPDetailAfterLoad,
} from "./library-state";

const RECOMMENDED_DESC_KEYS = {
  sentry: "settingsOps.mcpRecommendedDescSentry",
  datadog: "settingsOps.mcpRecommendedDescDatadog",
} as const;

export function MCPLibrary(props: {
  active?: boolean | undefined;
  navigation?: JSX.Element;
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
  monitoringSetup?: MCPMonitoringSetup | undefined;
  onMonitoringReturn?: ((connectionId?: string) => void) | undefined;
}) {
  const activeScope = createMemo<string | null | undefined>(() =>
    props.active === false ? undefined : (props.projectId ?? null),
  );
  const setupId = createMemo(() => props.monitoringSetup?.id);
  const nav = createMCPNavigation(setupId);
  const [draftState, setDraftState] = createSignal<MCPDraftState>(null);
  const action: SettingsAction = createSettingsAction({
    fallbackError: "The MCP action failed. Try again.",
    scope: setupId,
  });

  let lastSyncedView: MCPLibraryView | undefined;
  const libraryQuery = createLiveQuery<MCPLibraryView, string | null>({
    scope: activeScope,
    readSource: (projectId) => {
      const resourceId = projectId ?? SYSTEM_SCOPE_PROJECT_ID;
      return { projectId: resourceId, scope: "sources", resourceId };
    },
    fetch: (projectId, signal) =>
      getMCPLibrary({ data: projectId ? [projectId] : [], ...(signal ? { signal } : {}) }),
    fallbackError: "Could not load connections.",
    staleCacheKey: (projectId) => `mcp:library:${projectId ?? "system"}`,
    shouldRefresh: () => !untrack(() => action.busy() || Boolean(action.error())),
    onSuccess: (result) => {
      const selectedId = untrack(nav.selected);
      const prevEntry = lastSyncedView?.entries.find((item) => item.id === selectedId);
      const nextEntry = result.entries.find((item) => item.id === selectedId);
      lastSyncedView = result;
      setDetail((prev) => syncMCPDetailAfterLoad(prev, prevEntry, nextEntry));
      const curScope = untrack(nav.scope);
      if (
        (curScope === "system" && !result.canManageSystem) ||
        (curScope === "project" && !result.canManageProject)
      )
        nav.setScope("personal");
    },
  });
  const view = libraryQuery.data;
  lastSyncedView = untrack(view);

  const draft = () => draftState()?.draft;
  const editor = () => nav.editor() && Boolean(draft());
  const activeFilters = () => (nav.owner() !== "all" ? 1 : 0) + (nav.workType() !== "all" ? 1 : 0);
  const setupHere = () => Boolean(props.monitoringSetup?.projectId === props.projectId);
  const setupBlocked = () =>
    Boolean(props.monitoringSetup && (!setupHere() || !view()?.canManageProject));
  const draftForMonitoring = () => {
    const cur = draft();
    return cur?.scope === "project" && cur.projectId === props.monitoringSetup?.projectId;
  };
  const isMonitoringDraft = () => Boolean(props.monitoringSetup && draftForMonitoring());
  const [showConnectionSettings, setShowConnectionSettings] = createSignal(() =>
    editor()
      ? untrack(() => !props.monitoringSetup || draft()?.content.provider === "custom")
      : false,
  );
  const entry = createMemo(() => view()?.entries.find((item) => item.id === nav.selected()));
  const [detail, setDetail] = createSignal((prev?: ReturnType<typeof initialMCPDetailState>) => {
    if (!setupId())
      return initialMCPDetailState(untrack(() => entry()?.connection?.allowedTools ?? []));
    return prev ? { token: "", allowed: prev.allowed } : initialMCPDetailState();
  });
  const entries = createMemo(() =>
    filterMCPEntries(view(), {
      query: nav.query(),
      owner: nav.owner(),
      workType: nav.workType(),
      scope: nav.scope(),
      monitoringSetup: Boolean(props.monitoringSetup),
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

  let editorHeading: HTMLHeadingElement | undefined;
  let detailHeading: HTMLHeadingElement | undefined;
  let addButton: HTMLButtonElement | undefined;
  let gallery: HTMLDivElement | undefined;
  let scroll = 0;

  const mutate = async (run: () => Promise<unknown>, notice: string) =>
    (
      await action.run(
        async () => {
          await run();
          await libraryQuery.reload();
        },
        { notice },
      )
    ).ok;

  const updateDraftContent = (value: Partial<MCPDefinition>) =>
    setDraftState((prev) =>
      prev
        ? { ...prev, draft: { ...prev.draft, content: { ...prev.draft.content, ...value } } }
        : prev,
    );

  async function saveDraft(event: SubmitEvent) {
    event.preventDefault();
    const curDraft = draftState();
    if (!curDraft || setupBlocked() || (props.monitoringSetup && !draftForMonitoring())) return;
    const parsed = mcpSaveContent.safeParse(curDraft.draft.content);
    if (!parsed.success)
      return void action.setError(parsed.error.issues[0]?.message ?? "Check the MCP definition");
    const { nextState, submitted } = resolvePendingMCPSave(curDraft, parsed.data);
    setDraftState(nextState);
    const saved = await mutate(
      async () => {
        await saveMCPDefinition({ data: [submitted.input] });
        setDraftState(null);
        nav.setEditor(false);
        nav.setSelected(submitted.input.libraryId);
        nav.setScope(curDraft.draft.scope);
        setDetail((prev) => ({ ...prev, allowed: [] }));
      },
      props.monitoringSetup
        ? "Project connection saved. Connect to continue."
        : "MCP definition saved. Connect it before enabling.",
    );
    if (saved) requestAnimationFrame(() => detailHeading?.focus());
  }

  const clearFilters = () => {
    nav.setQuery("");
    nav.setOwner("all");
    nav.setWorkType("all");
  };

  onSettled(() => {
    const onReturn = () => {
      if (
        props.active !== false &&
        setupHere() &&
        entry()?.connection?.state === "authorizing" &&
        document.visibilityState === "visible" &&
        !action.busy() &&
        !libraryQuery.loading()
      )
        void libraryQuery.reload();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  });

  function open(item: MCPEntry) {
    scroll = gallery?.scrollTop ?? 0;
    nav.setFilters(false);
    nav.setSelected(item.id);
    setDetail(initialMCPDetailState(item.connection?.allowedTools ?? []));
    action.clearError();
    requestAnimationFrame(() => detailHeading?.focus({ preventScroll: true }));
  }
  function close() {
    const id = nav.selected();
    nav.setSelected(undefined);
    setDetail((prev) => ({ token: "", allowed: prev.allowed }));
    requestAnimationFrame(() => {
      gallery?.scrollTo(0, scroll);
      document.getElementById(`mcp-open-${id}`)?.focus({ preventScroll: true });
    });
  }
  function edit(content?: MCPDefinition, item?: MCPEntry) {
    if (setupBlocked()) return;
    setDraftState((prev) =>
      openMCPDraft(prev, {
        content,
        item,
        defaultScope: nav.scope(),
        monitoringSetup: Boolean(props.monitoringSetup),
        projectId: props.projectId,
        projectName: props.projectName,
      }),
    );
    nav.setEditor(true);
    requestAnimationFrame(() => editorHeading?.focus());
  }
  const draftScopeOptions = (cur: NonNullable<ReturnType<typeof draft>>) => [
    { value: "personal", label: t("settingsOps.skillsPersonalLibrary") },
    ...(view()?.canManageProject && cur.projectId
      ? [
          {
            value: "project",
            label: t("settingsOps.skillsScopeLibrary", {
              scope: cur.projectName ?? t("common.project"),
            }),
          },
        ]
      : []),
    ...(view()?.canManageSystem
      ? [{ value: "system", label: t("settingsOps.mcpEditorKabiroLibrary") }]
      : []),
  ];
  const draftHeading = (cur: NonNullable<ReturnType<typeof draft>>) =>
    isMonitoringDraft()
      ? t("settingsOps.mcpEditorSetupHeading", {
          name: cur.content.name || t("settingsOps.mcpEditorDefaultSource"),
        })
      : cur.entry
        ? t("settingsOps.mcpEditorEditTitle")
        : t("settingsOps.mcpEditorAddTitle");

  return (
    <div
      class="skill-library mcp-library @container/skill-library data-[monitoring=true]:block data-[monitoring=true]:overflow-auto data-[monitoring=true]:overscroll-contain data-[monitoring=true]:[scrollbar-color:var(--line-strong)_transparent] data-[monitoring=true]:[scrollbar-width:thin] data-[monitoring=true]:[&_.skill-gallery-scroll]:overflow-visible data-[monitoring=true]:[&_.skill-gallery-detail]:overflow-visible data-[monitoring=true]:[&_.skill-editor-screen]:overflow-visible data-[monitoring=true]:[&_.skill-library-title_h2]:text-lg data-[monitoring=true]:[&_.mcp-recommendations]:mt-5 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:grid [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:min-w-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:gap-2 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:border-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:p-0 [&_legend]:mb-2 [&_legend]:font-medium"
      data-detail={entry() ? "true" : "false"}
      data-monitoring={props.monitoringSetup ? "true" : undefined}
    >
      <Show keyed when={setupId()}>
        {(_setupId) => (
          <Show when={props.monitoringSetup}>
            {(setup) => (
              <section
                class="mcp-monitoring-setup mb-4 border-b border-line-subtle pt-0 pb-4 [&>h2]:mt-3 [&>h2]:mb-2 [&>h2]:text-2xl! [&>h2]:font-medium! [&>h2]:[overflow-wrap:anywhere] [&>p]:mb-0 [&>p]:max-w-[65ch] [&>p]:leading-[1.6]"
                aria-label={t("settingsOps.mcpMonitoringSetupAria")}
              >
                <button
                  type="button"
                  class="quiet-button skill-back mb-0 inline-flex items-center gap-2 border-transparent bg-transparent [background-image:none] pl-0 text-river-deep shadow-none [backdrop-filter:none] [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:rotate-90"
                  disabled={action.busy()}
                  onClick={() => props.onMonitoringReturn?.()}
                >
                  <Icon name="chevron" />
                  {t("settingsOps.monitoringBackToInputs")}
                </button>
                <h2
                  tabindex="-1"
                  ref={(el) => requestAnimationFrame(() => el.focus({ preventScroll: true }))}
                >
                  {t("settingsOps.mcpMonitoringSetupTitle", { project: setup().projectName })}
                </h2>
                <p>{t("settingsOps.mcpMonitoringSetupDesc")}</p>
                <Show when={!setupHere()}>
                  <p role="alert">
                    {t("settingsOps.mcpMonitoringSetupWrongProject", {
                      project: setup().projectName,
                    })}
                  </p>
                </Show>
                <Show when={setupHere() && Boolean(view()) && !view()?.canManageProject}>
                  <p role="alert">{t("settingsOps.mcpMonitoringSetupNoAccess")}</p>
                </Show>
              </section>
            )}
          </Show>
        )}
      </Show>
      <LibraryHeader
        title={
          props.monitoringSetup
            ? t("settingsOps.mcpHeaderChooseSource")
            : t("common.mcpConnections")
        }
        count={
          view()
            ? formatPlural(entries().length, {
                one: "settingsOps.mcpSourcesCountOne",
                other: "settingsOps.mcpSourcesCountOther",
              })
            : ""
        }
        hidden={Boolean(entry()) || editor()}
        subtitle={props.monitoringSetup ? undefined : t("settingsOps.mcpHeaderSubtitle")}
        actionsLabel={t("settingsOps.mcpLibraryActionsAria")}
        navigation={props.monitoringSetup ? undefined : props.navigation}
        actions={
          <button
            ref={(el) => {
              addButton = el;
            }}
            type="button"
            class="workspace-action"
            data-primary="true"
            disabled={action.busy() || setupBlocked()}
            onClick={() => edit()}
          >
            {draft()
              ? t("settingsOps.resumeDraft")
              : props.monitoringSetup
                ? t("settingsOps.mcpOtherServiceBtn")
                : t("settingsOps.mcpAddBtn")}
          </button>
        }
        searchLabel={t("settingsOps.mcpSearchAria")}
        searchPlaceholder={t("settingsOps.mcpSearchPlaceholder")}
        query={nav.query()}
        onQuery={nav.setQuery}
        filtersOpen={nav.filters()}
        onFiltersOpen={nav.setFilters}
        filterCount={activeFilters()}
        owner={nav.owner()}
        onOwner={nav.setOwner}
        includePersonalOwner={!props.monitoringSetup}
        workType={nav.workType()}
        onWorkType={nav.setWorkType}
        extraFilters={
          <Show when={nav.query() || activeFilters()}>
            <button type="button" class="quiet-button" onClick={clearFilters}>
              {t("common.clearFilters")}
            </button>
          </Show>
        }
      />
      <Show when={libraryQuery.error()}>
        <div
          class="skill-library-error mt-3 mb-3 flex flex-wrap items-center gap-3 text-danger"
          role="alert"
        >
          <span>{libraryQuery.error()}</span>
          <button
            type="button"
            class="quiet-button"
            disabled={libraryQuery.loading() || action.busy()}
            onClick={() => void libraryQuery.reload()}
          >
            {t("common.retryLoading")}
          </button>
        </div>
      </Show>
      <Show when={action.error()}>
        <p
          class="skill-library-error mt-3 mb-3 flex flex-wrap items-center gap-3 text-danger"
          role="alert"
        >
          {action.error()}
        </p>
      </Show>
      <p class="skill-library-status text-ink-muted not-empty:mt-3" role="status">
        {libraryQuery.loading() ? t("common.loadingConnections") : action.notice()}
      </p>
      <div class={LIBRARY_SCREEN_CLASS} hidden={!editor()}>
        <Show when={draft()}>
          {(current) => (
            <form
              class="skill-editor mcp-editor grid max-w-[680px] gap-3"
              onSubmit={(e) => void saveDraft(e)}
            >
              <button
                type="button"
                class="quiet-button skill-back mb-4 inline-flex items-center justify-self-start gap-2 border-transparent bg-transparent [background-image:none] pl-0 text-river-deep shadow-none [backdrop-filter:none] [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:rotate-90"
                onClick={() => {
                  nav.setEditor(false);
                  requestAnimationFrame(() => addButton?.focus());
                }}
              >
                <Icon name="chevron" />
                {t("settingsOps.backToLibrary")}
              </button>
              <h3
                tabindex="-1"
                ref={(el) => {
                  editorHeading = el;
                }}
              >
                {draftHeading(current())}
              </h3>
              <p>
                {isMonitoringDraft()
                  ? t("settingsOps.mcpEditorSetupDesc")
                  : t("settingsOps.mcpEditorDefaultDesc")}
              </p>
              <Show when={props.monitoringSetup && !draftForMonitoring()}>
                <p role="alert">{t("settingsOps.mcpEditorOtherDraftAlert")}</p>
              </Show>
              <Show when={current().scope === "project" && current().projectId !== props.projectId}>
                <p>
                  {t("settingsOps.mcpEditorDraftWrongProject", {
                    project: current().projectName ?? t("settingsOps.mcpEditorOriginalProject"),
                  })}
                </p>
              </Show>
              <label>
                {t("common.name")}
                <Input
                  required
                  maxlength={100}
                  value={current().content.name}
                  onValueChange={(name) => updateDraftContent({ name })}
                />
              </label>
              <Show when={props.monitoringSetup && current().content.provider !== "custom"}>
                <button
                  type="button"
                  class="quiet-button"
                  aria-expanded={showConnectionSettings() ? "true" : "false"}
                  onClick={() => setShowConnectionSettings((v) => !v)}
                >
                  {showConnectionSettings()
                    ? t("settingsOps.mcpEditorHideSettings")
                    : t("settingsOps.mcpEditorShowSettings")}
                </button>
              </Show>
              <div
                class="mcp-definition-settings grid gap-3 [&>:is(label,p)]:mt-3 [&>summary]:cursor-pointer [&>summary]:font-medium [&[hidden]]:hidden!"
                hidden={!showConnectionSettings()}
              >
                <label>
                  {t("settingsOps.fieldWhenToUse")}
                  <Textarea
                    rows={3}
                    maxlength={2000}
                    value={current().content.description}
                    onValueChange={(description) => updateDraftContent({ description })}
                  />
                </label>
                <label>
                  {t("settingsOps.mcpEditorEndpointLabel")}
                  <Input
                    required
                    type="url"
                    placeholder="https://example.com/mcp"
                    value={current().content.endpoint}
                    onValueChange={(endpoint) => updateDraftContent({ endpoint })}
                  />
                </label>
                <p class="skill-help mt-4 text-ink-muted">
                  {t("settingsOps.mcpEditorEndpointHelp")}
                </p>
                <LibraryFilterSelect
                  label={t("settingsOps.mcpEditorAuthLabel")}
                  value={current().content.authentication}
                  options={[
                    { value: "oauth", label: t("settingsOps.mcpEditorAuthOAuth") },
                    { value: "bearer", label: t("settingsOps.mcpReadOnlyTokenLabel") },
                    { value: "none", label: t("settingsOps.mcpEditorAuthNone") },
                  ]}
                  onChange={(value) =>
                    updateDraftContent({ authentication: value as MCPDefinition["authentication"] })
                  }
                />
              </div>
              <Show when={!props.monitoringSetup || current().entry}>
                <LibraryRoleFieldset
                  legend={t("settingsOps.mcpEditorAvailableFor")}
                  roles={current().content.roles}
                  labelClass="mcp-checkbox flex! items-start gap-2 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center"
                  onChange={(roles) => updateDraftContent({ roles })}
                />
              </Show>
              <Show
                when={!isMonitoringDraft()}
                fallback={
                  <p>
                    {t("settingsOps.mcpEditorMonitoringSharedHelp", {
                      project: current().projectName ?? t("common.thisProjectLower"),
                    })}
                  </p>
                }
              >
                <LibraryFilterSelect
                  label={t("settingsOps.mcpEditorSaveIn")}
                  value={current().scope}
                  disabled={Boolean(current().entry) || Boolean(props.monitoringSetup)}
                  options={draftScopeOptions(current())}
                  onChange={(value) =>
                    setDraftState((prev) =>
                      prev ? { ...prev, draft: { ...prev.draft, scope: value as MCPScope } } : prev,
                    )
                  }
                />
              </Show>
              <div class="mcp-actions flex flex-wrap items-center gap-3 @max-[540px]/skill-library:[&>button]:flex-auto">
                <button
                  type="submit"
                  class="primary-button"
                  disabled={
                    action.busy() ||
                    setupBlocked() ||
                    (Boolean(props.monitoringSetup) && !draftForMonitoring())
                  }
                >
                  {isMonitoringDraft()
                    ? t("common.saveConnection")
                    : t("settingsOps.mcpEditorSaveDefinition")}
                </button>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={action.busy()}
                  onClick={() => {
                    setDraftState(null);
                    nav.setEditor(false);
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
      <div
        class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
        hidden={editor()}
      >
        <LibraryScopeHeader
          visible={
            !props.monitoringSetup &&
            !entry() &&
            (Boolean(view()?.canManageProject) || Boolean(view()?.canManageSystem))
          }
          skeleton={!props.monitoringSetup && !entry() && !view() && Boolean(props.canManageHint)}
          label={t("settingsOps.mcpScopeAria")}
          options={scopeOptions()}
          value={nav.scope()}
          projectName={props.projectName}
          onChange={nav.setScope}
        />
        <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
          <div
            class={LIBRARY_SCROLL_CLASS}
            hidden={Boolean(entry())}
            ref={(el) => {
              gallery = el;
            }}
          >
            <LibraryGalleryGrid
              variant="mcp"
              loaded={Boolean(view())}
              ariaLabel={t("settingsOps.mcpGalleryAria")}
              showEmpty={
                Boolean(view()) && !entries().length && Boolean(nav.query() || activeFilters())
              }
              emptyTitle={t("settingsOps.mcpEmptyTitle")}
              emptyBody={t("settingsOps.mcpEmptyBody")}
              onClearFilters={clearFilters}
              after={
                <section
                  class="mcp-recommendations has-[>h3]:mt-6 [&>h3+.skill-gallery]:mt-4 [&>p]:mt-2 [&>p]:mb-4 [&>p]:max-w-[65ch] [&>p]:text-ink-muted"
                  aria-label={t("settingsOps.mcpRecommendationsAria")}
                >
                  <Show when={props.monitoringSetup || entries().length}>
                    <h3>
                      {props.monitoringSetup
                        ? t("settingsOps.mcpConnectServiceHeading")
                        : t("settingsOps.mcpRecommendedHeading")}
                    </h3>
                  </Show>
                  <Show when={props.monitoringSetup}>
                    <p>{t("settingsOps.mcpMonitoringRecommendationsDesc")}</p>
                  </Show>
                  <div class={LIBRARY_GALLERY_CLASS.mcp}>
                    <For each={recommendedMCPs}>
                      {(suggestion) => (
                        <LibraryCoverCard
                          variant="mcp"
                          src={cover(suggestion.provider)}
                          title={suggestion.name}
                          subtitle={endpointHost(suggestion.endpoint)}
                          description={
                            suggestion.provider in RECOMMENDED_DESC_KEYS
                              ? t(
                                  RECOMMENDED_DESC_KEYS[
                                    suggestion.provider as keyof typeof RECOMMENDED_DESC_KEYS
                                  ],
                                )
                              : suggestion.description
                          }
                          disabled={Boolean(draft()) || setupBlocked()}
                          onClick={() => edit(suggestion)}
                        />
                      )}
                    </For>
                  </div>
                </section>
              }
            >
              <For each={entries()} keyed={(item) => item.id}>
                {(item) => (
                  <LibraryCoverCard
                    variant="mcp"
                    id={`mcp-open-${item().id}`}
                    src={cover(item().current.content.provider, item().coverKey)}
                    title={item().current.content.name}
                    subtitle={endpointHost(item().current.content.endpoint)}
                    description={item().current.content.description}
                    onClick={() => open(item())}
                    footer={
                      <div class="mcp-card-meta mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                        <span
                          class="mcp-connection-state flex items-center gap-1 data-[state=ready]:text-river-deep [&_svg]:size-[14px]! [&_svg]:shrink-0"
                          data-state={item().connection?.state ?? "disconnected"}
                        >
                          <Icon name="link" />
                          {localizedMCPState(item().connection?.state)}
                        </span>
                        <span>{localizedLibraryScope(item().scope, "personal")}</span>
                      </div>
                    }
                  />
                )}
              </For>
            </LibraryGalleryGrid>
          </div>
          <Show when={entry()}>
            {(item) => (
              <MCPLibraryDetail
                item={item()}
                scope={nav.scope()}
                choices={view()?.choices ?? []}
                projectId={props.projectId}
                projectName={props.projectName}
                monitoringSetup={Boolean(props.monitoringSetup)}
                busy={action.busy()}
                setupBlocked={setupBlocked()}
                hasDraft={Boolean(draft())}
                detail={detail()}
                setDetail={setDetail}
                mutate={mutate}
                onHeadingRef={(el) => {
                  detailHeading = el;
                }}
                onClose={close}
                onEdit={edit}
                onUseForInput={(id) => props.onMonitoringReturn?.(id)}
              />
            )}
          </Show>
        </div>
      </div>
    </div>
  );
}
