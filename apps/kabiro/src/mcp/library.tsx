import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, Show, untrack } from "solid-js";
import type { MCPDefinition, MCPLibraryView } from "#conversation-domain/mcp-library";
import { t } from "../i18n/client";
import { SettingsScopeBarSkeleton } from "../ui/settings-controls";
import { createMCPLibraryCommands } from "./library-commands";
import { MCPLibraryDetail } from "./library-detail";
import { MCPLibraryEditor } from "./library-editor";
import { MCPLibraryGallery, MCPLibraryHeader, MCPLibraryScopeContext } from "./library-gallery";
import { MCPLibraryFeedback, MCPMonitoringSetupBanner } from "./library-monitoring-banner";
import type { MCPEntry, MCPMonitoringSetup } from "./library-shared";
import * as state from "./library-state";
import { createMCPNavigation } from "./navigation";

export function MCPLibrary(props: {
  active?: boolean | undefined;
  navigation?: JSX.Element;
  projectId?: string | undefined;
  projectName?: string | undefined;
  canManageHint?: boolean | undefined;
  monitoringSetup?: MCPMonitoringSetup | undefined;
  onMonitoringReturn?: ((connectionId?: string) => void) | undefined;
}) {
  const [view, setView] = createSignal<MCPLibraryView>();
  const navigation = createMCPNavigation(() => props.monitoringSetup?.id);
  const {
    query,
    setQuery,
    owner,
    setOwner,
    workType,
    setWorkType,
    filters,
    setFilters,
    scope,
    setScope,
    selected,
    setSelected,
    setEditor,
  } = navigation;
  const [draftState, setDraftState] = createSignal(state.initialMCPDraftState());
  const [activity, setActivity] = createSignal(state.initialMCPActivity());
  const [detail, setDetail] = createSignal(state.initialMCPDetailInteraction());

  const draft = () => state.activeMCPDraft(draftState());
  const editor = () => navigation.editor() && Boolean(draft());
  const busy = () => state.isMCPBusy(activity());
  const loading = () => state.isMCPLoading(activity());
  const activeFilters = () => state.activeMCPFilterCount(owner(), workType());
  const setupHere = () => state.isMonitoringSetupHere(props.monitoringSetup, props.projectId);
  const setupBlocked = () =>
    state.isMonitoringSetupBlocked(props.monitoringSetup, props.projectId, view());
  const draftForMonitoring = () =>
    state.isMCPDraftForMonitoring(draftState(), props.monitoringSetup);
  const entry = () => view()?.entries.find((item) => item.id === selected());
  const entries = () =>
    state.filterMCPEntries(view(), {
      query: query(),
      owner: owner(),
      workType: workType(),
      scope: scope(),
      monitoringSetup: Boolean(props.monitoringSetup),
    });

  let editorHeading: HTMLHeadingElement | undefined;
  let detailHeading: HTMLHeadingElement | undefined;
  let addButton: HTMLButtonElement | undefined;
  let gallery: HTMLDivElement | undefined;
  let filterRoot: HTMLDivElement | undefined;
  let filterButton: HTMLButtonElement | undefined;
  let setupHeading: HTMLHeadingElement | undefined;
  const filterID = `mcp-filters-${crypto.randomUUID()}`;
  let scroll = 0;

  const commands = createMCPLibraryCommands({
    projectId: () => props.projectId,
    monitoringSetup: () => Boolean(props.monitoringSetup),
    setupBlocked,
    draftForMonitoring,
    view,
    setView,
    scope,
    selected,
    entry,
    activity,
    updateActivity: setActivity,
    draftState,
    detailState: detail,
    setDraftState,
    updateDetailState: setDetail,
    setEditor,
    setSelected,
    setScope,
    onFocusDetail: () => requestAnimationFrame(() => detailHeading?.focus()),
  });

  function clearFilters() {
    setQuery("");
    setOwner("all");
    setWorkType("all");
  }
  function dismissFilters(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    setFilters(false);
    filterButton?.focus();
  }

  createEffect(
    () => ({ active: props.active, projectId: props.projectId }),
    ({ active, projectId }) => {
      setActivity((prev) => ({ ...prev, readError: "" }));
      if (active !== false) void commands.load(projectId);
      return commands.invalidateLoads;
    },
  );
  createEffect(
    () => props.active,
    (active) => {
      if (active === false) return;
      const dismiss = (event: PointerEvent) => {
        if (!(event.target instanceof Node)) return;
        if (filters() && !filterRoot?.contains(event.target)) setFilters(false);
      };
      document.addEventListener("pointerdown", dismiss);
      return () => document.removeEventListener("pointerdown", dismiss);
    },
  );
  createEffect(
    () => props.monitoringSetup?.id,
    (id) => {
      setActivity((prev) => ({ ...prev, error: "", message: "" }));
      if (!id) {
        const currentAllowed = untrack(() => entry()?.connection?.allowedTools ?? []);
        setDetail((prev) => state.resetMCPDetailInteraction(prev, currentAllowed));
        return;
      }
      setDetail(state.resetMCPDetailOnMonitoringEnter);
      requestAnimationFrame(() => setupHeading?.focus({ preventScroll: true }));
    },
  );
  createEffect(
    () => ({
      active: props.active !== false && setupHere(),
      authorizing: entry()?.connection?.state === "authorizing",
      projectId: props.projectId,
    }),
    ({ active, authorizing, projectId }) => {
      if (!active || !authorizing) return;
      let refreshing = false;
      const timer = setInterval(() => {
        if (refreshing || busy() || loading() || document.visibilityState !== "visible") return;
        refreshing = true;
        void commands.load(projectId, true).finally(() => {
          refreshing = false;
        });
      }, 2_000);
      return () => clearInterval(timer);
    },
  );

  function open(item: MCPEntry) {
    scroll = gallery?.scrollTop ?? 0;
    setFilters(false);
    setSelected(item.id);
    setDetail((prev) => state.resetMCPDetailInteraction(prev, item.connection?.allowedTools ?? []));
    setActivity((prev) => ({ ...prev, error: "" }));
    requestAnimationFrame(() => detailHeading?.focus({ preventScroll: true }));
  }
  function close() {
    const id = selected();
    setSelected(undefined);
    setDetail((prev) => state.clearMCPAuthorization({ ...prev, token: "" }));
    requestAnimationFrame(() => {
      gallery?.scrollTo(0, scroll);
      document.getElementById(`mcp-open-${id}`)?.focus({ preventScroll: true });
    });
  }
  function edit(content?: MCPDefinition, item?: MCPEntry) {
    if (setupBlocked()) return;
    setDraftState((prev) =>
      state.openMCPDraft(prev, {
        content,
        item,
        defaultScope: scope(),
        monitoringSetup: Boolean(props.monitoringSetup),
        projectId: props.projectId,
        projectName: props.projectName,
      }),
    );
    setEditor(true);
    requestAnimationFrame(() => editorHeading?.focus());
  }

  return (
    <div
      class="skill-library mcp-library @container/skill-library flex h-full min-h-0 min-w-0 flex-col gap-0 bg-transparent px-[var(--settings-canvas-inline,28px)] py-6 text-sm leading-[var(--leading-body)] caret-focus max-[760px]:p-4 data-[monitoring=true]:block data-[monitoring=true]:overflow-auto data-[monitoring=true]:overscroll-contain data-[monitoring=true]:[scrollbar-color:var(--line-strong)_transparent] data-[monitoring=true]:[scrollbar-width:thin] data-[monitoring=true]:[&_.skill-gallery-scroll]:overflow-visible data-[monitoring=true]:[&_.skill-gallery-detail]:overflow-visible data-[monitoring=true]:[&_.skill-editor-screen]:overflow-visible data-[monitoring=true]:[&_.skill-library-title_h2]:text-lg data-[monitoring=true]:[&_.mcp-recommendations]:mt-5 [&_[hidden]]:hidden! [&::selection]:bg-accent-strong [&::selection]:text-ink [&_*::selection]:bg-accent-strong [&_*::selection]:text-ink [&_:is(button,input,select,summary,[tabindex])]:focus-visible:outline-2 [&_:is(button,input,select,summary,[tabindex])]:focus-visible:outline-offset-[3px] [&_:is(button,input,select,summary,[tabindex])]:focus-visible:outline-focus [&_:is(h2,h3,h4,p)]:m-0 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:tracking-[var(--tracking-tight)] [&_h3]:text-md [&_h3]:font-semibold [&_h3]:tracking-[-0.01em] [&_h4]:text-sm [&_h4]:font-semibold [&_summary]:cursor-pointer [&_summary]:font-medium [&_summary]:text-ink [&_label]:grid [&_label]:min-w-0 [&_label]:gap-1 [&_label]:font-sans [&_label]:text-sm [&_label]:font-medium [&_label]:leading-[var(--leading-body)] [&_label]:tracking-normal [&_label]:normal-case [&_:is(input,select,textarea)]:min-w-0 [&_:is(input,select,textarea)]:max-w-full [&_:is(input:not([type=checkbox]),select)]:min-h-[38px] [&_input[type=checkbox]]:w-[18px] [&_input[type=checkbox]]:min-h-[18px]! [&_input[type=checkbox]]:flex-[0_0_18px] [&_input[type=checkbox]]:accent-river-deep [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:grid [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:min-w-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:gap-2 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:border-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:p-0 [&_legend]:mb-2 [&_legend]:font-medium [&_button.quiet-button]:min-h-[34px] [&_pre]:max-h-[28rem] [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:rounded-sm [&_pre]:bg-code! [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-[var(--leading-body)] pointer-coarse:[&_:is(button.quiet-button,input:not([type=checkbox]),select)]:min-h-11 pointer-coarse:[&_.skill-action-menu>button]:min-h-11 pointer-coarse:[&_details>summary:not(.workspace-menu-trigger)]:py-[calc((var(--touch-target)-1lh)/2)]"
      data-detail={entry() ? "true" : "false"}
      data-monitoring={props.monitoringSetup ? "true" : undefined}
    >
      <MCPMonitoringSetupBanner
        setup={props.monitoringSetup}
        setupHere={setupHere()}
        hasView={Boolean(view())}
        canManageProject={Boolean(view()?.canManageProject)}
        busy={busy()}
        onHeadingRef={(element) => {
          setupHeading = element;
        }}
        onReturn={() => props.onMonitoringReturn?.()}
      />
      <MCPLibraryHeader
        hidden={Boolean(entry()) || editor()}
        monitoringSetup={Boolean(props.monitoringSetup)}
        navigation={props.navigation}
        hasView={Boolean(view())}
        entryCount={entries().length}
        busy={busy()}
        setupBlocked={setupBlocked()}
        hasDraft={Boolean(draft())}
        query={query()}
        owner={owner()}
        workType={workType()}
        filtersOpen={filters()}
        activeFilters={activeFilters()}
        filterID={filterID}
        onAddButtonRef={(element) => {
          addButton = element;
        }}
        onFilterRootRef={(element) => {
          filterRoot = element;
        }}
        onFilterButtonRef={(element) => {
          filterButton = element;
        }}
        onAdd={() => edit()}
        onQueryInput={setQuery}
        onOwnerChange={setOwner}
        onWorkTypeChange={setWorkType}
        onToggleFilters={() => setFilters((open) => !open)}
        onDismissFilters={dismissFilters}
        onClearFilters={() => {
          clearFilters();
          filterButton?.focus();
        }}
      />
      <MCPLibraryFeedback
        readError={activity().readError}
        error={activity().error}
        statusText={loading() ? t("settingsOps.mcpLoadingConnections") : activity().message}
        disabled={loading() || busy()}
        onRetry={() => void commands.load(props.projectId)}
      />
      <MCPLibraryEditor
        open={editor()}
        draft={draft()}
        monitoringSetup={Boolean(props.monitoringSetup)}
        draftForMonitoring={draftForMonitoring()}
        projectId={props.projectId}
        canManageProject={Boolean(view()?.canManageProject)}
        canManageSystem={Boolean(view()?.canManageSystem)}
        busy={busy()}
        setupBlocked={setupBlocked()}
        onBack={() => {
          setEditor(false);
          requestAnimationFrame(() => addButton?.focus());
        }}
        onHeadingRef={(element) => {
          editorHeading = element;
        }}
        onUpdateContent={(value) =>
          setDraftState((prev) => state.patchMCPDraftContent(prev, value))
        }
        onChangeScope={(nextScope) =>
          setDraftState((prev) => state.patchMCPDraftScope(prev, nextScope))
        }
        onSubmit={commands.saveDraft}
        onDiscard={() => {
          setDraftState(state.initialMCPDraftState());
          setEditor(false);
          setActivity((prev) => ({ ...prev, error: "" }));
        }}
      />
      <div
        class="skill-library-browser flex min-h-0 flex-1 flex-col gap-0 [&[hidden]]:hidden!"
        hidden={editor()}
      >
        <Show
          when={
            !props.monitoringSetup &&
            !entry() &&
            (Boolean(view()?.canManageProject) || Boolean(view()?.canManageSystem))
          }
          fallback={
            <Show when={!props.monitoringSetup && !entry() && !view() && props.canManageHint}>
              <SettingsScopeBarSkeleton />
            </Show>
          }
        >
          <MCPLibraryScopeContext
            scope={scope()}
            projectName={props.projectName}
            canManageProject={Boolean(view()?.canManageProject)}
            canManageSystem={Boolean(view()?.canManageSystem)}
            onChangeScope={setScope}
          />
        </Show>
        <div class="skill-library-layout flex min-h-0 flex-1 flex-col">
          <MCPLibraryGallery
            hidden={Boolean(entry())}
            monitoringSetup={Boolean(props.monitoringSetup)}
            scope={scope()}
            hasView={Boolean(view())}
            proposals={view()?.proposals ?? []}
            entries={entries()}
            hasActiveSearchOrFilters={Boolean(query() || owner() !== "all" || workType() !== "all")}
            busy={busy()}
            setupBlocked={setupBlocked()}
            hasDraft={Boolean(draft())}
            onGalleryRef={(element) => {
              gallery = element;
            }}
            onAcceptProposal={commands.acceptProposal}
            onOpenEntry={open}
            onClearFilters={clearFilters}
            onSelectRecommendation={(suggestion) => edit(suggestion)}
          />
          <Show when={entry()}>
            {(item) => (
              <MCPLibraryDetail
                item={item()}
                scope={scope()}
                choices={view()?.choices ?? []}
                projectId={props.projectId}
                projectName={props.projectName}
                monitoringSetup={Boolean(props.monitoringSetup)}
                busy={busy()}
                setupBlocked={setupBlocked()}
                hasDraft={Boolean(draft())}
                token={detail().token}
                allowed={detail().allowed}
                confirmed={detail().confirmed}
                authorization={state.mcpAuthorizationUrl(detail())}
                shareTarget={detail().shareTarget}
                onHeadingRef={(element) => {
                  detailHeading = element;
                }}
                onClose={close}
                onEdit={edit}
                onSaveCover={commands.saveCover}
                onTokenInput={(token) => setDetail((prev) => ({ ...prev, token }))}
                onConnect={() => void commands.connect()}
                onDisconnect={commands.disconnect}
                onRefreshStatus={commands.refreshStatus}
                onToggleTool={(toolName, checked) =>
                  setDetail((prev) => state.toggleMCPToolSelection(prev, toolName, checked))
                }
                onConfirmedChange={(confirmed) => setDetail((prev) => ({ ...prev, confirmed }))}
                onApproveTools={commands.approveTools}
                onToggleProjectGrant={commands.toggleProjectGrant}
                onUseForInput={(connectionId) => props.onMonitoringReturn?.(connectionId)}
                onChoose={(targetItem, role, nextState) =>
                  void commands.choose(targetItem, role, nextState)
                }
                onShareTargetChange={(shareTarget) =>
                  setDetail((prev) => ({ ...prev, shareTarget }))
                }
                onProposeShare={commands.proposeShare}
              />
            )}
          </Show>
        </div>
      </div>
    </div>
  );
}
