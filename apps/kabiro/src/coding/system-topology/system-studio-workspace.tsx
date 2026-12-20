import type { JSX } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  Repeat,
  Show,
  Switch,
  untrack,
} from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  type ObservedOtelService,
  SYSTEM_COMPONENT_CATALOG,
  type SystemComponentCatalogItem,
  type SystemTopologyEdge,
  type SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { formatTime, t } from "../../app/i18n/client";
import { type AsyncRead, createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  MENU_ACTIVE_ITEM_CLASS,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../../app/ui/menu";
import {
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { getProjectSystemTopology } from "../../platform/server-functions/coding";
import {
  type CardConnectionChip,
  findingDraft,
  inspectNodePrompt,
  NodeInspectorDrawer,
  nodeDraft,
  nodeToStudioFocus,
  SystemArchitectureStack,
  SystemComponentIcon,
} from "./system-panels";

const MonitoringSettings = lazy(() =>
  import("../../integrations/monitoring/settings").then((m) => ({ default: m.MonitoringSettings })),
);
const ReleaseSettings = lazy(() =>
  import("../releases/settings").then((m) => ({ default: m.ReleaseSettings })),
);

export type SystemStudioTab = "topology" | "releases" | "signals";

export type SystemStudioWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  canDevelop?: boolean | undefined;
  initialTab?: SystemStudioTab | { tab: SystemStudioTab; nonce: number } | undefined;
  active?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?:
    | ((input: { focus: StudioFocus; message?: string; autoSend?: boolean }) => void)
    | undefined;
  onOpenCoding?: ((prompt: string) => void) | undefined;
  onCreateTicketDraft?: ((input: { title: string; body: string }) => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onOpenSettings?: ((category?: "monitoring" | "releases" | "environment") => void) | undefined;
  onOpenTicket?: ((ticketID: string, projectID?: string) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
};

const TABS: ReadonlyArray<{
  id: SystemStudioTab;
  icon: IconName;
  labelKey: "desktop.systemNavTopology" | "common.releases" | "desktop.systemNavSignals";
}> = [
  { id: "topology", icon: "system", labelKey: "desktop.systemNavTopology" },
  { id: "releases", icon: "release", labelKey: "common.releases" },
  { id: "signals", icon: "signal", labelKey: "desktop.systemNavSignals" },
];
const TIERS = [
  ["edge", "desktop.systemTierEdge"],
  ["compute", "desktop.systemTierCompute"],
  ["data", "desktop.systemTierData"],
  ["delivery", "desktop.systemTierDelivery"],
] as const;

const StudioChrome = (props: {
  windowChrome?: StudioWindowChrome | undefined;
  start: JSX.Element;
  actions: JSX.Element;
}) => (
  <WindowChromeBar
    draggable={props.windowChrome?.draggable}
    onDragStart={props.windowChrome?.onDragStart}
    onContextMenu={props.windowChrome?.onContextMenu}
    start={props.start}
    actions={props.actions}
    windowControls={
      <WindowControlCluster
        hasActions
        onSwap={props.windowChrome?.onSwap}
        onClose={props.windowChrome?.onClose}
        closeLabel={props.windowChrome?.closeLabel}
      />
    }
  />
);

function SystemReleasesTab(props: {
  projectID: string;
  headerNav: JSX.Element;
  active: boolean;
  topology: SystemTopologySnapshot | null;
  onRefresh: () => Promise<void> | void;
  onOpenSignals: () => void;
  windowChrome?: StudioWindowChrome | undefined;
}) {
  const [refreshTick, setRefreshTick] = createSignal(0);
  const envGroups = createMemo(() => {
    const byEnv = new Map<string, ObservedOtelService[]>();
    for (const svc of props.topology?.observedServices ?? []) {
      const env = svc.environment || "default";
      const list = byEnv.get(env) ?? [];
      if (!list.some((s) => s.name === svc.name && s.version === svc.version)) list.push(svc);
      byEnv.set(env, list);
    }
    return [...byEnv.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([environment, services]) => ({ environment, services }));
  });

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent text-ink">
      <StudioChrome
        windowChrome={props.windowChrome}
        start={props.headerNav}
        actions={
          <button
            type="button"
            class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-3.5"
            onClick={() => {
              if (!props.projectID) return;
              setRefreshTick((n) => n + 1);
              void props.onRefresh();
            }}
          >
            <Icon name="refresh" />
            <span>{t("desktop.systemRefresh")}</span>
          </button>
        }
      />
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="grid w-full">
          <section class="grid border-b border-line-subtle">
            <div class="flex items-center justify-between bg-subpane px-6 py-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.04em] text-ink-faint">
              <span>{t("desktop.systemObservedVersionsTitle")}</span>
              <span>{t("desktop.systemEnvMatrixTitle")}</span>
            </div>
            <Show
              when={envGroups().length > 0}
              fallback={
                <div class="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle px-6 py-3 text-xs text-ink-muted">
                  <span>{t("desktop.systemObservedVersionsEmpty")}</span>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                    onClick={() => props.onOpenSignals()}
                  >
                    {t("desktop.systemConnectOtel")} →
                  </button>
                </div>
              }
            >
              <div class="divide-y divide-line-subtle border-t border-line-subtle">
                <For each={envGroups()} keyed={(g) => g.environment}>
                  {(group) => (
                    <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-3 text-xs transition-colors hover:bg-row-hover">
                      <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                        <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                          {group().environment}
                        </span>
                        <For
                          each={group().services}
                          keyed={(svc) => `${svc.name}:${svc.version ?? ""}`}
                        >
                          {(svc) => (
                            <span class="inline-flex items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2 py-0.5 font-mono text-[11px] text-ink">
                              <span
                                class={[
                                  "size-1.5 rounded-full",
                                  svc().errors > 0
                                    ? "bg-[var(--color-warning)]"
                                    : "bg-[var(--color-success)]",
                                ]}
                              />
                              <span>{svc().name}</span>
                              <Show when={svc().version}>
                                {(ver) => <span class="text-ink-muted">{ver()}</span>}
                              </Show>
                            </span>
                          )}
                        </For>
                      </div>
                      <Show when={group().services[0]?.lastSeenAt}>
                        {(at) => (
                          <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                            {formatTime(at())}
                          </span>
                        )}
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </section>
          <div class="px-6 py-4">
            <PaneBoundary>
              <ReleaseSettings
                projectID={props.projectID}
                active={props.active}
                refreshTick={refreshTick()}
              />
            </PaneBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}

function SystemCanvasWorkspace(props: {
  workspace: SystemStudioWorkspaceProps;
  headerNav: JSX.Element;
  topology: SystemTopologySnapshot | null;
  loading: boolean;
  onRefresh: () => Promise<void> | void;
  onNavigateTab: (tab: SystemStudioTab) => void;
}) {
  const [envFilter, setEnvFilter] = createSignal("all");
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null);

  const filteredNodes = createMemo(() => {
    const nodes = props.topology?.nodes ?? [];
    const env = envFilter();
    return env === "all"
      ? [...nodes]
      : nodes.filter(
          (n) =>
            !n.environment ||
            n.environment === env ||
            n.source === "workspace" ||
            ["release", "datastore", "external", "mcp"].includes(n.kind),
        );
  });
  const filteredEdges = createMemo(() => {
    const allowed = new Set(filteredNodes().map((n) => n.id));
    return (props.topology?.edges ?? []).filter((e) => allowed.has(e.from) && allowed.has(e.to));
  });
  const architecturalTiers = createMemo(() => {
    const nodes = filteredNodes().filter((n) => n.kind !== "release");
    return TIERS.map(([id, labelKey]) => ({
      id,
      label: t(labelKey),
      nodes: nodes.filter((n) => n.tier === id),
    })).filter((tier) => tier.nodes.length > 0);
  });
  const connectionsByNodeId = createMemo(() => {
    const labels = new Map(filteredNodes().map((n) => [n.id, n.label]));
    const map = new Map<string, CardConnectionChip[]>();
    for (const e of filteredEdges()) {
      const targetLabel = e.kind !== "ships" ? labels.get(e.to) : undefined;
      if (!targetLabel) continue;
      const detail = e.label && e.label !== "inferred" ? e.label : undefined;
      map.set(e.from, [
        ...(map.get(e.from) ?? []),
        {
          targetId: e.to,
          targetLabel,
          ...(detail ? { detail } : {}),
          ...(e.inferred ? { inferred: true } : {}),
        },
      ]);
    }
    return map;
  });
  const focusNodeId = () => hoveredNodeId() ?? selectedNodeId();
  const connectedNodeIds = createMemo(() => {
    const focusId = focusNodeId();
    const set = new Set<string>(focusId ? [focusId] : []);
    if (!focusId) return set;
    for (const e of filteredEdges() as readonly SystemTopologyEdge[]) {
      if (e.from === focusId) set.add(e.to);
      if (e.to === focusId) set.add(e.from);
    }
    return set;
  });
  const selectedNode = createMemo(() =>
    selectedNodeId() ? filteredNodes().find((n) => n.id === selectedNodeId()) : undefined,
  );
  const environments = () => props.topology?.environments ?? [];
  const envOptions = () => [
    { value: "all", label: t("desktop.systemEnvAll") },
    ...environments().map((env) => ({ value: env, label: env })),
  ];

  const runCodingOrTicket = (
    prompt: string,
    ticketTitle: string,
    ticketBody: string,
    focus: StudioFocus,
  ) => {
    if (props.workspace.canDevelop && props.workspace.onOpenCoding)
      return props.workspace.onOpenCoding(prompt);
    if (props.workspace.onCreateTicketDraft)
      return props.workspace.onCreateTicketDraft({ title: ticketTitle, body: ticketBody });
    props.workspace.onOpenStudioOrchestrator?.({
      focus,
      message: `Help scope a Ticket for: ${ticketTitle}\n\n${ticketBody}`,
      autoSend: false,
    });
  };

  const handleMapArchitecture = () => {
    const hasArch = Boolean(props.topology?.architecture);
    const name = props.workspace.projectName;
    const prompt = `${hasArch ? "Audit and update" : "Inspect"} the ${name} repository and ${hasArch ? "refresh" : "author"} the \`architecture\` section in \`.kabiro/system.json\` (\`summary\`, \`components[]\` with \`id\`, \`name\`, \`kind\`, \`tier\`, \`role\`, \`tech\`, optional \`appId\`, and verified \`paths[]\`, plus \`connections[]\`). Ground every component, external API/CMS, datastore, and file path in real files in the checkout, preserve existing \`apps\` declarations, and validate with the repository's checks.`;
    runCodingOrTicket(
      prompt,
      hasArch
        ? `Update .kabiro/system.json architecture for ${name}`
        : `Map ${name} architecture in .kabiro/system.json`,
      prompt,
      {
        studio: "system",
        kind: "topology",
        id: "map:system-json",
        label: `${name} · .kabiro/system.json`,
      },
    );
  };

  const handleAddComponent = (entry: SystemComponentCatalogItem) => {
    setSelectedNodeId(null);
    const prompt = `Add ${entry.promptHint} to this repository. Inspect \`.kabiro/system.json\`, \`.kabiro/actor-template.json\`, and existing configuration first. Wire environment variables, local Substrate runtime support, and update \`architecture\` in \`.kabiro/system.json\` to reflect the new component and its connections, then verify with the repository's check commands.`;
    runCodingOrTicket(prompt, `Add ${entry.label}`, `${entry.description}\n\n${prompt}`, {
      studio: "system",
      kind: entry.kind === "datastore" ? "datastore" : "service",
      id: `add:${entry.id}`,
      label: entry.label,
      subtitle: "System component",
    });
  };

  const handleGitOps = () => {
    const snap = props.topology;
    const name = props.workspace.projectName;
    const artifacts = snap?.deliveryArtifacts ?? [];
    const stackLine = snap?.architecture?.summary
      ? `Declared stack: ${snap.architecture.summary}. `
      : "";
    const detected = artifacts.length
      ? `Existing delivery artifacts: ${artifacts.map((a) => `${a.tool} (${a.path})`).join(", ")}.`
      : "No production delivery or CI/CD workflows are configured in this repository yet.";
    const prompt = `${stackLine}${detected} Author clean, idiomatic production packaging and CI/CD workflows for ${name} matching its actual stack (e.g. static/edge deployment for Astro/frontend sites, or immutable container/Helm/IaC + OIDC for server apps). Register any new delivery pipeline in \`.kabiro/system.json\`, keep credentials out of Git, and verify with checks.`;
    runCodingOrTicket(prompt, `Set up CI/CD & delivery for ${name}`, prompt, {
      studio: "system",
      kind: "topology",
      id: "gitops:production-iac-ci",
      label: `${name} · CI/CD & Delivery`,
      subtitle: "GitOps handover",
    });
  };

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <StudioChrome
        windowChrome={props.workspace.windowChrome}
        start={
          <>
            <h1 class="sr-only">{t("desktop.systemTitle")}</h1>
            {props.headerNav}
          </>
        }
        actions={
          <>
            <Show when={environments().length > 1 && !props.workspace.orchestratorOpen}>
              <Menu>
                <MenuTrigger
                  class={`${HEADER_SWITCHER_TRIGGER_CLASS} text-xs text-ink-muted hover:text-ink`}
                  title={t("desktop.systemEnvFilter")}
                >
                  <span>{envFilter() === "all" ? t("desktop.systemEnvAll") : envFilter()}</span>
                  <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                </MenuTrigger>
                <MenuContent align="end" class="w-44" aria-label={t("desktop.systemEnvFilter")}>
                  <For each={envOptions()} keyed={(o) => o.value}>
                    {(opt) => (
                      <MenuItem
                        value={opt().value}
                        class={MENU_ACTIVE_ITEM_CLASS}
                        data-selected={envFilter() === opt().value ? "true" : undefined}
                        onSelect={() => setEnvFilter(opt().value)}
                      >
                        <span class="min-w-0 flex-1 truncate">{opt().label}</span>
                        <Show when={envFilter() === opt().value}>
                          <span
                            class="ms-auto inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                            aria-hidden="true"
                          >
                            <Icon name="check" />
                          </span>
                        </Show>
                      </MenuItem>
                    )}
                  </For>
                </MenuContent>
              </Menu>
            </Show>

            <Show when={!props.topology?.architecture}>
              <Button
                type="button"
                variant="quiet"
                size="xs"
                class="h-7 min-h-7 px-2.5 py-0 text-xs text-ink-muted hover:text-ink [&_svg]:size-3.5"
                onClick={handleMapArchitecture}
              >
                <Icon name={props.workspace.canDevelop ? "ide" : "ticket"} />
                <span>{t("desktop.systemMapArchitecture")}</span>
              </Button>
            </Show>

            <Menu>
              <MenuTrigger
                aria-label={t("desktop.systemAddComponent")}
                title={t("desktop.systemAddComponent")}
                class={`${HEADER_SWITCHER_TRIGGER_CLASS} text-xs text-ink-muted hover:text-ink [&_svg]:size-3.5 ${props.workspace.orchestratorOpen ? "w-7 justify-center px-0 2xl:w-auto 2xl:px-2" : ""}`}
              >
                <Icon name="plus" />
                <span
                  class={
                    props.workspace.orchestratorOpen ? "hidden 2xl:inline" : "hidden sm:inline"
                  }
                >
                  {t("desktop.systemAddComponent")}
                </span>
              </MenuTrigger>
              <MenuContent
                align="end"
                class="w-72"
                aria-label={t("desktop.systemAddComponentTitle")}
              >
                <p class="m-0 px-2 pt-1 pb-1.5 text-[11px] leading-snug text-ink-faint">
                  {t("desktop.systemAddComponentMenuHint")}
                </p>
                <For each={SYSTEM_COMPONENT_CATALOG}>
                  {(entry) => (
                    <MenuItem
                      value={entry.id}
                      class="items-start gap-2.5"
                      onSelect={() => handleAddComponent(entry)}
                    >
                      <SystemComponentIcon
                        id={entry.id}
                        label={entry.label}
                        kind={entry.kind}
                        brandSize={14}
                        boxClass="mt-0.5 inline-grid size-5.5 flex-none place-items-center rounded-[5px] bg-code text-ink-soft [&_svg]:size-3.5"
                      />
                      <span class="grid min-w-0">
                        <strong class="truncate text-xs font-medium text-ink">{entry.label}</strong>
                        <span class="truncate text-[11px] font-normal text-ink-faint">
                          {entry.description}
                        </span>
                      </span>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>

            <Menu>
              <MenuTrigger
                class="inline-grid size-7 cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-muted transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                aria-label={t("desktop.systemMoreActions")}
              >
                <Icon name="more" />
              </MenuTrigger>
              <MenuContent align="end" class="w-56" aria-label={t("desktop.systemMoreActions")}>
                <Show when={props.topology?.architecture}>
                  <MenuItem value="update-map" onSelect={handleMapArchitecture}>
                    <Icon name={props.workspace.canDevelop ? "ide" : "ticket"} />
                    <span>{t("desktop.systemUpdateMap")}</span>
                  </MenuItem>
                </Show>
                <MenuItem value="gitops" onSelect={handleGitOps}>
                  <Icon name="release" />
                  <span>{t("desktop.systemGenerateGitOps")}</span>
                </MenuItem>
                <MenuItem
                  value="refresh"
                  disabled={props.loading}
                  onSelect={() => void props.onRefresh()}
                >
                  <Icon name="refresh" />
                  <span>{t("desktop.systemRefresh")}</span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </>
        }
      />

      <div
        class={`grid min-h-0 flex-1 ${
          selectedNode()
            ? props.workspace.orchestratorOpen
              ? "grid-cols-1 2xl:grid-cols-[minmax(0,1fr)_340px]"
              : "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_356px]"
            : "grid-cols-1"
        }`}
      >
        <div class="min-h-0 overflow-y-auto">
          <Show
            when={props.loading && !props.topology}
            fallback={
              <Show
                when={
                  architecturalTiers().length > 0 ||
                  (props.topology?.deliveryArtifacts.length ?? 0) > 0 ||
                  (props.topology?.runtime.apps.length ?? 0) > 0 ||
                  (props.topology?.runtime.containers.length ?? 0) > 0
                }
                fallback={
                  <div class="mx-auto flex h-full max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
                    <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
                    <div class="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={handleMapArchitecture}
                      >
                        <Icon name={props.workspace.canDevelop ? "ide" : "ticket"} />
                        <span>{t("desktop.systemMapArchitecture")}</span>
                      </Button>
                      <Button type="button" variant="quiet" size="sm" onClick={handleGitOps}>
                        <Icon name="release" />
                        <span>{t("desktop.systemGenerateGitOps")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="quiet"
                        size="sm"
                        onClick={() => props.onNavigateTab("signals")}
                      >
                        <Icon name="signal" />
                        <span>{t("desktop.systemConnectOtel")}</span>
                      </Button>
                    </div>
                  </div>
                }
              >
                <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
                  <SystemArchitectureStack
                    projectName={props.workspace.projectName}
                    canDevelop={Boolean(props.workspace.canDevelop)}
                    snapshot={props.topology}
                    tiers={architecturalTiers()}
                    selection={{
                      selectedNodeId: selectedNodeId(),
                      focusNodeId: focusNodeId(),
                      connectedNodeIds: connectedNodeIds(),
                      connectionsByNodeId: connectionsByNodeId(),
                    }}
                    actions={{
                      onHoverNode: setHoveredNodeId,
                      onSelectNode: (node) => {
                        const nextId = selectedNodeId() === node.id ? null : node.id;
                        setSelectedNodeId(nextId);
                        if (props.workspace.orchestratorOpen)
                          props.workspace.onFocusForOrchestrator?.(
                            nextId ? nodeToStudioFocus(node) : undefined,
                          );
                      },
                      onMapSystem: handleMapArchitecture,
                      onDraftFinding: props.workspace.onCreateTicketDraft
                        ? (f) => props.workspace.onCreateTicketDraft?.(findingDraft(f))
                        : undefined,
                      onOpenIDE: props.workspace.onOpenIDE,
                      onOpenSignals: () => props.onNavigateTab("signals"),
                      onOpenEnvironments: () => props.workspace.onOpenSettings?.("environment"),
                      onFixFinding: (f) => {
                        const draft = findingDraft(f);
                        runCodingOrTicket(f.actionPrompt, draft.title, draft.body, {
                          studio: "system",
                          kind: "topology",
                          id: `finding:${f.id}`,
                          label: f.title,
                        });
                      },
                    }}
                  />
                </div>
              </Show>
            }
          >
            <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
              <Repeat count={3}>
                {() => (
                  <div class="grid gap-3 border-t border-line-subtle pt-4 first:border-t-0 first:pt-0">
                    <div class="h-3 w-32 animate-pulse rounded-xs bg-code" />
                    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      <div class="h-20 animate-pulse rounded-sm bg-code/70" />
                      <div class="h-20 animate-pulse rounded-sm bg-code/55" />
                    </div>
                  </div>
                )}
              </Repeat>
            </div>
          </Show>
        </div>

        <Show when={selectedNode()}>
          {(node) => (
            <NodeInspectorDrawer
              node={node()}
              onClose={() => setSelectedNodeId(null)}
              onOpenIDE={props.workspace.onOpenIDE}
              onOpenReleases={() => props.onNavigateTab("releases")}
              onOpenTicket={(tid) => props.workspace.onOpenTicket?.(tid, props.workspace.projectID)}
              onEditInCoding={
                props.workspace.canDevelop && props.workspace.onOpenCoding
                  ? () =>
                      props.workspace.onOpenCoding?.(
                        inspectNodePrompt(props.workspace.projectName, node()),
                      )
                  : undefined
              }
              onDraftTicket={
                props.workspace.onCreateTicketDraft
                  ? () =>
                      props.workspace.onCreateTicketDraft?.(
                        nodeDraft(props.workspace.projectName, node()),
                      )
                  : undefined
              }
            />
          )}
        </Show>
      </div>
    </div>
  );
}

export function SystemStudioWorkspace(props: SystemStudioWorkspaceProps) {
  const [activeTab, setActiveTab] = createSignal<SystemStudioTab>((prev = "topology") => {
    const incoming = props.initialTab;
    return !incoming ? prev : typeof incoming === "string" ? incoming : incoming.tab;
  });
  const isActive = () =>
    Boolean(props.projectID && props.active !== false && activeTab() === "topology");

  const studioQuery: AsyncRead<SystemTopologySnapshot | null> =
    createAsyncRead<SystemTopologySnapshot | null>({
      scope: () => (isActive() ? props.projectID : undefined),
      readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
      preloadKey: (projectId) => `system-studio:${projectId}`,
      shouldRefresh: isActive,
      fetch: async (projectID, signal): Promise<SystemTopologySnapshot | null> => {
        const topo = await getProjectSystemTopology({
          data: { projectId: projectID, options: { includeRepo: true } },
          ...(signal ? { signal } : {}),
        }).catch(() => null);
        const previous = untrack(studioQuery.data);
        return topo ?? (previous?.projectId === projectID ? previous : null);
      },
      fallbackError: "",
    });

  const refresh = () => studioQuery.reload();
  const topology = () => studioQuery.data() ?? null;
  const loading = () => studioQuery.loading() || (isActive() && studioQuery.data() === undefined);

  const tabBadge = (id: SystemStudioTab) => {
    const openIncidents = topology()?.summary.openIncidents ?? 0;
    const releases = topology()?.releases.length ?? 0;
    if (id === "signals" && openIncidents > 0) return { count: openIncidents, danger: true };
    if (id === "releases" && releases > 0) return { count: releases, danger: false };
    return null;
  };

  const renderTabBar = () => (
    <div class="flex min-w-0 items-center gap-2">
      <span class="inline-flex flex-none items-center gap-1.5">
        <span
          class="desktop-pane-icon inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
          aria-hidden="true"
        >
          <Icon name="system" />
        </span>
        <strong class="hidden text-sm font-semibold text-ink sm:inline">
          {t("common.system")}
        </strong>
      </span>
      <span class="hidden h-3.5 w-px flex-none bg-line-subtle sm:inline-block" aria-hidden="true" />
      <nav
        aria-label={t("desktop.systemNavAria")}
        class={[
          "flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]",
          props.orchestratorOpen ? "gap-3.5" : "gap-4",
        ]}
      >
        <For each={TABS}>
          {(tab) => {
            const active = () => activeTab() === tab.id;
            return (
              <button
                type="button"
                aria-current={active() ? "page" : undefined}
                data-active={active() ? "true" : "false"}
                class={WINDOW_HEADER_TAB_CLASS}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon name={tab.icon} weight={active() ? "duotone" : "regular"} />
                <span>{t(tab.labelKey)}</span>
                <Show when={tabBadge(tab.id)}>
                  {(b) => (
                    <span
                      class={[
                        "font-mono text-[10.5px] tabular-nums",
                        b().danger ? "font-semibold text-danger" : "text-ink-faint",
                      ]}
                    >
                      {b().count}
                    </span>
                  )}
                </Show>
                <Show when={active()}>
                  <span class={WINDOW_HEADER_TAB_INDICATOR_CLASS} />
                </Show>
              </button>
            );
          }}
        </For>
      </nav>
    </div>
  );

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <Switch>
        <Match when={activeTab() === "topology"}>
          <SystemCanvasWorkspace
            workspace={props}
            headerNav={renderTabBar()}
            topology={topology()}
            loading={loading()}
            onRefresh={refresh}
            onNavigateTab={setActiveTab}
          />
        </Match>
        <Match when={activeTab() === "releases"}>
          <SystemReleasesTab
            projectID={props.projectID}
            headerNav={renderTabBar()}
            active={props.active !== false}
            topology={topology()}
            onRefresh={refresh}
            onOpenSignals={() => setActiveTab("signals")}
            windowChrome={props.windowChrome}
          />
        </Match>
        <Match when={activeTab() === "signals"}>
          <PaneBoundary>
            <MonitoringSettings
              active={props.active !== false}
              embedded
              headerNav={renderTabBar()}
              windowChrome={props.windowChrome}
              project={{ id: props.projectID, name: props.projectName }}
              onOpenTicket={(tid, pid) => props.onOpenTicket?.(tid, pid)}
              onFixIncident={
                props.onOpenStudioOrchestrator
                  ? (item, hookName) =>
                      props.onOpenStudioOrchestrator?.({
                        focus: {
                          studio: "system",
                          kind: "incident",
                          id: item.id,
                          label: hookName,
                          subtitle: item.state,
                          meta: { incidentId: item.id, title: item.title.slice(0, 200) },
                        },
                        message: `Investigate and help fix "${item.title}" from ${hookName}.`,
                        autoSend: true,
                      })
                  : undefined
              }
            />
          </PaneBoundary>
        </Match>
      </Switch>
    </div>
  );
}
