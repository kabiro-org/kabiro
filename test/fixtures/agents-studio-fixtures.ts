import type { createDatabase } from "#db/client";
import type {
  ProjectAgentCapabilities,
  ProjectAgentsStudioSnapshot,
  RepoWorkflowNode,
} from "#domain/project-agents";

export async function insertStudioProject(
  database: ReturnType<typeof createDatabase>,
  userID: string,
  name: string,
  slug: string,
  trackedIds: string[],
  membership?: { role: "developer" | "product-contributor"; manageProject: boolean },
): Promise<string> {
  const id = crypto.randomUUID();
  trackedIds.push(id);
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
    VALUES(${id},${`${slug}-${id.slice(0, 8)}`},${name},'https://example.invalid/agents.git','main','.kabiro/actor-template.json',${userID},'the-harvesters')`;
  if (membership) {
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${id},${userID},${membership.role},${membership.manageProject},${userID})`;
  }
  return id;
}

function toOtlpAttrs(entries: Record<string, string | number>) {
  return Object.entries(entries).map(([key, value]) => ({
    key,
    value:
      typeof value === "string"
        ? { stringValue: value }
        : Number.isInteger(value)
          ? { intValue: String(value) }
          : { doubleValue: value },
  }));
}

const OTLP_SPANS = [
  {
    traceId: "polish-v1-a",
    spanId: "s1",
    startTimeUnixNano: "1764900000000000000",
    endTimeUnixNano: "1764900001820000000",
    status: { code: 2, message: "Escalation policy missed for >500 EUR" },
    attrs: {
      "gen_ai.prompt.version": "prompt-v1",
      "gen_ai.usage.input_tokens": 210,
      "gen_ai.usage.output_tokens": 95,
      "feedback.score": 0.35,
      "gen_ai.prompt": "Refund 780 EUR for max@example.com.",
      "gen_ai.completion": "Sure, refunding 780 EUR right away.",
    },
  },
  {
    traceId: "polish-v2-a",
    spanId: "s2",
    startTimeUnixNano: "1764900100000000000",
    endTimeUnixNano: "1764900100790000000",
    attrs: {
      "gen_ai.prompt.version": "prompt-v2",
      "gen_ai.usage.input_tokens": 155,
      "gen_ai.usage.output_tokens": 62,
      "feedback.score": 0.96,
      "gen_ai.prompt": "I need a 780 EUR refund.",
      "gen_ai.completion": "Refunds over 500 EUR are escalated to our Billing Team.",
    },
  },
];

export function buildOtlpTracesPayload(options?: {
  serviceName?: string;
  agentSlug?: string;
  environment?: string;
}) {
  const agent = options?.agentSlug ?? "customer-support-agent";
  const shared = { "gen_ai.agent.name": agent, "gen_ai.request.model": "gpt-6.1-sol" };
  const spans = OTLP_SPANS.map(({ attrs, ...meta }) => ({
    ...meta,
    name: `agent.${agent}`,
    attributes: toOtlpAttrs({ ...shared, ...attrs }),
  }));
  const resource = {
    attributes: toOtlpAttrs({
      "service.name": options?.serviceName ?? "support-api",
      "deployment.environment.name": options?.environment ?? "production",
    }),
  };
  return { resourceSpans: [{ resource, scopeSpans: [{ spans }] }] };
}

function emptyStudioSnapshot(projectId: string): ProjectAgentsStudioSnapshot {
  return {
    projectId,
    defaultModelId: "gpt-6.1-sol",
    availableModels: ["gpt-6.1-sol"],
    canPublishToRepo: true,
    hasMonitoringHook: true,
    workspaceAwake: false,
    installedMastraPackages: ["@mastra/core"],
    configuredEnvKeys: [],
    mastraRoots: ["src/mastra"],
    repoTargetFolders: [],
    mcpConnections: [],
    agents: [],
    evals: [],
    runs: [],
    repoAgents: [],
    repoTools: [],
    repoWorkflows: [],
    repoProcessors: [],
    repoScorers: [],
  };
}

const WORKFLOW_SOURCE = `import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";

const classifyTicket = createStep({
  id: "classify-ticket",
  description: "Classify intent and urgency",
  inputSchema: z.object({ message: z.string() }),
  outputSchema: z.object({ category: z.string(), amountEur: z.number() }),
  execute: async ({ inputData }) => ({ category: "refund", amountEur: 780, inputData }),
});

const draftReply = createStep({
  id: "draft-reply",
  description: "Draft grounded answer via Support Assistant",
  execute: async ({ mastra }) => ({ reply: (await mastra.getAgent("support-assistant").generate("Draft")).text }),
});
export const customerSupportWorkflow = createWorkflow({ id: "customer-support" }).then(classifyTicket).commit();`;

const WORKFLOW_NODES: RepoWorkflowNode[] = (
  [
    ["start", "start", "Manual run", "Starts on manual run", ["classify-ticket"]],
    [
      "classify-ticket",
      "tool",
      "classify-ticket",
      "Classify intent & urgency",
      ["fetch-order", "policy-lookup"],
      { line: 4, codeSnippet: 'const classifyTicket = createStep({ id: "classify-ticket" });' },
    ],
    [
      "fetch-order",
      "tool",
      "fetch-order",
      "Read Stripe + ERP order",
      ["refund-branch"],
      { line: 8 },
    ],
    [
      "policy-lookup",
      "agent",
      "policy-advisor",
      "Verify refund window",
      ["refund-branch"],
      { line: 9, referencedAgentId: "policy-advisor" },
    ],
    [
      "refund-branch",
      "branch",
      "Refund amount?",
      "amountEur > 500",
      ["approval-gate", "draft-reply"],
      { line: 17, edgeLabels: { "approval-gate": "> 500 EUR", "draft-reply": "Auto-resolve" } },
    ],
    [
      "approval-gate",
      "suspend",
      "Billing approval",
      "Wait for finance sign-off",
      ["end"],
      { line: 16 },
    ],
    [
      "draft-reply",
      "agent",
      "draft-reply",
      "Support Assistant response",
      ["end"],
      {
        line: 12,
        referencedAgentId: "support-assistant",
        codeSnippet: 'const draftReply = createStep({ id: "draft-reply" });',
      },
    ],
    ["end", "end", "Resolved output", "Send verified reply", []],
  ] as [string, RepoWorkflowNode["kind"], string, string, string[], Partial<RepoWorkflowNode>?][]
).map(([id, kind, label, description, nextIds, extra]) => ({
  id,
  kind,
  label,
  description,
  nextIds,
  ...extra,
}));

export function buildWorkflowCanvasSnapshot(projectID: string): ProjectAgentsStudioSnapshot {
  const name = "Customer Support Triage & Escalation";
  return {
    ...emptyStudioSnapshot(projectID),
    runs: [
      {
        id: crypto.randomUUID(),
        projectId: projectID,
        agentId: null,
        threadId: "customer-support",
        source: "studio",
        environment: null,
        promptVersion: null,
        feedbackScore: null,
        traceId: null,
        kind: "workflow",
        entityName: name,
        status: "ok",
        inputText: '{"message":"Replay VIP refund","amountEur":920}',
        outputText: "Approved refund of 920 EUR.",
        errorMessage: null,
        modelId: null,
        durationMs: 240,
        inputTokens: null,
        outputTokens: null,
        steps: [],
        createdAt: new Date().toISOString(),
      },
    ],
    repoTools: [
      {
        id: "lookup-policy",
        name: "lookup-policy",
        description: "Look up return & refund rules",
        path: "src/mastra/tools/lookup-policy.ts",
        mastraRoot: "src/mastra",
        sourceCode:
          'import { createTool } from "@mastra/core/tools";\nexport const lookupPolicy = createTool({ id: "lookup-policy" });\n',
      },
    ],
    repoWorkflows: [
      {
        id: "customer-support",
        name,
        path: "src/mastra/workflows/customer-support.ts",
        mastraRoot: "src/mastra",
        sourceCode: WORKFLOW_SOURCE,
        nodes: WORKFLOW_NODES,
      },
    ],
  };
}

const CLARA_BASE_CAPABILITIES: ProjectAgentCapabilities = {
  tools: ["site-knowledge", "fuel-prices"],
  mcpServers: [],
  voice: null,
  channels: [],
  guardrails: { pii: [], promptInjection: false, customProcessors: ["pii-guardrail"] },
  scorers: ["citation-grounding"],
  schedules: [],
  a2a: { enabled: false },
};

export function buildMastraClaraSnapshot(
  projectID: string,
  claraID: string,
  now: string,
  capabilities: ProjectAgentCapabilities,
  updatedAt: string,
): ProjectAgentsStudioSnapshot {
  const root = "apps/assistant-api/src/mastra";
  const instructions = "You are Clara, the mobility portal AI assistant.";
  const shared = {
    name: "Clara",
    description:
      "Mobility AI assistant for site knowledge, fuel prices, traffic, and vehicle search",
    instructions,
    reasoningEffort: "low" as const,
    skills: [],
    knowledgeDocs: [],
  };
  const entry = (dir: string, id: string, name: string, description: string) => ({
    id,
    name,
    description,
    path: `${root}/${dir}/${id}.ts`,
    mastraRoot: root,
    sourceCode: "",
  });
  return {
    ...emptyStudioSnapshot(projectID),
    defaultModelId: "gemini-3.1-flash-lite",
    availableModels: ["gemini-3.1-flash-lite", "gpt-6.1-sol"],
    workspaceAwake: true,
    installedMastraPackages: ["@mastra/core", "@mastra/pg"],
    configuredEnvKeys: ["GOOGLE_GENERATIVE_AI_API_KEY"],
    mastraRoots: [root],
    repoTargetFolders: ["apps/assistant-api", "apps/web"],
    agents: [
      {
        ...shared,
        id: claraID,
        projectId: projectID,
        slug: "clara",
        modelId: "gemini-3.1-flash-lite",
        memoryEnabled: true,
        mcpConnectionIds: [],
        subAgentIds: [],
        capabilities,
        revisions: [{ version: 1, savedAt: now, instructions, modelId: "gemini-3.1-flash-lite" }],
        publishedBranch: null,
        publishedPrUrl: null,
        publishedAt: null,
        createdAt: now,
        updatedAt,
      },
    ],
    repoAgents: [
      {
        ...shared,
        id: "clara",
        path: `${root}/agents/clara/config.ts`,
        mastraRoot: root,
        model: "google/gemini-3.1-flash-lite",
        instructionsPreview: instructions,
        capabilities: CLARA_BASE_CAPABILITIES,
        evals: [],
        sourceCode: "",
      },
    ],
    repoTools: [
      ["site-knowledge", "Portal knowledge search"],
      ["fuel-prices", "Live fuel prices"],
      ["traffic-news", "Current traffic alerts"],
      ["vehicle-search", "Vehicle catalog lookup"],
    ].map(([id, description]) => entry("tools", id ?? "", id ?? "", description ?? "")),
    repoProcessors: [
      entry(
        "processors",
        "pii-guardrail",
        "PII & Prompt-Injection Guardrail",
        "Redacts PII and blocks prompt injection.",
      ),
    ],
    repoScorers: [
      entry(
        "scorers",
        "citation-grounding",
        "Citation Grounding",
        "Verifies approved domain citations.",
      ),
    ],
  };
}
