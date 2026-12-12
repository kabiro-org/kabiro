import type { createDatabase } from "#db/client";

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
