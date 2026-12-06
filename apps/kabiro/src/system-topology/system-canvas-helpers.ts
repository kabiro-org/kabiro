import type { StudioFocus } from "#domain/conversation/conversation";
import type {
  DeployPlanAction,
  DeployPromotionView,
  DeployTargetView,
} from "#domain/project/deploy-targets";
import type {
  SystemComponentCatalogItem,
  SystemTopologyEdge,
  SystemTopologyNode,
} from "#domain/project/system-topology";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";
import type { CardConnectionChip } from "./topology-node-card";

export function filterTopologyNodes(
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
      node.kind === "mcp" ||
      node.source === "workspace",
  );
}

export function buildConnectedNodeIds(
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

export function buildNodeConnectionsMap(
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
    const latency = edge.label?.includes("ms") ? edge.label.split("·").pop()?.trim() : undefined;
    list.push({
      targetId: edge.to,
      targetLabel,
      ...(latency ? { detail: latency } : {}),
      ...(edge.inferred ? { inferred: true } : {}),
    });
    map.set(edge.from, list);
  }
  return map;
}

export function buildPlanActionMap(
  nodes: readonly SystemTopologyNode[],
  promo: DeployPromotionView | undefined,
): Map<string, DeployPlanAction> {
  const map = new Map<string, DeployPlanAction>();
  if (promo?.state !== "plan_ready" || !promo.plan) return map;
  for (const node of nodes) {
    const nodeSlug = node.id.split(":").slice(1).join(":").toLowerCase();
    const nodeLabel = node.label.toLowerCase();
    const match = promo.plan.resources.find((res) => {
      const resName = res.name.toLowerCase();
      const resUrn = res.urn.toLowerCase();
      return (
        resName === nodeLabel ||
        resName === nodeSlug ||
        (nodeSlug.length >= 2 && resUrn.endsWith(`::${nodeSlug}`))
      );
    });
    if (match && match.action !== "same") {
      map.set(node.id, match.action);
    }
  }
  return map;
}

export function nodeToStudioFocus(node: SystemTopologyNode): StudioFocus {
  const kind: StudioFocus["kind"] =
    node.kind === "datastore"
      ? "datastore"
      : node.kind === "release"
        ? "release"
        : node.kind === "agent"
          ? "agent"
          : node.kind === "workflow"
            ? "workflow"
            : "service";
  const sub = [
    node.version || "",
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

function targetProviderHint(target: DeployTargetView | undefined, fallback: string): string {
  if (!target) return fallback;
  const region = target.stackConfig?.["region"];
  return `${target.provider} (${target.environment}${region ? `, region ${region}` : ""})`;
}

export function buildAddComponentHandoff(
  entry: SystemComponentCatalogItem,
  target: DeployTargetView | undefined,
): StudioOrchestratorHandoff {
  const dir = target?.workingDir || "infra";
  const providerHint = targetProviderHint(target, "our project stack");
  return {
    focus: {
      studio: "system",
      kind: entry.kind === "datastore" ? "datastore" : "service",
      id: `add:${entry.id}`,
      label: entry.label,
      subtitle: `${dir}/`,
    },
    mode: "build",
    message: `Add ${entry.promptHint} in \`${dir}/\` targeting ${providerHint}. Inspect the existing repo & \`${dir}/\` first, wire env vars & OTLP cleanly, and typecheck.`,
    autoSend: true,
  };
}

export function buildWebPostgresStarterHandoff(
  target: DeployTargetView | undefined,
): StudioOrchestratorHandoff {
  const dir = target?.workingDir || "infra";
  const providerHint = targetProviderHint(target, "Kubernetes / Hetzner");
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: "starter:web-postgres",
      label: "Web + PostgreSQL",
      subtitle: `${dir}/`,
    },
    mode: "build",
    message: `Scaffold a runnable Pulumi TypeScript stack in \`${dir}/\` for ${providerHint} with a Web Service wired to PostgreSQL, \`KABIRO_RELEASE_IMAGE\`, OTLP env vars, and \`export const publicUrl\`. Verify with typecheck.`,
    autoSend: true,
  };
}

export function buildFullSystemHandoff(
  projectName: string,
  target: DeployTargetView | undefined,
): StudioOrchestratorHandoff {
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: target ? `target:${target.id}` : "topology:root",
      label: target ? `${projectName} · ${target.name}` : `${projectName} Topology`,
      ...(target ? { subtitle: `${target.provider} · ${target.environment}` } : {}),
    },
    autoSend: false,
  };
}

export function buildOtelInstrumentationHandoff(projectName: string): StudioOrchestratorHandoff {
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: "otel:instrumentation",
      label: "OpenTelemetry OTLP",
      subtitle: projectName,
    },
    mode: "build",
    message:
      "Wire standard OpenTelemetry OTLP tracing into our services using Kabiro's OTLP environment variables so live health and dependencies appear on System Studio.",
    autoSend: true,
  };
}
