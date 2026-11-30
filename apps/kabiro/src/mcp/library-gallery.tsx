import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import {
  type MCPDefinition,
  type MCPLibraryView,
  recommendedMCPs,
} from "#conversation-domain/mcp-library";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import {
  SettingsAuthorityBadge,
  SettingsGallerySkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../ui/settings-controls";
import { WorkspaceActionBar } from "../ui/workspace-actions";
import { cover, endpointHost, type MCPEntry, type MCPScope } from "./library-shared";

function localizedMCPScope(scope: MCPScope) {
  return scope === "personal"
    ? t("settingsOps.scopePersonal")
    : scope === "project"
      ? t("settingsOps.scopeProject")
      : t("settingsOps.scopeFactory");
}

function localizedMCPState(state: string | undefined) {
  switch (state ?? "disconnected") {
    case "authorizing":
      return t("settingsOps.mcpStateAuthorizing");
    case "review":
      return t("settingsOps.mcpStateReview");
    case "ready":
      return t("settingsOps.mcpStateReady");
    case "reconnect":
      return t("settingsOps.mcpStateReconnect");
    case "revoked":
      return t("settingsOps.mcpStateRevoked");
    default:
      return t("settingsOps.mcpStateDisconnected");
  }
}

export function MCPLibraryHeader(props: {
  hidden: boolean;
  monitoringSetup: boolean;
  navigation?: JSX.Element;
  hasView: boolean;
  entryCount: number;
  busy: boolean;
  setupBlocked: boolean;
  hasDraft: boolean;
  query: string;
  owner: string;
  workType: string;
  filtersOpen: boolean;
  activeFilters: number;
  filterID: string;
  onAddButtonRef: (element: HTMLButtonElement) => void;
  onFilterRootRef: (element: HTMLDivElement) => void;
  onFilterButtonRef: (element: HTMLButtonElement) => void;
  onAdd: () => void;
  onQueryInput: (value: string) => void;
  onOwnerChange: (value: string) => void;
  onWorkTypeChange: (value: string) => void;
  onToggleFilters: () => void;
  onDismissFilters: (event: KeyboardEvent) => void;
  onClearFilters: () => void;
}) {
  return (
    <header
      class="skill-library-heading workspace-heading relative mb-3 items-center @max-[760px]/skill-library:mb-4 [&[hidden]]:hidden!"
      hidden={props.hidden}
    >
      <div class="skill-library-title workspace-heading-title flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 class="leading-[var(--leading-label)] @max-[760px]/skill-library:text-[24px]">
          {props.monitoringSetup
            ? t("settingsOps.mcpHeaderChooseSource")
            : t("settingsOps.mcpHeaderTitle")}
        </h2>
        <span class="skill-result-count text-xs tabular-nums whitespace-nowrap text-ink-muted">
          {props.hasView
            ? formatPlural(props.entryCount, {
                one: "settingsOps.mcpSourcesCountOne",
                other: "settingsOps.mcpSourcesCountOther",
              })
            : ""}
        </span>
      </div>
      <WorkspaceActionBar
        label={t("settingsOps.mcpLibraryActionsAria")}
        leading={props.monitoringSetup ? undefined : props.navigation}
      >
        <button
          ref={props.onAddButtonRef}
          type="button"
          class="workspace-action"
          data-primary="true"
          disabled={props.busy || props.setupBlocked}
          onClick={props.onAdd}
        >
          {props.hasDraft
            ? t("settingsOps.resumeDraft")
            : props.monitoringSetup
              ? t("settingsOps.mcpOtherServiceBtn")
              : t("settingsOps.mcpAddBtn")}
        </button>
      </WorkspaceActionBar>
      <Show when={!props.monitoringSetup}>
        <p class="mcp-library-subtitle workspace-heading-meta text-ink-muted">
          {t("settingsOps.mcpHeaderSubtitle")}
        </p>
      </Show>
      <div class="skill-library-tools workspace-heading-meta flex min-w-0 items-center justify-end gap-2 @max-[760px]/skill-library:grid @max-[760px]/skill-library:grid-cols-[minmax(0,1fr)_auto] @max-[760px]/skill-library:justify-stretch">
        <label class="skill-search relative w-[clamp(150px,16vw,200px)] shrink @max-[760px]/skill-library:w-full [&_svg]:pointer-events-none [&_svg]:absolute [&_svg]:top-1/2 [&_svg]:left-3 [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:-translate-y-1/2 [&_svg]:text-ink-muted">
          <Icon name="search" />
          <input
            type="search"
            class="h-[34px] min-h-[34px]! w-full pl-9 font-normal placeholder:text-ink-muted @max-[440px]/skill-library:h-[38px] @max-[440px]/skill-library:text-lg pointer-coarse:min-h-11!"
            aria-label={t("settingsOps.mcpSearchAria")}
            placeholder={t("settingsOps.mcpSearchPlaceholder")}
            value={props.query}
            onInput={(event) => props.onQueryInput(event.currentTarget.value)}
          />
        </label>
        <div class="skill-filter-control" ref={props.onFilterRootRef}>
          <button
            ref={props.onFilterButtonRef}
            type="button"
            class="workspace-action skill-filter-toggle whitespace-nowrap"
            aria-expanded={props.filtersOpen ? "true" : "false"}
            aria-controls={props.filterID}
            onKeyDown={props.onDismissFilters}
            onClick={props.onToggleFilters}
          >
            {props.activeFilters
              ? t("settingsOps.filterWithCount", { count: props.activeFilters })
              : t("settingsOps.filter")}
          </button>
          <div
            class="skill-filter-options glass-document-popover absolute top-[calc(100%+var(--space-2))] right-0 z-[var(--layer-panel)] grid w-[min(280px,100cqw)] gap-3 rounded-sm p-3 shadow-float [&[hidden]]:hidden! [&_select]:w-full"
            id={props.filterID}
            hidden={!props.filtersOpen}
          >
            <label>
              {t("settingsOps.filterOwnership")}
              <select
                value={props.owner}
                onChange={(event) => props.onOwnerChange(event.currentTarget.value)}
                onKeyDown={props.onDismissFilters}
              >
                <option value="all">{t("settingsOps.filterAllOwners")}</option>
                <Show when={!props.monitoringSetup}>
                  <option value="personal">{t("settingsOps.scopeOnlyMe")}</option>
                </Show>
                <option value="project">{t("settingsOps.scopeProject")}</option>
                <option value="system">{t("settingsOps.scopeFactory")}</option>
              </select>
            </label>
            <label>
              {t("settingsOps.filterWorkType")}
              <select
                value={props.workType}
                onChange={(event) => props.onWorkTypeChange(event.currentTarget.value)}
                onKeyDown={props.onDismissFilters}
              >
                <option value="all">{t("settingsOps.filterAllWorkTypes")}</option>
                <option value="planning">{t("settingsOps.rolePlanning")}</option>
                <option value="build">{t("settingsOps.roleBuild")}</option>
              </select>
            </label>
            <Show when={props.query || props.activeFilters}>
              <button
                type="button"
                class="quiet-button"
                onKeyDown={props.onDismissFilters}
                onClick={props.onClearFilters}
              >
                {t("settingsOps.clearFilters")}
              </button>
            </Show>
          </div>
        </div>
      </div>
    </header>
  );
}

export function MCPLibraryScopeContext(props: {
  scope: MCPScope;
  projectName: string | undefined;
  canManageProject: boolean;
  canManageSystem: boolean;
  onChangeScope: (scope: MCPScope) => void;
}) {
  const options = (): SettingsScopeOption<MCPScope>[] => {
    const items: SettingsScopeOption<MCPScope>[] = [
      {
        id: "personal",
        label: t("settingsOps.mcpScopePersonalLabel"),
        hint: t("settingsOps.mcpScopePersonalHint"),
      },
    ];
    if (props.canManageProject) {
      items.push({
        id: "project",
        label: t("settingsOps.scopeProjectNamed", {
          name: props.projectName ?? t("settingsOps.scopeProject"),
        }),
        hint: t("settingsOps.scopeProjectHint"),
      });
    }
    if (props.canManageSystem) {
      items.push({
        id: "system",
        label: t("settingsOps.scopeFactory"),
        hint: t("settingsOps.mcpScopeSystemHint"),
      });
    }
    return items;
  };
  const authority = () =>
    props.scope === "system"
      ? {
          label: t("settingsOps.authorityFactoryLabel"),
          tone: "system" as const,
          detail: t("settingsOps.authorityFactoryDetail"),
        }
      : props.scope === "project"
        ? {
            label: t("settingsOps.authorityProjectLabel"),
            tone: "project" as const,
            detail: t("settingsOps.authorityProjectDetail", {
              project: props.projectName ?? t("settingsOps.scopeThisProjectLower"),
            }),
          }
        : {
            label: t("settingsOps.authorityPersonalLabel"),
            tone: "personal" as const,
            detail: t("settingsOps.authorityPersonalDetail"),
          };

  return (
    <Show when={options().length > 1}>
      <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3 [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-center [&>label]:gap-2 [&>p]:text-ink-muted [&>p]:[overflow-wrap:anywhere]">
        <SettingsScopeTabs
          label={t("settingsOps.mcpScopeAria")}
          options={options()}
          value={props.scope}
          onChange={props.onChangeScope}
        />
        <SettingsAuthorityBadge
          label={authority().label}
          tone={authority().tone}
          detail={authority().detail}
        />
      </div>
    </Show>
  );
}

export function MCPLibraryGallery(props: {
  hidden: boolean;
  monitoringSetup: boolean;
  scope: MCPScope;
  hasView: boolean;
  proposals: MCPLibraryView["proposals"];
  entries: MCPEntry[];
  hasActiveSearchOrFilters: boolean;
  busy: boolean;
  setupBlocked: boolean;
  hasDraft: boolean;
  onGalleryRef: (element: HTMLDivElement) => void;
  onAcceptProposal: (proposalId: string) => void;
  onOpenEntry: (item: MCPEntry) => void;
  onClearFilters: () => void;
  onSelectRecommendation: (suggestion: MCPDefinition) => void;
}) {
  return (
    <div
      class="skill-gallery-scroll min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
      hidden={props.hidden}
      ref={props.onGalleryRef}
    >
      <Show when={!props.monitoringSetup && props.scope !== "personal"}>
        <section
          class="skill-proposals mb-4 border-b border-line-subtle pb-4 [&>p]:mt-2 [&>p]:text-ink-muted"
          aria-label={t("settingsOps.mcpProposalsAria")}
        >
          <h3>{t("settingsOps.mcpProposalsHeading")}</h3>
          <For each={props.proposals.filter((proposal) => proposal.target === props.scope)}>
            {(proposal) => (
              <section class="skill-proposal mt-3 grid gap-2 [&_button]:justify-self-start">
                <h4>
                  {proposal.revision.content.name} · v{proposal.revision.revision}
                </h4>
                <p>{proposal.revision.content.description}</p>
                <p class="mcp-endpoint text-ink-muted [overflow-wrap:anywhere]">
                  {proposal.revision.content.endpoint}
                </p>
                <p>{t("settingsOps.mcpProposalAcceptDesc")}</p>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.busy || props.setupBlocked}
                  onClick={() => props.onAcceptProposal(proposal.id)}
                >
                  {t("settingsOps.addToSharedLibrary")}
                </button>
              </section>
            )}
          </For>
          <Show when={!props.proposals.some((proposal) => proposal.target === props.scope)}>
            <p>{t("settingsOps.mcpProposalsEmpty")}</p>
          </Show>
        </section>
      </Show>
      <Show when={props.hasView} fallback={<SettingsGallerySkeleton variant="mcp" count={6} />}>
        <section
          class="skill-gallery mcp-gallery grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1"
          aria-label={t("settingsOps.mcpGalleryAria")}
        >
          <For each={props.entries}>
            {(item) => (
              <article
                class="skill-gallery-card mcp-gallery-card min-w-0"
                aria-label={item.revisions[0]?.content.name}
              >
                <button
                  id={`mcp-open-${item.id}`}
                  type="button"
                  class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
                  onClick={() => props.onOpenEntry(item)}
                >
                  <img
                    class="mcp-cover block aspect-[3/2] h-auto w-full rounded-sm object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
                    src={cover(item.revisions[0]?.content.provider ?? "custom", item.cover)}
                    width="768"
                    height="512"
                    alt=""
                    loading="lazy"
                  />
                  <span class="skill-tile-caption mt-2 block">
                    <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
                      {item.revisions[0]?.content.name}
                    </span>
                    <span class="mcp-service-endpoint mt-1 block text-xs text-ink-muted [overflow-wrap:anywhere]">
                      {endpointHost(item.revisions[0]?.content.endpoint)}
                    </span>
                    <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">
                      {item.revisions[0]?.content.description}
                    </span>
                  </span>
                </button>
                <div class="mcp-card-meta mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                  <span
                    class="mcp-connection-state flex items-center gap-1 data-[state=ready]:text-river-deep [&_svg]:size-[14px]! [&_svg]:shrink-0"
                    data-state={item.connection?.state ?? "disconnected"}
                  >
                    <Icon name="link" />
                    {localizedMCPState(item.connection?.state)}
                  </span>
                  <span>{localizedMCPScope(item.scope)}</span>
                </div>
              </article>
            )}
          </For>
        </section>
      </Show>
      <Show when={props.hasView && !props.entries.length && props.hasActiveSearchOrFilters}>
        <div class="skill-library-empty grid justify-items-start gap-3 py-6">
          <h3>{t("settingsOps.mcpEmptyTitle")}</h3>
          <p>{t("settingsOps.mcpEmptyBody")}</p>
          <button type="button" class="quiet-button" onClick={props.onClearFilters}>
            {t("settingsOps.clearFilters")}
          </button>
        </div>
      </Show>
      <section
        class="mcp-recommendations has-[>h3]:mt-6 [&>h3+.skill-gallery]:mt-4 [&>p]:mt-2 [&>p]:mb-4 [&>p]:max-w-[65ch] [&>p]:text-ink-muted"
        aria-label={t("settingsOps.mcpRecommendationsAria")}
      >
        <Show when={props.monitoringSetup || props.entries.length}>
          <h3>
            {props.monitoringSetup
              ? t("settingsOps.mcpConnectServiceHeading")
              : t("settingsOps.mcpRecommendedHeading")}
          </h3>
        </Show>
        <Show when={props.monitoringSetup}>
          <p>{t("settingsOps.mcpMonitoringRecommendationsDesc")}</p>
        </Show>
        <div class="skill-gallery mcp-gallery grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1">
          <For each={recommendedMCPs}>
            {(suggestion) => (
              <article class="skill-gallery-card min-w-0">
                <button
                  type="button"
                  class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
                  disabled={props.hasDraft || props.setupBlocked}
                  onClick={() => props.onSelectRecommendation(suggestion)}
                >
                  <img
                    class="mcp-cover block aspect-[3/2] h-auto w-full rounded-sm object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
                    src={cover(suggestion.provider)}
                    width="768"
                    height="512"
                    alt=""
                    loading="lazy"
                  />
                  <span class="skill-tile-caption mt-2 block">
                    <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
                      {suggestion.name}
                    </span>
                    <span class="mcp-service-endpoint mt-1 block text-xs text-ink-muted [overflow-wrap:anywhere]">
                      {endpointHost(suggestion.endpoint)}
                    </span>
                    <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">
                      {suggestion.description}
                    </span>
                  </span>
                </button>
              </article>
            )}
          </For>
        </div>
      </section>
    </div>
  );
}
