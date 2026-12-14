import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { type MCPDefinition, recommendedMCPs } from "#domain/skills-and-mcp";
import { formatPlural, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  LibraryFilterPopover,
  SettingsAuthorityBadge,
  SettingsGallerySkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import {
  cover,
  endpointHost,
  localizedMCPScope,
  localizedMCPState,
  type MCPEntry,
  type MCPMonitoringSetup,
  type MCPScope,
} from "./library-state";

export function MCPMonitoringSetupBanner(props: {
  setup: MCPMonitoringSetup | undefined;
  setupHere: boolean;
  hasView: boolean;
  canManageProject: boolean;
  busy: boolean;
  onHeadingRef: (element: HTMLHeadingElement) => void;
  onReturn: () => void;
}) {
  return (
    <Show when={props.setup}>
      {(setup) => (
        <section
          class="mcp-monitoring-setup mb-4 border-b border-line-subtle pt-0 pb-4 [&>h2]:mt-3 [&>h2]:mb-2 [&>h2]:text-2xl! [&>h2]:font-medium! [&>h2]:[overflow-wrap:anywhere] [&>p]:mb-0 [&>p]:max-w-[65ch] [&>p]:leading-[1.6]"
          aria-label={t("settingsOps.mcpMonitoringSetupAria")}
        >
          <button
            type="button"
            class="quiet-button skill-back mb-0 inline-flex items-center gap-2 border-transparent bg-transparent [background-image:none] pl-0 text-river-deep shadow-none [backdrop-filter:none] [&_svg]:size-4! [&_svg]:shrink-0 [&_svg]:rotate-90"
            disabled={props.busy}
            onClick={props.onReturn}
          >
            <Icon name="chevron" />
            {t("settingsOps.monitoringBackToInputs")}
          </button>
          <h2 tabindex="-1" ref={props.onHeadingRef}>
            {t("settingsOps.mcpMonitoringSetupTitle", { project: setup().projectName })}
          </h2>
          <p>{t("settingsOps.mcpMonitoringSetupDesc")}</p>
          <Show when={!props.setupHere}>
            <p role="alert">
              {t("settingsOps.mcpMonitoringSetupWrongProject", { project: setup().projectName })}
            </p>
          </Show>
          <Show when={props.setupHere && props.hasView && !props.canManageProject}>
            <p role="alert">{t("settingsOps.mcpMonitoringSetupNoAccess")}</p>
          </Show>
        </section>
      )}
    </Show>
  );
}

export function MCPLibraryFeedback(props: {
  readError: string;
  error: string;
  statusText: string;
  disabled: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      <Show when={props.readError}>
        <div
          class="skill-library-error mt-3 mb-3 flex flex-wrap items-center gap-3 text-danger"
          role="alert"
        >
          <span>{props.readError}</span>
          <button
            type="button"
            class="quiet-button"
            disabled={props.disabled}
            onClick={props.onRetry}
          >
            {t("common.retryLoading")}
          </button>
        </div>
      </Show>
      <Show when={props.error}>
        <p
          class="skill-library-error mt-3 mb-3 flex flex-wrap items-center gap-3 text-danger"
          role="alert"
        >
          {props.error}
        </p>
      </Show>
      <p class="skill-library-status text-ink-muted not-empty:mt-3" role="status">
        {props.statusText}
      </p>
    </>
  );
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
  onAddButtonRef: (element: HTMLButtonElement) => void;
  onAdd: () => void;
  onQueryInput: (value: string) => void;
  onOwnerChange: (value: string) => void;
  onWorkTypeChange: (value: string) => void;
  onFiltersOpenChange: (open: boolean) => void;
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
            : t("common.mcpConnections")}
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
          <Input
            type="search"
            class="h-[34px] min-h-[34px]! w-full pl-9 font-normal placeholder:text-ink-muted @max-[440px]/skill-library:h-[38px] @max-[440px]/skill-library:text-lg pointer-coarse:min-h-11!"
            aria-label={t("settingsOps.mcpSearchAria")}
            placeholder={t("settingsOps.mcpSearchPlaceholder")}
            value={props.query}
            onValueChange={props.onQueryInput}
          />
        </label>
        <LibraryFilterPopover
          open={props.filtersOpen}
          onOpenChange={props.onFiltersOpenChange}
          label={
            props.activeFilters
              ? t("settingsOps.filterWithCount", { count: props.activeFilters })
              : t("settingsOps.filter")
          }
        >
          <div class="grid gap-1">
            <span class="text-sm font-medium">{t("settingsOps.filterOwnership")}</span>
            <ChoiceSelect
              class="w-full"
              aria-label={t("settingsOps.filterOwnership")}
              value={props.owner}
              options={[
                { value: "all", label: t("settingsOps.filterAllOwners") },
                ...(!props.monitoringSetup
                  ? [{ value: "personal", label: t("settingsOps.scopeOnlyMe") }]
                  : []),
                { value: "project", label: t("common.project") },
                { value: "system", label: t("common.brandName") },
              ]}
              onChange={props.onOwnerChange}
            />
          </div>
          <div class="grid gap-1">
            <span class="text-sm font-medium">{t("settingsOps.filterWorkType")}</span>
            <ChoiceSelect
              class="w-full"
              aria-label={t("settingsOps.filterWorkType")}
              value={props.workType}
              options={[
                { value: "all", label: t("settingsOps.filterAllWorkTypes") },
                { value: "planning", label: t("common.planning") },
                { value: "build", label: t("common.build") },
              ]}
              onChange={props.onWorkTypeChange}
            />
          </div>
          <Show when={props.query || props.activeFilters}>
            <button type="button" class="quiet-button" onClick={props.onClearFilters}>
              {t("common.clearFilters")}
            </button>
          </Show>
        </LibraryFilterPopover>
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
  const options = createMemo<SettingsScopeOption<MCPScope>[]>(() => [
    {
      id: "personal",
      label: t("settingsOps.mcpScopePersonalLabel"),
      hint: t("settingsOps.mcpScopePersonalHint"),
    },
    ...(props.canManageProject
      ? [
          {
            id: "project" as const,
            label: t("common.projectNamed", { name: props.projectName ?? t("common.project") }),
            hint: t("common.projectScopeHint"),
          },
        ]
      : []),
    ...(props.canManageSystem
      ? [
          {
            id: "system" as const,
            label: t("common.brandName"),
            hint: t("settingsOps.mcpScopeSystemHint"),
          },
        ]
      : []),
  ]);
  const authority = createMemo(() => {
    if (props.scope === "system") {
      return {
        label: t("settingsOps.authorityKabiroLabel"),
        tone: "system" as const,
        detail: t("settingsOps.authorityKabiroDetail"),
      };
    }
    if (props.scope === "project") {
      return {
        label: t("settingsOps.authorityProjectLabel"),
        tone: "project" as const,
        detail: t("settingsOps.authorityProjectDetail", {
          project: props.projectName ?? t("common.thisProjectLower"),
        }),
      };
    }
    return {
      label: t("settingsOps.authorityPersonalLabel"),
      tone: "personal" as const,
      detail: t("settingsOps.authorityPersonalDetail"),
    };
  });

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

function MCPCardTile(props: {
  id?: string;
  src: string;
  name: string | undefined;
  endpoint: string | undefined;
  description: string | undefined;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      id={props.id}
      type="button"
      class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <img
        class="mcp-cover block aspect-[3/2] h-auto w-full rounded-sm object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
        src={props.src}
        width="768"
        height="512"
        alt=""
        loading="lazy"
      />
      <span class="skill-tile-caption mt-2 block">
        <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
          {props.name}
        </span>
        <span class="mcp-service-endpoint mt-1 block text-xs text-ink-muted [overflow-wrap:anywhere]">
          {endpointHost(props.endpoint)}
        </span>
        <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">
          {props.description}
        </span>
      </span>
    </button>
  );
}

const RECOMMENDED_DESC_KEYS = {
  sentry: "settingsOps.mcpRecommendedDescSentry",
  datadog: "settingsOps.mcpRecommendedDescDatadog",
} as const;

export function MCPLibraryGallery(props: {
  hidden: boolean;
  monitoringSetup: boolean;
  hasView: boolean;
  entries: MCPEntry[];
  hasActiveSearchOrFilters: boolean;
  setupBlocked: boolean;
  hasDraft: boolean;
  onGalleryRef: (element: HTMLDivElement) => void;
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
      <Show when={props.hasView} fallback={<SettingsGallerySkeleton variant="mcp" count={6} />}>
        <section
          class="skill-gallery mcp-gallery grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1"
          aria-label={t("settingsOps.mcpGalleryAria")}
        >
          <For each={props.entries} keyed={(item) => item.id}>
            {(item) => (
              <article
                class="skill-gallery-card mcp-gallery-card min-w-0"
                aria-label={item().revisions[0]?.content.name}
              >
                <MCPCardTile
                  id={`mcp-open-${item().id}`}
                  src={cover(item().revisions[0]?.content.provider ?? "custom", item().cover)}
                  name={item().revisions[0]?.content.name}
                  endpoint={item().revisions[0]?.content.endpoint}
                  description={item().revisions[0]?.content.description}
                  onClick={() => props.onOpenEntry(item())}
                />
                <div class="mcp-card-meta mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                  <span
                    class="mcp-connection-state flex items-center gap-1 data-[state=ready]:text-river-deep [&_svg]:size-[14px]! [&_svg]:shrink-0"
                    data-state={item().connection?.state ?? "disconnected"}
                  >
                    <Icon name="link" />
                    {localizedMCPState(item().connection?.state)}
                  </span>
                  <span>{localizedMCPScope(item().scope)}</span>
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
            {t("common.clearFilters")}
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
                <MCPCardTile
                  src={cover(suggestion.provider)}
                  name={suggestion.name}
                  endpoint={suggestion.endpoint}
                  description={
                    suggestion.provider in RECOMMENDED_DESC_KEYS
                      ? t(
                          RECOMMENDED_DESC_KEYS[
                            suggestion.provider as keyof typeof RECOMMENDED_DESC_KEYS
                          ],
                        )
                      : suggestion.description
                  }
                  disabled={props.hasDraft || props.setupBlocked}
                  onClick={() => props.onSelectRecommendation(suggestion)}
                />
              </article>
            )}
          </For>
        </div>
      </section>
    </div>
  );
}
