import type { StudioFocus } from "#domain/conversation";
import type {
  ObservedOtelService,
  SystemComponentCatalogItem,
  SystemNodeHealth,
  SystemNodeKind,
  SystemRuntimeSummary,
  SystemTopologyEdge,
  SystemTopologyFinding,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { IconName } from "../../app/ui/icon";

export type SystemStudioTab = "topology" | "releases" | "signals";
export type CardConnectionChip = {
  targetId: string;
  targetLabel: string;
  detail?: string | undefined;
  inferred?: boolean | undefined;
};

export const TABS: ReadonlyArray<{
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

export const KIND_META: Record<SystemNodeKind, readonly [IconName, TranslationKey]> = {
  app: ["preview", "desktop.systemKindApp"],
  service: ["ide", "desktop.systemKindService"],
  worker: ["epic", "desktop.systemKindWorker"],
  datastore: ["knowledge", "desktop.systemKindDatastore"],
  external: ["link", "desktop.systemKindExternal"],
  pipeline: ["release", "desktop.systemKindPipeline"],
  mcp: ["link", "desktop.systemKindMcp"],
  release: ["check", "desktop.systemKindRelease"],
};

export const HEALTH_META: Record<SystemNodeHealth, readonly [string, TranslationKey]> = {
  healthy: ["bg-[var(--color-success)]", "desktop.systemHealthHealthy"],
  error: ["bg-[var(--color-danger)]", "desktop.systemHealthError"],
  degraded: ["bg-[var(--color-warning)]", "desktop.systemHealthDegraded"],
  unknown: ["bg-ink-faint", "desktop.systemHealthObserved"],
};

export const STAGING_META: Record<
  SystemRuntimeSummary["stagingState"],
  readonly [string, TranslationKey]
> = {
  ready: ["bg-[var(--color-success)]", "desktop.systemStagingReady"],
  starting: ["bg-[var(--color-warning)]", "desktop.systemStagingStarting"],
  paused: ["bg-ink-muted", "desktop.systemStagingPaused"],
  failed: ["bg-[var(--color-danger)]", "desktop.systemStagingFailed"],
  stopped: ["bg-ink-faint", "desktop.systemStagingStopped"],
  none: ["bg-ink-faint/60", "desktop.systemStagingNone"],
};

export const detectInfraBrand = (id: string, label: string): "postgres" | "redis" | null => {
  const hay = `${id} ${label}`.toLowerCase();
  return hay.includes("postgres")
    ? "postgres"
    : hay.includes("redis") || hay.includes("valkey")
      ? "redis"
      : null;
};

export const formatMs = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;

const fileList = (paths: readonly string[]) =>
  paths.length ? `\n\nRelevant files:\n${paths.map((p) => `- \`${p}\``).join("\n")}` : "";

export const findingDraft = (f: SystemTopologyFinding) => ({
  title: f.title,
  body: `${f.detail}${fileList(f.evidencePaths)}\n\nProposed implementation:\n${f.actionPrompt}`,
});

export const nodeDraft = (projectName: string, n: SystemTopologyNode) => ({
  title: `System update: ${n.label}`,
  body: `Component: **${n.label}** (${n.tech || n.kind}) in ${projectName}${n.subtitle ? `\nRole: ${n.subtitle}` : ""}${fileList(n.evidencePaths)}\n\nDescribe the intended architecture or runtime change and acceptance criteria:\n- `,
});

export const inspectNodePrompt = (projectName: string, n: SystemTopologyNode) => {
  const files = n.evidencePaths.length
    ? ` Verified files: ${n.evidencePaths.map((p) => `\`${p}\``).join(", ")}.`
    : n.repoPath
      ? ` Source: \`${n.repoPath}\`.`
      : "";
  const details = [
    n.tech || n.kind,
    n.version && `v${n.version}`,
    n.environment && `env: ${n.environment}`,
    n.metrics.openIncidents > 0 && `${n.metrics.openIncidents} open incident(s)`,
  ]
    .filter(Boolean)
    .join(", ");
  return `Inspect **${n.label}** (${details}) in ${projectName}.${files} Review its implementation, configuration, wiring, and \`.kabiro/system.json\` declaration, summarize concretely, and ask what changes I want to make.`;
};

export const nodeToStudioFocus = (node: SystemTopologyNode): StudioFocus => {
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
    kind: node.kind === "datastore" ? "datastore" : node.kind === "release" ? "release" : "service",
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
};

export const mapArchitectureRequest = (name: string, hasArch: boolean) => {
  const prompt = `${hasArch ? "Audit and update" : "Inspect"} the ${name} repository and ${hasArch ? "refresh" : "author"} the \`architecture\` section in \`.kabiro/system.json\` (\`summary\`, \`components[]\` with \`id\`, \`name\`, \`kind\`, \`tier\`, \`role\`, \`tech\`, optional \`appId\`, and verified \`paths[]\`, plus \`connections[]\`). Ground every component, external API/CMS, datastore, and file path in real files in the checkout, preserve existing \`apps\` declarations, and validate with the repository's checks.`;
  return {
    prompt,
    title: hasArch
      ? `Update .kabiro/system.json architecture for ${name}`
      : `Map ${name} architecture in .kabiro/system.json`,
    body: prompt,
    focus: {
      studio: "system" as const,
      kind: "topology" as const,
      id: "map:system-json",
      label: `${name} · .kabiro/system.json`,
    },
  };
};

export const addComponentRequest = (entry: SystemComponentCatalogItem) => {
  const prompt = `Add ${entry.promptHint} to this repository. Inspect \`.kabiro/system.json\`, \`.kabiro/actor-template.json\`, and existing configuration first. Wire environment variables, local Substrate runtime support, and update \`architecture\` in \`.kabiro/system.json\` to reflect the new component and its connections, then verify with the repository's check commands.`;
  return {
    prompt,
    title: `Add ${entry.label}`,
    body: `${entry.description}\n\n${prompt}`,
    focus: {
      studio: "system" as const,
      kind: entry.kind === "datastore" ? ("datastore" as const) : ("service" as const),
      id: `add:${entry.id}`,
      label: entry.label,
      subtitle: "System component",
    },
  };
};

export const gitOpsRequest = (name: string, snap: SystemTopologySnapshot | null) => {
  const artifacts = snap?.deliveryArtifacts ?? [];
  const stackLine = snap?.architecture?.summary
    ? `Declared stack: ${snap.architecture.summary}. `
    : "";
  const detected = artifacts.length
    ? `Existing delivery artifacts: ${artifacts.map((a) => `${a.tool} (${a.path})`).join(", ")}.`
    : "No production delivery or CI/CD workflows are configured in this repository yet.";
  const prompt = `${stackLine}${detected} Author clean, idiomatic production packaging and CI/CD workflows for ${name} matching its actual stack (e.g. static/edge deployment for Astro/frontend sites, or immutable container/Helm/IaC + OIDC for server apps). Register any new delivery pipeline in \`.kabiro/system.json\`, keep credentials out of Git, and verify with checks.`;
  return {
    prompt,
    title: `Set up CI/CD & delivery for ${name}`,
    body: prompt,
    focus: {
      studio: "system" as const,
      kind: "topology" as const,
      id: "gitops:production-iac-ci",
      label: `${name} · CI/CD & Delivery`,
      subtitle: "GitOps handover",
    },
  };
};

export function groupObservedServices(services: readonly ObservedOtelService[]) {
  const byEnv = new Map<string, ObservedOtelService[]>();
  for (const svc of services) {
    const env = svc.environment || "default";
    const list = byEnv.get(env) ?? [];
    if (!list.some((s) => s.name === svc.name && s.version === svc.version)) list.push(svc);
    byEnv.set(env, list);
  }
  return [...byEnv.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([environment, list]) => ({ environment, services: list }));
}

export function groupDeliveryArtifacts(artifacts: readonly { tool: string; path: string }[]) {
  const grouped = new Map<string, string[]>();
  for (const art of artifacts) grouped.set(art.tool, [...(grouped.get(art.tool) ?? []), art.path]);
  return [...grouped.entries()].map(([tool, paths]) => ({ tool, path: paths.join(", ") }));
}

export function deriveTopologyGraph(
  topology: SystemTopologySnapshot | null,
  env: string,
  focusNodeId: string | null,
) {
  const rawNodes = topology?.nodes ?? [];
  const nodes =
    env === "all"
      ? [...rawNodes]
      : rawNodes.filter(
          (n) =>
            !n.environment ||
            n.environment === env ||
            n.source === "workspace" ||
            ["release", "datastore", "external", "mcp"].includes(n.kind),
        );
  const allowed = new Set(nodes.map((n) => n.id));
  const edges = (topology?.edges ?? []).filter((e) => allowed.has(e.from) && allowed.has(e.to));
  const archNodes = nodes.filter((n) => n.kind !== "release");
  const tiers = TIERS.map(([id, key]) => ({
    id,
    label: t(key),
    nodes: archNodes.filter((n) => n.tier === id),
  })).filter((tier) => tier.nodes.length > 0);

  const labels = new Map(nodes.map((n) => [n.id, n.label]));
  const connectionsByNodeId = new Map<string, CardConnectionChip[]>();
  const connectedNodeIds = new Set<string>(focusNodeId ? [focusNodeId] : []);
  for (const e of edges as readonly SystemTopologyEdge[]) {
    if (focusNodeId && e.from === focusNodeId) connectedNodeIds.add(e.to);
    if (focusNodeId && e.to === focusNodeId) connectedNodeIds.add(e.from);
    const targetLabel = e.kind !== "ships" ? labels.get(e.to) : undefined;
    if (!targetLabel) continue;
    const detail = e.label && e.label !== "inferred" ? e.label : undefined;
    connectionsByNodeId.set(e.from, [
      ...(connectionsByNodeId.get(e.from) ?? []),
      {
        targetId: e.to,
        targetLabel,
        ...(detail ? { detail } : {}),
        ...(e.inferred ? { inferred: true } : {}),
      },
    ]);
  }
  return { nodes, tiers, connectionsByNodeId, connectedNodeIds };
}

export const nodeFacts = (node: SystemTopologyNode) =>
  [
    node.version && { label: t("common.version"), value: node.version },
    node.environment && { label: t("common.environment"), value: node.environment },
    node.metrics.avgDurationMs !== null && {
      label: t("desktop.systemFieldLatency"),
      value: formatMs(node.metrics.avgDurationMs),
      tabular: true,
    },
    node.metrics.runs > 0 && {
      label: t("desktop.systemFieldRuns"),
      value: `${node.metrics.runs} (${node.metrics.errors} err)`,
      tabular: true,
    },
  ].filter((f): f is { label: string; value: string; tabular?: boolean } => Boolean(f));
