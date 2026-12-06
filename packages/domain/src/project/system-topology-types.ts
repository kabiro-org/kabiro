export type SystemNodeKind = "service" | "agent" | "workflow" | "datastore" | "mcp" | "release";
export type SystemNodeHealth = "healthy" | "degraded" | "error" | "unknown";

export type SystemTopologyIncidentRef = {
  id: string;
  title: string;
  status: string;
  service: string;
  environment?: string | undefined;
  version?: string | undefined;
  route?: string | undefined;
  durationMs?: number | undefined;
  error?: string | undefined;
  ticketId?: string | null | undefined;
  createdAt: string;
};

export type SystemTopologyNode = {
  id: string;
  kind: SystemNodeKind;
  label: string;
  subtitle?: string | undefined;
  health: SystemNodeHealth;
  source: "repo" | "workspace" | "otel" | "studio" | "release" | "mcp";
  environment?: string | undefined;
  version?: string | undefined;
  repoPath?: string | undefined;
  agentId?: string | undefined;
  workflowId?: string | undefined;
  metrics: {
    runs: number;
    errors: number;
    openIncidents: number;
    avgDurationMs: number | null;
    avgScorePct: number | null;
  };
  recentIncidents: SystemTopologyIncidentRef[];
};

export type SystemTopologyEdge = {
  id: string;
  from: string;
  to: string;
  label?: string | undefined;
  kind: "serves" | "calls" | "uses" | "ships";
  /** True when synthesized heuristically from repo structure rather than explicit wiring or telemetry. */
  inferred?: boolean | undefined;
};

export type SystemTopologyReleaseSummary = {
  id: string;
  version: string;
  commitSha: string;
  publishedAt: string;
  artifactCount: number;
};

export type SystemNodePosition = { x: number; y: number };

export type SystemComponentCatalogItem = {
  id: string;
  kind: SystemNodeKind;
  label: string;
  description: string;
  promptHint: string;
};

export const SYSTEM_COMPONENT_CATALOG: readonly SystemComponentCatalogItem[] = [
  {
    id: "web-service",
    kind: "service",
    label: "Web Service / API",
    description: "HTTP service or container with health checks & OTLP",
    promptHint:
      "a stateless Web Service / HTTP API container with health checks, autoscaling, and OTLP telemetry wired to KABIRO_OTEL_ENDPOINT",
  },
  {
    id: "worker",
    kind: "service",
    label: "Background Worker / Function",
    description: "Async job consumer or serverless function",
    promptHint:
      "a background worker or serverless function consuming async jobs with OTLP trace propagation",
  },
  {
    id: "postgres",
    kind: "datastore",
    label: "PostgreSQL Database",
    description: "Managed relational database with secret wiring",
    promptHint:
      "a managed PostgreSQL database (RDS / Cloud SQL / Kubernetes StatefulSet) with credentials injected via DATABASE_URL",
  },
  {
    id: "redis-queue",
    kind: "datastore",
    label: "Redis / Queue",
    description: "In-memory cache or message queue",
    promptHint:
      "a Redis cache or managed queue with REDIS_URL / QUEUE_URL wired cleanly into consuming services",
  },
  {
    id: "object-storage",
    kind: "datastore",
    label: "Object Storage Bucket",
    description: "Private S3/GCS/R2 bucket with least-privilege access",
    promptHint:
      "a private object storage bucket (S3 / GCS / R2 / Garage) with encryption at rest and least-privilege IAM",
  },
  {
    id: "mastra-agent",
    kind: "agent",
    label: "Mastra AI Agent",
    description: "Autonomous agent with tools, guardrails & GenAI OTLP",
    promptHint:
      "a Mastra AI Agent service wired to KABIRO_OTEL_ENDPOINT for gen_ai.* traces and Agents Studio evaluation",
  },
];

export type SystemTopologySnapshot = {
  projectId: string;
  mode: "observed";
  hasMonitoringHook: boolean;
  environments: string[];
  latestRelease: SystemTopologyReleaseSummary | null;
  releases: SystemTopologyReleaseSummary[];
  recentIncidents: SystemTopologyIncidentRef[];
  nodePositions: Record<string, SystemNodePosition>;
  workspaceOverlayPaths: string[];
  nodes: SystemTopologyNode[];
  edges: SystemTopologyEdge[];
  summary: {
    totalNodes: number;
    healthyNodes: number;
    issueNodes: number;
    openIncidents: number;
    productionTraces: number;
  };
};

export type ObservedOtelService = {
  name: string;
  version?: string | undefined;
  environment?: string | undefined;
  runs: number;
  errors: number;
  avgDurationMs: number;
  lastSeenAt: string;
};

export type ObservedOtelEdge = {
  fromService: string;
  toTarget: string;
  targetKind: "service" | "datastore";
  kind: "calls" | "uses";
  label?: string | undefined;
  count: number;
  errors: number;
  avgDurationMs: number;
  lastSeenAt: string;
};

export type SystemTopologyInput = {
  projectId: string;
  projectName: string;
  hasMonitoringHook: boolean;
  repoPaths: readonly string[];
  repoFiles: ReadonlyArray<{ path: string; content: string }>;
  workspaceOverlayPaths?: readonly string[] | undefined;
  nodePositions?: Record<string, SystemNodePosition> | undefined;
  releases?: readonly SystemTopologyReleaseSummary[] | undefined;
  observedServices?: readonly ObservedOtelService[] | undefined;
  observedEdges?: readonly ObservedOtelEdge[] | undefined;
  studioAgents: ReadonlyArray<{
    id: string;
    slug: string;
    name: string;
    description: string;
    mcpConnectionIds: readonly string[];
    subAgentIds: readonly string[];
  }>;
  productionRuns: ReadonlyArray<{
    id: string;
    agentId: string | null;
    entityName: string;
    kind: string;
    status: string;
    environment: string | null;
    promptVersion: string | null;
    durationMs: number;
    feedbackScore: number | null;
  }>;
  incidents: ReadonlyArray<{
    id: string;
    title: string;
    status: string;
    context: string;
    ticketId: string | null;
    createdAt: string;
  }>;
  mcps: ReadonlyArray<{
    id: string;
    name: string;
    description: string;
    connected: boolean;
  }>;
  latestRelease: SystemTopologyReleaseSummary | null;
};
