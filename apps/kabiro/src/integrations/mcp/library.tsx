import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import type { MCPDefinition, MCPLibraryView } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import {
  createChangeEffect,
  createLiveQuery,
  SYSTEM_SCOPE_PROJECT_ID,
} from "../../app/realtime/reads";
import { SettingsScopeBarSkeleton } from "../../app/ui/settings-controls";
import { getMCPLibrary } from "../../platform/server-functions/mcp";
import { serverCall } from "../../platform/server-functions/result";
import { createMCPLibraryCommands } from "./library-commands";
import { MCPLibraryDetail } from "./library-detail";
import { MCPLibraryEditor } from "./library-editor";
import {
  MCPLibraryFeedback,
  MCPLibraryGallery,
  MCPLibraryHeader,
  MCPLibraryScopeContext,
  MCPMonitoringSetupBanner,
} from "./library-gallery";
import * as state from "./library-state";
import { createMCPNavigation, type MCPEntry, type MCPMonitoringSetup } from "./library-state";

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

  let lastSyncedView: MCPLibraryView | undefined;
  function syncLoadedView(result: MCPLibraryView) {
    const selectedId = untrack(selected);
    const previousEntry = lastSyncedView?.entries.find((item) => item.id === selectedId);
    const nextEntry = result.entries.find((item) => item.id === selectedId);
    lastSyncedView = result;
    setDetail((prev) => state.syncMCPDetailAfterLoad(prev, previousEntry, nextEntry));
    const currentScope = untrack(scope);
    if (
      (currentScope === "system" && !result.canManageSystem) ||
      (currentScope === "project" && !result.canManageProject)
    ) {
      setScope("personal");
    }
  }

  // SSE reactivity + bounded stale-while-revalidate cache so revisiting MCP paints immediately.
  const libraryQuery = createLiveQuery<MCPLibraryView, string | null>({
    scope: activeScope,
    readSource: (projectId) => {
      const resourceId = projectId ?? SYSTEM_SCOPE_PROJECT_ID;
      return { projectId: resourceId, scope: "sources", resourceId };
    },
    fetch: (projectId, signal) =>
      serverCall(
        projectId
          ? getMCPLibrary({ data: [projectId], ...(signal ? { signal } : {}) })
          : getMCPLibrary({ data: [], ...(signal ? { signal } : {}) }),
      ),
    fallbackError: "Could not load connections.",
    staleCacheKey: (projectId) => `mcp:library:${projectId ?? "system"}`,
    shouldRefresh: () => !untrack(() => state.isMCPBusy(activity()) || Boolean(activity().error)),
    onSuccess: (value) => {
      setActivity((prev) => (prev.readError ? { ...prev, readError: "" } : prev));
      syncLoadedView(value);
    },
  });
  const view = libraryQuery.data;
  lastSyncedView = untrack(view);

  const draft = () => state.activeMCPDraft(draftState());
  const editor = () => navigation.editor() && Boolean(draft());
  const busy = () => state.isMCPBusy(activity());
  const loading = () => libraryQuery.loading() || state.isMCPLoading(activity());
  const readError = () => activity().readError || libraryQuery.error();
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
  let setupHeading: HTMLHeadingElement | undefined;
  let scroll = 0;

  const commands = createMCPLibraryCommands({
    projectId: () => props.projectId,
    monitoringSetup: () => Boolean(props.monitoringSetup),
    setupBlocked,
    draftForMonitoring,
    view,
    setView: (next) => {
      lastSyncedView = next;
      libraryQuery.mutate(next);
    },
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

  createChangeEffect(
    () => ({ active: props.active, projectId: props.projectId }),
    () => {
      setActivity((prev) => (prev.readError ? { ...prev, readError: "" } : prev));
      return commands.invalidateLoads;
    },
  );
  createChangeEffect(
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
    () =>
      `${props.active !== false && setupHere() ? "1" : "0"}:${entry()?.connection?.state === "authorizing" ? "1" : "0"}:${props.projectId ?? ""}`,
    () => {
      if (props.active === false || !setupHere() || entry()?.connection?.state !== "authorizing")
        return;
      const onReturn = () => {
        if (document.visibilityState === "visible" && !busy() && !loading()) {
          void libraryQuery.reload();
        }
      };
      document.addEventListener("visibilitychange", onReturn);
      window.addEventListener("focus", onReturn);
      return () => {
        document.removeEventListener("visibilitychange", onReturn);
        window.removeEventListener("focus", onReturn);
      };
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
      class="skill-library mcp-library @container/skill-library data-[monitoring=true]:block data-[monitoring=true]:overflow-auto data-[monitoring=true]:overscroll-contain data-[monitoring=true]:[scrollbar-color:var(--line-strong)_transparent] data-[monitoring=true]:[scrollbar-width:thin] data-[monitoring=true]:[&_.skill-gallery-scroll]:overflow-visible data-[monitoring=true]:[&_.skill-gallery-detail]:overflow-visible data-[monitoring=true]:[&_.skill-editor-screen]:overflow-visible data-[monitoring=true]:[&_.skill-library-title_h2]:text-lg data-[monitoring=true]:[&_.mcp-recommendations]:mt-5 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:grid [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:min-w-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:gap-2 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:border-0 [&_fieldset:not(.workspace-action-bar):not(.settings-segmented)]:p-0 [&_legend]:mb-2 [&_legend]:font-medium"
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
        onAddButtonRef={(element) => {
          addButton = element;
        }}
        onAdd={() => edit()}
        onQueryInput={setQuery}
        onOwnerChange={setOwner}
        onWorkTypeChange={setWorkType}
        onFiltersOpenChange={setFilters}
        onClearFilters={clearFilters}
      />
      <MCPLibraryFeedback
        readError={readError()}
        error={activity().error}
        statusText={loading() ? t("settingsOps.mcpLoadingConnections") : activity().message}
        disabled={loading() || busy()}
        onRetry={() => {
          setActivity((prev) => ({ ...prev, readError: "" }));
          void libraryQuery.reload();
        }}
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
            hasView={Boolean(view())}
            entries={entries()}
            hasActiveSearchOrFilters={Boolean(query() || owner() !== "all" || workType() !== "all")}
            setupBlocked={setupBlocked()}
            hasDraft={Boolean(draft())}
            onGalleryRef={(element) => {
              gallery = element;
            }}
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
              />
            )}
          </Show>
        </div>
      </div>
    </div>
  );
}
