import { createMemo, createSignal } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type {
  SystemComponentCatalogItem,
  SystemDeliveryArtifact,
  SystemTopologyEdge,
  SystemTopologyFinding,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { t } from "../../app/i18n/client";
import type { CardConnectionChip } from "./system-architecture-stack";
import type { SystemCanvasWorkspaceProps, SystemStudioTab } from "./system-canvas-workspace";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

function filterTopologyNodes(
  nodes: readonly SystemTopologyNode[],
  env: string,
): SystemTopologyNode[] {
  if (env === "all") return [...nodes];
  return nodes.filter(
    (node) =>
      !node.environment ||
      node.environment === env ||
      node.kind === "release" ||
      node.kind === "datastore" ||
      node.kind === "external" ||
      node.kind === "mcp" ||
      node.source === "workspace",
  );
}

function buildConnectedNodeIds(
  focusId: string | null,
  edges: readonly SystemTopologyEdge[],
): Set<string> {
  const set = new Set<string>();
  if (!focusId) return set;
  set.add(focusId);
  for (const edge of edges) {
    if (edge.from === focusId) set.add(edge.to);
    if (edge.to === focusId) set.add(edge.from);
  }
  return set;
}

function buildNodeConnectionsMap(
  nodes: readonly SystemTopologyNode[],
  edges: readonly SystemTopologyEdge[],
): Map<string, CardConnectionChip[]> {
  const labels = new Map(nodes.map((n) => [n.id, n.label]));
  const map = new Map<string, CardConnectionChip[]>();
  for (const edge of edges) {
    if (edge.kind === "ships") continue;
    const targetLabel = labels.get(edge.to);
    if (!targetLabel) continue;
    const list = map.get(edge.from) ?? [];
    const detail = edge.label && edge.label !== "inferred" ? edge.label : undefined;
    list.push({
      targetId: edge.to,
      targetLabel,
      ...(detail ? { detail } : {}),
      ...(edge.inferred ? { inferred: true } : {}),
    });
    map.set(edge.from, list);
  }
  return map;
}

function nodeToStudioFocus(node: SystemTopologyNode): StudioFocus {
  const kind: StudioFocus["kind"] =
    node.kind === "datastore" ? "datastore" : node.kind === "release" ? "release" : "service";
  const sub = [
    node.tech || node.version || "",
    node.metrics.openIncidents > 0
      ? `${node.metrics.openIncidents} err`
      : node.metrics.avgDurationMs !== null
        ? `${node.metrics.avgDurationMs} ms`
        : node.environment || "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    studio: "system",
    kind,
    id: node.id,
    label: node.label,
    ...(sub ? { subtitle: sub } : {}),
    meta: {
      health: node.health,
      source: node.source,
      ...(node.repoPath ? { repoPath: node.repoPath } : {}),
      ...(node.version ? { version: node.version } : {}),
      ...(node.environment ? { environment: node.environment } : {}),
    },
  };
}

function buildMapSystemPrompt(projectName: string, hasArchitecture: boolean): string {
  return `${hasArchitecture ? "Audit and update" : "Inspect"} the ${projectName} repository and ${hasArchitecture ? "refresh" : "author"} the \`architecture\` section in \`.kabiro/system.json\` (\`summary\`, \`components[]\` with \`id\`, \`name\`, \`kind\`, \`tier\`, \`role\`, \`tech\`, optional \`appId\`, and verified \`paths[]\`, plus \`connections[]\`). Ground every component, external API/CMS, datastore, and file path in real files in the checkout, preserve existing \`apps\` declarations, and validate with the repository's checks.`;
}

function buildAddComponentPrompt(entry: SystemComponentCatalogItem): string {
  return `Add ${entry.promptHint} to this repository. Inspect \`.kabiro/system.json\`, \`.kabiro/actor-template.json\`, and existing configuration first. Wire environment variables, local Substrate runtime support, and update \`architecture\` in \`.kabiro/system.json\` to reflect the new component and its connections, then verify with the repository's check commands.`;
}

function buildGitOpsPrompt(
  projectName: string,
  artifacts: readonly SystemDeliveryArtifact[],
  stackSummary?: string | undefined,
): string {
  const stackLine = stackSummary ? `Declared stack: ${stackSummary}. ` : "";
  const detected =
    artifacts.length > 0
      ? `Existing delivery artifacts: ${artifacts.map((a) => `${a.tool} (${a.path})`).join(", ")}.`
      : "No production delivery or CI/CD workflows are configured in this repository yet.";
  return `${stackLine}${detected} Author clean, idiomatic production packaging and CI/CD workflows for ${projectName} matching its actual stack (e.g. static/edge deployment for Astro/frontend sites, or immutable container/Helm/IaC + OIDC for server apps). Register any new delivery pipeline in \`.kabiro/system.json\`, keep credentials out of Git, and verify with checks.`;
}

export function buildInspectNodePrompt(projectName: string, node: SystemTopologyNode): string {
  const files = node.evidencePaths.length
    ? ` Verified files: ${node.evidencePaths.map((p) => `\`${p}\``).join(", ")}.`
    : node.repoPath
      ? ` Source: \`${node.repoPath}\`.`
      : "";
  const details = [
    node.tech || node.kind,
    node.version ? `v${node.version}` : "",
    node.environment ? `env: ${node.environment}` : "",
    node.metrics.openIncidents > 0 ? `${node.metrics.openIncidents} open incident(s)` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return `Inspect **${node.label}** (${details}) in ${projectName}.${files} Review its implementation, configuration, wiring, and `.concat(
    "`.kabiro/system.json` declaration, summarize concretely, and ask what changes I want to make.",
  );
}

export function buildNodeTicketDraft(
  projectName: string,
  node: SystemTopologyNode,
): { title: string; body: string } {
  const files = node.evidencePaths.length
    ? `\n\nRelevant files:\n${node.evidencePaths.map((p) => `- \`${p}\``).join("\n")}`
    : "";
  return {
    title: `System update: ${node.label}`,
    body: `Component: **${node.label}** (${node.tech || node.kind}) in ${projectName}${node.subtitle ? `\nRole: ${node.subtitle}` : ""}${files}\n\nDescribe the intended architecture or runtime change and acceptance criteria:\n- `,
  };
}

export function buildFindingTicketDraft(finding: SystemTopologyFinding): {
  title: string;
  body: string;
} {
  const files = finding.evidencePaths.length
    ? `\n\nRelevant files:\n${finding.evidencePaths.map((p) => `- \`${p}\``).join("\n")}`
    : "";
  return {
    title: finding.title,
    body: `${finding.detail}${files}\n\nProposed implementation:\n${finding.actionPrompt}`,
  };
}

function createTopologyViewMemos(input: {
  snapshot: () => SystemTopologySnapshot | null;
  envFilter: () => string;
  selectedNodeId: () => string | null;
  hoveredNodeId: () => string | null;
}) {
  const filteredNodes = createMemo(() =>
    filterTopologyNodes(input.snapshot()?.nodes ?? [], input.envFilter()),
  );
  const filteredEdges = createMemo(() => {
    const allowed = new Set(filteredNodes().map((n) => n.id));
    return (input.snapshot()?.edges ?? []).filter((e) => allowed.has(e.from) && allowed.has(e.to));
  });
  const architecturalTiers = createMemo(() => {
    const nodes = filteredNodes().filter((n) => n.kind !== "release");
    return [
      {
        id: "edge",
        label: t("desktop.systemTierEdge"),
        nodes: nodes.filter((n) => n.tier === "edge"),
      },
      {
        id: "compute",
        label: t("desktop.systemTierCompute"),
        nodes: nodes.filter((n) => n.tier === "compute"),
      },
      {
        id: "data",
        label: t("desktop.systemTierData"),
        nodes: nodes.filter((n) => n.tier === "data"),
      },
      {
        id: "delivery",
        label: t("desktop.systemTierDelivery"),
        nodes: nodes.filter((n) => n.tier === "delivery"),
      },
    ].filter((tier) => tier.nodes.length > 0);
  });
  const connectionsByNodeId = createMemo(() =>
    buildNodeConnectionsMap(filteredNodes(), filteredEdges()),
  );
  const focusNodeId = createMemo(() => input.hoveredNodeId() ?? input.selectedNodeId());
  const connectedNodeIds = createMemo(() => buildConnectedNodeIds(focusNodeId(), filteredEdges()));
  const selectedNode = createMemo<SystemTopologyNode | undefined>(() =>
    input.selectedNodeId()
      ? filteredNodes().find((n) => n.id === input.selectedNodeId())
      : undefined,
  );
  return {
    filteredNodes,
    architecturalTiers,
    connectionsByNodeId,
    focusNodeId,
    connectedNodeIds,
    selectedNode,
  };
}

export function createSystemCanvasState(props: SystemCanvasWorkspaceProps) {
  const [envFilter, setEnvFilter] = createSignal<string>("all");
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null);
  const snapshot = createMemo(() => props.sharedTopology);
  const loading = createMemo(() => Boolean(props.sharedLoading));
  const data = { snapshot, loading, refreshData: () => props.onRefresh() };
  const view = createTopologyViewMemos({
    snapshot: data.snapshot,
    envFilter,
    selectedNodeId,
    hoveredNodeId,
  });

  function openSystemChat(handoff: StudioOrchestratorHandoff) {
    props.onOpenStudioOrchestrator?.(handoff);
  }

  function runCodingOrTicket(input: {
    prompt: string;
    ticketTitle: string;
    ticketBody: string;
    focus: StudioFocus;
  }) {
    if (props.canDevelop && props.onOpenCoding) {
      props.onOpenCoding(input.prompt);
      return;
    }
    if (props.onCreateTicketDraft) {
      props.onCreateTicketDraft({ title: input.ticketTitle, body: input.ticketBody });
      return;
    }
    openSystemChat({
      focus: input.focus,
      message: `Help scope a Ticket for: ${input.ticketTitle}\n\n${input.ticketBody}`,
      autoSend: false,
    });
  }

  return {
    ...data,
    envFilter,
    setEnvFilter,
    selectedNodeId,
    setSelectedNodeId,
    setHoveredNodeId,
    view,
    openSystemChat,
    runCodingOrTicket,
    openTabOrSettings(tab: SystemStudioTab, fallbackCategory: "monitoring" | "releases") {
      if (props.onNavigateTab) props.onNavigateTab(tab);
      else props.onOpenSettings?.(fallbackCategory);
    },
    handleSelectNode(node: SystemTopologyNode) {
      const nextId = selectedNodeId() === node.id ? null : node.id;
      setSelectedNodeId(nextId);
      if (props.orchestratorOpen) {
        props.onFocusForOrchestrator?.(nextId ? nodeToStudioFocus(node) : undefined);
      }
    },
    handleMapArchitecture() {
      const hasArchitecture = Boolean(snapshot()?.architecture);
      const prompt = buildMapSystemPrompt(props.projectName, hasArchitecture);
      runCodingOrTicket({
        prompt,
        ticketTitle: hasArchitecture
          ? `Update .kabiro/system.json architecture for ${props.projectName}`
          : `Map ${props.projectName} architecture in .kabiro/system.json`,
        ticketBody: prompt,
        focus: {
          studio: "system",
          kind: "topology",
          id: "map:system-json",
          label: `${props.projectName} · .kabiro/system.json`,
        },
      });
    },
    handleAddComponent(entry: SystemComponentCatalogItem) {
      setSelectedNodeId(null);
      const prompt = buildAddComponentPrompt(entry);
      runCodingOrTicket({
        prompt,
        ticketTitle: `Add ${entry.label}`,
        ticketBody: `${entry.description}\n\n${prompt}`,
        focus: {
          studio: "system",
          kind: entry.kind === "datastore" ? "datastore" : "service",
          id: `add:${entry.id}`,
          label: entry.label,
          subtitle: "System component",
        },
      });
    },
    handleGitOps() {
      const snap = snapshot();
      const prompt = buildGitOpsPrompt(
        props.projectName,
        snap?.deliveryArtifacts ?? [],
        snap?.architecture?.summary,
      );
      runCodingOrTicket({
        prompt,
        ticketTitle: `Set up CI/CD & delivery for ${props.projectName}`,
        ticketBody: prompt,
        focus: {
          studio: "system",
          kind: "topology",
          id: "gitops:production-iac-ci",
          label: `${props.projectName} · CI/CD & Delivery`,
          subtitle: "GitOps handover",
        },
      });
    },
  };
}
