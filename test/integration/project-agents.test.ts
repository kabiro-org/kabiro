import { expect, test } from "bun:test";
import {
  DEFAULT_AGENT_CAPABILITIES,
  type ProjectAgentCapabilities,
  projectAgentUpdateInput,
} from "#domain/project/agents";
import { createDeployTargetsController } from "../../apps/kabiro/src/deploy-targets/controller";
import { createMonitoringController } from "../../apps/kabiro/src/monitoring/controller";
import { createMonitoringRoutes } from "../../apps/kabiro/src/monitoring/routes";
import { createProjectAgentsController } from "../../apps/kabiro/src/project-agents/controller";
import { createSystemTopologyController } from "../../apps/kabiro/src/system-topology/controller";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("Project Agents Studio controller supports CRUD, knowledge conversion, evals, and role boundaries", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  try {
    const manager = crypto.randomUUID();
    const contributor = crypto.randomUUID();
    const outsider = crypto.randomUUID();
    const projectID = crypto.randomUUID();

    for (const [id, name] of [
      [manager, "Project Manager"],
      [contributor, "Product Contributor"],
      [outsider, "Outsider"],
    ] as const) {
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
        VALUES(${id},${name},${`${id}@agents.test`},true)`;
    }
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
      VALUES(${projectID},${`agents-${projectID.slice(0, 8)}`},'Agents Studio Test','https://example.invalid/agents.git','main','.kabiro/actor-template.json',${manager},'the-harvesters')`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES
        (${projectID},${manager},'developer',true,${manager}),
        (${projectID},${contributor},'product-contributor',false,${manager})`;

    const controller = createProjectAgentsController({ database });

    // 1. Outsider is rejected (anti-enumeration 404)
    await expect(controller.snapshot(outsider, projectID)).rejects.toThrow(/Project not found/i);

    // 2. Contributor can create, edit, attach knowledge, and add evals
    const created = await controller.createAgent(contributor, projectID, {
      name: "Kunden-Support Agent",
      description: "Answers policy questions",
      instructions: "Always cite our return policy.",
      skills: [{ id: "sk-1", name: "Tone Guide", content: "Be concise and polite." }],
    });
    expect(created.slug).toBe("kunden-support-agent");
    expect(created.skills).toHaveLength(1);
    expect(created.revisions).toHaveLength(1);

    // Updating instructions and Mastra capabilities records a new prompt revision and persists JSONB
    const revised = await controller.updateAgent(contributor, projectID, created.id, {
      instructions: "Always cite our return policy and escalate above 500 EUR.",
      capabilities: {
        tools: ["fuel-prices"],
        voice: {
          mode: "realtime",
          provider: "google-gemini-live",
          speaker: "Puck",
          language: "de-DE",
        },
        channels: [{ kind: "slack", enabled: true }],
        guardrails: { pii: ["iban"], promptInjection: true, customProcessors: ["pii-guardrail"] },
        scorers: ["adac-grounding"],
        schedules: [],
        a2a: { enabled: false },
      },
    });
    expect(revised.revisions).toHaveLength(2);
    expect(revised.revisions[1]?.version).toBe(2);
    expect(revised.capabilities.voice).toMatchObject({
      mode: "realtime",
      provider: "google-gemini-live",
      speaker: "Puck",
      language: "de-DE",
    });
    expect(revised.capabilities.tools).toEqual(["fuel-prices"]);
    expect(revised.capabilities.guardrails.promptInjection).toBe(true);

    // Unique slug disambiguation on duplicate name
    const duplicate = await controller.createAgent(manager, projectID, {
      name: "Kunden-Support Agent",
    });
    expect(duplicate.slug).toBe("kunden-support-agent-2");

    // 3. Upload Markdown knowledge document via Kabiro converter
    const withKnowledge = await controller.uploadKnowledge(contributor, projectID, created.id, {
      fileName: "refund-policy.md",
      mediaType: "text/markdown",
      base64: Buffer.from("# Refunds\n\nCustomers may return items within 30 days.\n").toString(
        "base64",
      ),
    });
    expect(withKnowledge.knowledgeDocs).toHaveLength(1);
    expect(withKnowledge.knowledgeDocs[0]?.content).toContain("30 days");

    // 4. Create eval case & verify snapshot reflects everything
    const evalCase = await controller.createEval(contributor, projectID, created.id, {
      name: "Refund window check",
      prompt: "How many days do I have for a refund?",
      expected: "Mentions 30 days",
    });
    expect(evalCase.lastStatus).toBe("pending");

    const snap = await controller.snapshot(contributor, projectID);
    expect(snap.agents).toHaveLength(2);
    expect(snap.evals).toHaveLength(1);
    expect(snap.canPublishToRepo).toBe(false);

    // 5. Contributor cannot publish directly to Git repo
    await expect(controller.publishToRepo(contributor, projectID, created.id)).rejects.toThrow(
      /Developer or Project Manager/i,
    );

    // 6. Delete knowledge doc, eval, and agent cleanly
    const docId = withKnowledge.knowledgeDocs[0]?.id;
    expect(docId).toBeDefined();
    if (!docId) throw new Error("Expected knowledge document");
    const afterRemoveDoc = await controller.deleteKnowledge(
      contributor,
      projectID,
      created.id,
      docId,
    );
    expect(afterRemoveDoc.knowledgeDocs).toHaveLength(0);

    await controller.deleteEval(contributor, projectID, evalCase.id);
    await controller.deleteAgent(manager, projectID, created.id);
    await controller.deleteAgent(manager, projectID, duplicate.id);

    const finalSnap = await controller.snapshot(manager, projectID);
    expect(finalSnap.agents).toHaveLength(0);
    expect(finalSnap.evals).toHaveLength(0);

    // 7. End-to-end OpenTelemetry OTLP/HTTP JSON intake via monitoring hook -> project_agent_run + monitoring_incident
    const otelAgent = await controller.createAgent(manager, projectID, {
      name: "Support Assistant",
      instructions: "Help customers.",
    });
    const woke: string[] = [];
    const monitoring = createMonitoringController(
      database,
      "test-signing-key",
      "https://kabiro.test",
      (pid) => woke.push(pid),
    );
    const routes = createMonitoringRoutes(monitoring);
    const hookId = crypto.randomUUID();
    const savedHook = await monitoring.save(projectID, manager, {
      commandId: crypto.randomUUID(),
      id: hookId,
      expectedVersion: 0,
      name: "Prod OTel",
      instructions: "Investigate prod errors.",
      connectionIds: [],
      enabled: true,
      captureOtelPayloads: true,
      delegation: "prepare-ticket",
    });
    expect(savedHook.url).toBeTruthy();

    const otlpResponse = await routes.intake(
      new Request(`${savedHook.url}/v1/traces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: "service.name", value: { stringValue: "adac-app" } },
                  { key: "deployment.environment.name", value: { stringValue: "production" } },
                ],
              },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: "trace-prod-001",
                      spanId: "span-1",
                      name: "agent.support",
                      startTimeUnixNano: "1700000000000000000",
                      endTimeUnixNano: "1700000000850000000",
                      attributes: [
                        { key: "gen_ai.agent.name", value: { stringValue: "support-assistant" } },
                        { key: "gen_ai.request.model", value: { stringValue: "gpt-6.1-sol" } },
                        { key: "gen_ai.prompt.version", value: { stringValue: "v3" } },
                        { key: "gen_ai.usage.input_tokens", value: { intValue: "120" } },
                        { key: "gen_ai.usage.output_tokens", value: { intValue: "45" } },
                        { key: "feedback.score", value: { doubleValue: 0.95 } },
                        {
                          key: "gen_ai.prompt",
                          value: { stringValue: "Refund for max@example.de?" },
                        },
                        { key: "gen_ai.completion", value: { stringValue: "Within 30 days." } },
                      ],
                    },
                    {
                      traceId: "trace-err-002",
                      spanId: "span-2",
                      name: "POST /api/pay",
                      startTimeUnixNano: "1700000000000000000",
                      endTimeUnixNano: "1700000000400000000",
                      status: { code: 2, message: "Stripe timeout" },
                      attributes: [{ key: "http.route", value: { stringValue: "/api/pay" } }],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    );
    expect(otlpResponse?.status).toBe(200);
    const otlpBody = (await otlpResponse?.json()) as {
      tracesAccepted: number;
      incidentsAccepted: number;
    };
    expect(otlpBody.tracesAccepted).toBe(1);
    expect(otlpBody.incidentsAccepted).toBe(1);
    expect(woke).toContain(projectID);

    const afterOtelSnap = await controller.snapshot(manager, projectID);
    expect(afterOtelSnap.hasMonitoringHook).toBe(true);
    const prodRun = afterOtelSnap.runs.find((r) => r.traceId === "trace-prod-001");
    expect(prodRun).toMatchObject({
      agentId: otelAgent.id,
      source: "production",
      environment: "production",
      promptVersion: "v3",
      feedbackScore: 0.95,
      inputTokens: 120,
      outputTokens: 45,
      inputText: "Refund for [redacted-email]?",
    });

    // 8. System Topology + Deploy Targets role boundaries (Contributor forbidden; Dev plans & applies staging; PM approves production)
    const developerOnly = crypto.randomUUID();
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
      VALUES(${developerOnly},'Pure Developer',${`${developerOnly}@agents.test`},true)`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectID},${developerOnly},'developer',false,${manager})`;

    const topology = createSystemTopologyController({ database });
    await expect(topology.snapshot(contributor, projectID)).rejects.toThrow(
      /Developer or Project Manager/i,
    );
    const topoSnap = await topology.snapshot(developerOnly, projectID);
    expect(topoSnap.nodes.some((n) => n.id === "agent:support-assistant")).toBe(true);

    const deployTargets = createDeployTargetsController({ database });
    await expect(deployTargets.list(contributor, projectID)).rejects.toThrow(
      /Developer or Project Manager/i,
    );
    await expect(
      deployTargets.save(developerOnly, projectID, {
        name: "Prod EU",
        provider: "kubernetes",
        environment: "production",
      }),
    ).rejects.toThrow(/Project Manager/i);

    const prodTarget = await deployTargets.save(manager, projectID, {
      name: "Prod EU",
      provider: "kubernetes",
      environment: "production",
      runtimeSecrets: [{ name: "SLACK_BOT_TOKEN", value: "xoxb-secret-never-returned" }],
    });
    expect(prodTarget.stateBackendMode).toBe("garage");
    expect(prodTarget.secretKeys).toEqual(["SLACK_BOT_TOKEN"]);

    const prodPlan = await deployTargets.plan(developerOnly, projectID, prodTarget.id);
    expect(prodPlan.state).toBe("plan_ready");
    expect(prodPlan.planHash).toBeTruthy();

    // Synthesized dry-run preview MUST NOT be approvable or faked as a live deployment
    await expect(
      deployTargets.approveAndApply(manager, projectID, prodPlan.id, prodPlan.planHash ?? ""),
    ).rejects.toThrow(/dry-run preview/i);

    // 9. Stage 3 isolated Pulumi runner: secret merge, PM-only production gate, real OTLP Bearer token, uncertain recovery & liveUrls
    await database.client`UPDATE kabiro.project SET repository_url = 'http://forge.local/kabiro/demo.git' WHERE id = ${projectID}`;
    const openBaoMem = new Map<
      string,
      { providerToken?: string | undefined; runtimeSecrets: Array<{ name: string; value: string }> }
    >();
    let capturedOtelEndpoint: string | null = null;
    let capturedOtelToken: string | null = null;
    let applyMode: "uncertain" | "ok" = "uncertain";
    const isolatedRunnerTargets = createDeployTargetsController({
      database,
      kabiroOrigin: "https://kabiro.local",
      runtimeSecret: "test-signing-key",
      secrets: {
        configured: true,
        async read(key) {
          return openBaoMem.get(key);
        },
        async create(key, value) {
          openBaoMem.set(key, value);
        },
      },
      runner: {
        configured: true,
        mode: "kubernetes-pod",
        async execute(req) {
          if (req.mode === "plan") {
            expect(req.otelEndpoint).toContain("/hooks/monitoring/");
            expect(req.otelEndpoint).toEndWith("/v1/traces");
            expect(req.otelToken).toBeTruthy();
            capturedOtelEndpoint = req.otelEndpoint;
            capturedOtelToken = req.otelToken;
            return {
              status: "ok",
              executionMode: "kubernetes-pod",
              liveUrls: ["https://demo.example.com"],
              logs: "pulumi refresh + preview ok",
              plan: {
                engine: "pulumi",
                refreshed: true,
                driftDetected: true,
                resources: [
                  {
                    urn: "urn:pulumi:staging::demo::kubernetes:apps/v1:Deployment::web",
                    type: "kubernetes:apps/v1:Deployment",
                    name: "web",
                    action: "update",
                    detail: "Changed: image",
                  },
                ],
                summary: { create: 0, update: 1, replace: 0, delete: 0 },
                outputs: { url: "https://demo.example.com" },
                urls: ["https://demo.example.com"],
              },
            };
          }
          if (applyMode === "uncertain") {
            return {
              status: "uncertain",
              executionMode: "kubernetes-pod",
              error: "Runner timed out mid-apply. Refresh state before retrying.",
              logs: "last log line",
            };
          }
          return {
            status: "ok",
            executionMode: "kubernetes-pod",
            liveUrls: ["https://demo.example.com"],
            logs: "pulumi up succeeded",
            plan: {
              engine: "pulumi",
              refreshed: true,
              driftDetected: false,
              resources: [
                {
                  urn: "urn:pulumi:staging::demo::kubernetes:apps/v1:Deployment::web",
                  type: "kubernetes:apps/v1:Deployment",
                  name: "web",
                  action: "update",
                },
              ],
              summary: { create: 0, update: 1, replace: 0, delete: 0 },
              outputs: { url: "https://demo.example.com" },
              urls: ["https://demo.example.com"],
            },
          };
        },
      },
    });

    // Editing runtimeSecrets preserves existing providerToken in OpenBao and removeSecretKeys deletes cleanly
    const secretTarget = await isolatedRunnerTargets.save(manager, projectID, {
      name: "Prod Live",
      provider: "hetzner",
      environment: "production",
      providerToken: "hcloud-initial-token",
      runtimeSecrets: [
        { name: "KEEP_KEY", value: "keep-val" },
        { name: "DROP_KEY", value: "drop-val" },
      ],
      stackConfig: { region: "fsn1" },
    });
    const updatedSecretTarget = await isolatedRunnerTargets.save(manager, projectID, {
      id: secretTarget.id,
      name: "Prod Live",
      provider: "hetzner",
      environment: "production",
      runtimeSecrets: [{ name: "ADDED_KEY", value: "added-val" }],
      removeSecretKeys: ["DROP_KEY"],
      stackConfig: { region: "nbg1" },
    });
    expect(updatedSecretTarget.hasProviderSecret).toBe(true);
    expect(updatedSecretTarget.secretKeys).toEqual(["ADDED_KEY", "KEEP_KEY"]);
    expect(updatedSecretTarget.stackConfig).toEqual({ region: "nbg1" });
    const latestSecret = [...openBaoMem.values()].at(-1);
    expect(latestSecret?.providerToken).toBe("hcloud-initial-token");

    // Developer cannot approve a real live production deploy; PM can
    const liveProdPlan = await isolatedRunnerTargets.plan(
      developerOnly,
      projectID,
      updatedSecretTarget.id,
    );
    expect(liveProdPlan.plan?.engine).toBe("pulumi");
    await expect(
      isolatedRunnerTargets.approveAndApply(
        developerOnly,
        projectID,
        liveProdPlan.id,
        liveProdPlan.planHash ?? "",
      ),
    ).rejects.toThrow(/Project Manager approval/i);

    const stagingTarget = await isolatedRunnerTargets.save(manager, projectID, {
      name: "Staging EU",
      provider: "kubernetes",
      environment: "staging",
    });
    const pulumiPlan = await isolatedRunnerTargets.plan(developerOnly, projectID, stagingTarget.id);
    expect(pulumiPlan.executionMode).toBe("kubernetes-pod");
    expect(pulumiPlan.plan?.engine).toBe("pulumi");
    expect(pulumiPlan.plan?.driftDetected).toBe(true);
    expect(pulumiPlan.logs).toContain("pulumi refresh + preview ok");

    // Verify auto-wired OTLP Bearer token authenticates live traces and lights up System Studio topology
    const otelEndpointUrl: string | null = capturedOtelEndpoint;
    const otelBearerToken: string | null = capturedOtelToken;
    expect(otelEndpointUrl).toBeTruthy();
    expect(otelBearerToken).toBeTruthy();
    if (!otelEndpointUrl || !otelBearerToken) {
      throw new Error("Expected auto-wired OTLP endpoint and token");
    }
    const liveOtelRes = await routes.intake(
      new Request(otelEndpointUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${otelBearerToken}`,
        },
        body: JSON.stringify({
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: "service.name", value: { stringValue: "checkout-api" } },
                  { key: "service.version", value: { stringValue: "2.1.0" } },
                  { key: "deployment.environment.name", value: { stringValue: "staging" } },
                ],
              },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: "live-topo-1",
                      spanId: "s-root",
                      name: "GET /health",
                      startTimeUnixNano: "1700000000000000000",
                      endTimeUnixNano: "1700000000024000000",
                      status: { code: 1 },
                    },
                    {
                      traceId: "live-topo-1",
                      spanId: "s-db",
                      parentSpanId: "s-root",
                      name: "SELECT 1",
                      startTimeUnixNano: "1700000000002000000",
                      endTimeUnixNano: "1700000000006000000",
                      status: { code: 1 },
                      attributes: [{ key: "db.system", value: { stringValue: "postgresql" } }],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    );
    expect(liveOtelRes?.status).toBe(200);
    const liveTopoSnap = await topology.snapshot(developerOnly, projectID);
    expect(liveTopoSnap.nodes.find((n) => n.id === "service:checkout-api")).toMatchObject({
      health: "healthy",
      version: "2.1.0",
      environment: "staging",
    });
    expect(
      liveTopoSnap.edges.find(
        (e) => e.from === "service:checkout-api" && e.to === "datastore:postgres",
      ),
    ).toBeDefined();

    // Developer can apply staging; uncertain apply MUST NOT mark target deployed
    const uncertainApply = await isolatedRunnerTargets.approveAndApply(
      developerOnly,
      projectID,
      pulumiPlan.id,
      pulumiPlan.planHash ?? "",
    );
    expect(uncertainApply.promotion.state).toBe("uncertain");
    expect(uncertainApply.target.lastReleaseVersion).toBeNull();

    // Reconcile re-plans cleanly, then second apply succeeds with real liveUrls
    applyMode = "ok";
    const reconciledPlan = await isolatedRunnerTargets.reconcile(
      developerOnly,
      projectID,
      uncertainApply.promotion.id,
    );
    expect(reconciledPlan.state).toBe("plan_ready");
    const liveApply = await isolatedRunnerTargets.approveAndApply(
      developerOnly,
      projectID,
      reconciledPlan.id,
      reconciledPlan.planHash ?? "",
    );
    expect(liveApply.promotion.state).toBe("succeeded");
    expect(liveApply.target.liveUrls).toEqual(["https://demo.example.com"]);
    expect(liveApply.promotion.logs).toContain("pulumi up succeeded");

    // 10. Stage 4: OIDC connection check, live provider testConnection & persisted Drag-to-Arrange canvas layout
    const awsTarget = await isolatedRunnerTargets.save(manager, projectID, {
      name: "AWS Enterprise",
      provider: "aws",
      environment: "production",
      authMode: "oidc",
      oidcRoleArn: "arn:aws:iam::123456789012:role/kabiro-prod",
    });
    const awsCheck = await isolatedRunnerTargets.testConnection(
      developerOnly,
      projectID,
      awsTarget.id,
    );
    expect(awsCheck.ok).toBe(true);
    expect(awsCheck.details.some((d) => d.includes("/api/deploy-oidc"))).toBe(true);

    const savedLayout = await topology.saveLayout(developerOnly, projectID, {
      "agent:support-assistant": { x: 310, y: 140 },
    });
    expect(savedLayout.saved).toBe(true);
    const afterLayoutSnap = await topology.snapshot(developerOnly, projectID);
    expect(afterLayoutSnap.nodePositions["agent:support-assistant"]).toEqual({ x: 310, y: 140 });
    expect(afterLayoutSnap.workspaceOverlayPaths).toEqual([]);
  } finally {
    await database.client.end();
  }
});

async function setupCapabilityFixture() {
  const host = await kabiroProcess();
  const database = host.connect();
  const userID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
    VALUES(${userID},'Capabilities Tester',${`${userID}@agents.test`},true)`;
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
    VALUES(${projectID},${`cap-${projectID.slice(0, 8)}`},'Capabilities Test','https://example.invalid/cap.git','main','.kabiro/actor-template.json',${userID},'the-harvesters')`;
  await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
    VALUES(${projectID},${userID},'developer',true,${userID})`;
  return {
    controller: createProjectAgentsController({ database }),
    userID,
    projectID,
    close: () => database.client.end(),
  };
}

type CapabilityPersistenceCase = {
  label: string;
  input: Partial<ProjectAgentCapabilities>;
  expected: Partial<ProjectAgentCapabilities>;
};

test.each<CapabilityPersistenceCase>([
  {
    label: "Dual Voice realtime (Google Gemini Live)",
    input: {
      voice: {
        mode: "realtime",
        provider: "google-gemini-live",
        model: "gemini-2.5-flash-native-audio",
        speaker: "Puck",
        language: "de-DE",
      },
    },
    expected: {
      voice: {
        mode: "realtime",
        provider: "google-gemini-live",
        model: "gemini-2.5-flash-native-audio",
        speaker: "Puck",
        language: "de-DE",
      },
    },
  },
  {
    label: "Dual Voice composite (Deepgram STT + ElevenLabs TTS)",
    input: {
      voice: {
        mode: "composite",
        inputProvider: "deepgram",
        outputProvider: "elevenlabs",
        speaker: "Rachel",
        language: "en-US",
      },
    },
    expected: {
      voice: {
        mode: "composite",
        inputProvider: "deepgram",
        outputProvider: "elevenlabs",
        speaker: "Rachel",
        language: "en-US",
      },
    },
  },
  {
    label: "Voice mode off normalizes to null",
    input: { voice: { mode: "off", provider: "openai-realtime" } },
    expected: { voice: null },
  },
  {
    label: "Channels persist and deduplicate duplicate kinds",
    input: {
      channels: [
        { kind: "web", enabled: true },
        { kind: "voice-ws", enabled: true },
        { kind: "slack", enabled: true },
        { kind: "slack", enabled: false },
        { kind: "teams", enabled: false },
        { kind: "discord", enabled: true },
      ],
    },
    expected: {
      channels: [
        { kind: "web", enabled: true },
        { kind: "voice-ws", enabled: true },
        { kind: "slack", enabled: true },
        { kind: "teams", enabled: false },
        { kind: "discord", enabled: true },
      ],
    },
  },
  {
    label: "Guardrails PII, promptInjection, and customProcessors persist deduplicated",
    input: {
      guardrails: {
        pii: ["iban", "email", "iban", "phone", "secrets"],
        promptInjection: true,
        customProcessors: ["pii-guardrail", "pii-guardrail", "tone-filter"],
      },
    },
    expected: {
      guardrails: {
        pii: ["iban", "email", "phone", "secrets"],
        promptInjection: true,
        customProcessors: ["pii-guardrail", "tone-filter"],
      },
    },
  },
  {
    label: "Scorers trim and deduplicate",
    input: { scorers: [" adac-grounding ", "adac-grounding", "faithfulness"] },
    expected: { scorers: ["adac-grounding", "faithfulness"] },
  },
  {
    label: "Schedules persist cron, prompt, and enabled flags",
    input: {
      schedules: [
        { id: "daily-audit", cron: "0 8 * * 1-5", prompt: "Summarize open alerts", enabled: true },
        { id: "weekly-sync", cron: "0 9 * * 1", prompt: "Audit stale docs", enabled: false },
      ],
    },
    expected: {
      schedules: [
        { id: "daily-audit", cron: "0 8 * * 1-5", prompt: "Summarize open alerts", enabled: true },
        { id: "weekly-sync", cron: "0 9 * * 1", prompt: "Audit stale docs", enabled: false },
      ],
    },
  },
  {
    label: "A2A enabled persists cleanly",
    input: { a2a: { enabled: true } },
    expected: { a2a: { enabled: true } },
  },
  {
    label: "A2A disabled persists cleanly",
    input: { a2a: { enabled: false } },
    expected: { a2a: { enabled: false } },
  },
])("Mastra capabilities persist and normalize: $label", async ({ input, expected }) => {
  const fixture = await setupCapabilityFixture();
  try {
    const created = await fixture.controller.createAgent(fixture.userID, fixture.projectID, {
      name: "Capabilities Agent",
      instructions: "Test Mastra capability persistence.",
    });
    const updated = await fixture.controller.updateAgent(
      fixture.userID,
      fixture.projectID,
      created.id,
      { capabilities: { ...DEFAULT_AGENT_CAPABILITIES, ...input } },
    );
    expect(updated.capabilities).toMatchObject(expected);

    const snap = await fixture.controller.snapshot(fixture.userID, fixture.projectID);
    const persisted = snap.agents.find((agent) => agent.id === created.id);
    expect(persisted?.capabilities).toMatchObject(expected);
  } finally {
    await fixture.close();
  }
});

test.each<{ label: string; capabilities: Record<string, unknown> }>([
  { label: "unsupported voice mode", capabilities: { voice: { mode: "telepathy" } } },
  {
    label: "unknown channel kind",
    capabilities: { channels: [{ kind: "telegram", enabled: true }] },
  },
  {
    label: "invalid PII rule",
    capabilities: { guardrails: { pii: ["passport"], promptInjection: false } },
  },
  {
    label: "non-boolean promptInjection flag",
    capabilities: { guardrails: { pii: ["iban"], promptInjection: "yes" } },
  },
  { label: "empty scorer id", capabilities: { scorers: ["   "] } },
  {
    label: "more than 20 scorers",
    capabilities: { scorers: Array.from({ length: 21 }, (_, idx) => `scorer-${idx}`) },
  },
  {
    label: "schedule with blank cron",
    capabilities: { schedules: [{ id: "s1", cron: "   ", prompt: "Run check", enabled: true }] },
  },
  {
    label: "schedule with blank prompt",
    capabilities: { schedules: [{ id: "s1", cron: "0 * * * *", prompt: " ", enabled: true }] },
  },
  { label: "non-boolean a2a enabled flag", capabilities: { a2a: { enabled: "true" } } },
])("Mastra capabilities validation rejects $label", async ({ capabilities }) => {
  const parsed = projectAgentUpdateInput.safeParse({ capabilities });
  expect(parsed.success).toBe(false);
});
