import { expect, test } from "bun:test";
import {
  DEFAULT_AGENT_CAPABILITIES,
  type ProjectAgentCapabilities,
  projectAgentUpdateInput,
} from "#domain/project-agents";
import { createProjectAgentsController } from "../../apps/kabiro/src/agents/studio/controller";
import { createDeployTargetsController } from "../../apps/kabiro/src/coding/deploy-targets/controller";
import { createSystemTopologyController } from "../../apps/kabiro/src/coding/system-topology/controller";
import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();
const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
const otlpTraces = (
  resourceAttrs: Array<{ key: string; value: Record<string, unknown> }>,
  spans: Array<Record<string, unknown>>,
) =>
  JSON.stringify({
    resourceSpans: [{ resource: { attributes: resourceAttrs }, scopeSpans: [{ spans }] }],
  });

const pulumiPlan = (driftDetected: boolean, logs: string, detail?: string) => ({
  status: "ok" as const,
  executionMode: "kubernetes-pod" as const,
  liveUrls: ["https://demo.example.com"],
  logs,
  plan: {
    engine: "pulumi" as const,
    refreshed: true,
    driftDetected,
    resources: [
      {
        urn: "urn:pulumi:staging::demo::kubernetes:apps/v1:Deployment::web",
        type: "kubernetes:apps/v1:Deployment",
        name: "web",
        action: "update" as const,
        ...(detail ? { detail } : {}),
      },
    ],
    summary: { create: 0, update: 1, replace: 0, delete: 0 },
    outputs: { url: "https://demo.example.com" },
    urls: ["https://demo.example.com"],
  },
});

async function withAgentsDb<T>(
  prefix: string,
  run: (ctx: {
    db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    ctrl: ReturnType<typeof createProjectAgentsController>;
    mgr: string;
    pid: string;
    addUser: (
      name: string,
      role?: "developer" | "product-contributor",
      manage?: boolean,
    ) => Promise<string>;
  }) => Promise<T>,
) {
  const host = await kabiroProcess(),
    db = host.connect();
  const mgr = uid(),
    pid = uid();
  const addUser = async (
    name: string,
    role?: "developer" | "product-contributor",
    manage = false,
  ) => {
    const id = uid();
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},${name},${`${id}@agents.test`},true)`;
    if (role)
      await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${id},${role},${manage},${mgr})`;
    return id;
  };
  try {
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${mgr},'Project Manager',${`${mgr}@agents.test`},true)`;
    await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
      VALUES(${pid},${`${prefix}-${pid.slice(0, 8)}`},'Agents Studio Test',${`https://example.invalid/${prefix}.git`},'main','.kabiro/actor-template.json',${mgr},'the-harvesters')`;
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${mgr},'developer',true,${mgr})`;
    return await run({
      db,
      ctrl: createProjectAgentsController({ database: db }),
      mgr,
      pid,
      addUser,
    });
  } finally {
    await db.client.end();
    await host.dispose();
  }
}

test("Project Agents Studio controller supports CRUD, knowledge conversion, evals, and role boundaries", async () => {
  await withAgentsDb("agents", async ({ db, ctrl, mgr, pid, addUser }) => {
    const contrib = await addUser("Product Contributor", "product-contributor", false);
    const devOnly = await addUser("Pure Developer", "developer", false);
    const outsider = await addUser("Outsider");
    await expect(ctrl.snapshot(outsider, pid)).rejects.toThrow(/Project not found/i);

    await expect(
      ctrl.createAgent(contrib, pid, {
        name: "Unauthorized Agent",
        instructions: "Should be blocked for contributors.",
      }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    const created = await ctrl.createAgent(devOnly, pid, {
      name: "Kunden-Support Agent",
      description: "Answers policy questions",
      instructions: "Always cite our return policy.",
      skills: [{ id: "sk-1", name: "Tone Guide", content: "Be concise and polite." }],
    });
    expect(created.slug).toBe("kunden-support-agent");
    expect([created.skills.length, created.revisions.length]).toEqual([1, 1]);

    await expect(
      ctrl.updateAgent(contrib, pid, created.id, {
        instructions: "Contributor update must be rejected.",
      }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    const voice = {
      mode: "realtime" as const,
      provider: "google-gemini-live" as const,
      speaker: "Puck",
      language: "de-DE",
    };
    const revised = await ctrl.updateAgent(devOnly, pid, created.id, {
      instructions: "Always cite our return policy and escalate above 500 EUR.",
      capabilities: {
        tools: ["fuel-prices"],
        voice,
        channels: [{ kind: "slack", enabled: true }],
        guardrails: { pii: ["iban"], promptInjection: true, customProcessors: ["pii-guardrail"] },
        scorers: ["citation-grounding"],
        schedules: [],
        a2a: { enabled: false },
      },
    });
    expect(revised.revisions).toHaveLength(2);
    expect(revised.revisions[1]?.version).toBe(2);
    expect(revised.capabilities.voice).toMatchObject(voice);
    expect(revised.capabilities.tools).toEqual(["fuel-prices"]);
    expect(revised.capabilities.guardrails.promptInjection).toBe(true);

    const dup = await ctrl.createAgent(mgr, pid, { name: "Kunden-Support Agent" });
    expect(dup.slug).toBe("kunden-support-agent-2");

    await expect(
      ctrl.uploadKnowledge(contrib, pid, created.id, {
        fileName: "refund-policy.md",
        mediaType: "text/markdown",
        base64: Buffer.from("# Refunds\n").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    const withKnow = await ctrl.uploadKnowledge(devOnly, pid, created.id, {
      fileName: "refund-policy.md",
      mediaType: "text/markdown",
      base64: Buffer.from("# Refunds\n\nCustomers may return items within 30 days.\n").toString(
        "base64",
      ),
    });
    expect(withKnow.knowledgeDocs).toHaveLength(1);
    expect(withKnow.knowledgeDocs[0]?.content).toContain("30 days");

    await expect(
      ctrl.createEval(contrib, pid, created.id, {
        name: "Unauthorized eval",
        prompt: "Test",
        expected: "Test",
      }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    const evalCase = await ctrl.createEval(devOnly, pid, created.id, {
      name: "Refund window check",
      prompt: "How many days do I have for a refund?",
      expected: "Mentions 30 days",
    });
    expect(evalCase.lastStatus).toBe("pending");
    await expect(ctrl.runEvals(contrib, pid, created.id, evalCase.id)).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
    await expect(ctrl.chat(contrib, pid, created.id, { message: "Hello" })).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });

    const snap = await ctrl.snapshot(contrib, pid);
    expect([snap.agents.length, snap.evals.length, snap.canPublishToRepo]).toEqual([2, 1, false]);
    await expect(ctrl.publishToRepo(contrib, pid, created.id)).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
    await expect(ctrl.publishToRepo(contrib, pid, created.id)).rejects.toThrow(
      /Developer or Project Manager/i,
    );

    const docId = withKnow.knowledgeDocs[0]?.id;
    if (!docId) throw new Error("Expected knowledge document");
    await expect(ctrl.deleteKnowledge(contrib, pid, created.id, docId)).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
    await expect(ctrl.deleteEval(contrib, pid, evalCase.id)).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
    await expect(ctrl.deleteAgent(contrib, pid, created.id)).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
    expect(
      (await ctrl.deleteKnowledge(devOnly, pid, created.id, docId)).knowledgeDocs,
    ).toHaveLength(0);
    await ctrl.deleteEval(devOnly, pid, evalCase.id);
    await ctrl.deleteAgent(devOnly, pid, created.id);
    await ctrl.deleteAgent(mgr, pid, dup.id);
    const finalSnap = await ctrl.snapshot(mgr, pid);
    expect([finalSnap.agents.length, finalSnap.evals.length]).toEqual([0, 0]);

    const otelAgent = await ctrl.createAgent(mgr, pid, {
      name: "Support Assistant",
      instructions: "Help customers.",
    });
    const woke: string[] = [];
    const routes = createMonitoringRoutes(
      createMonitoringController(db, "test-signing-key", "https://kabiro.test", (id) =>
        woke.push(id),
      ),
    );
    const savedHook = await createMonitoringController(
      db,
      "test-signing-key",
      "https://kabiro.test",
      (id) => woke.push(id),
    ).save(pid, mgr, {
      commandId: uid(),
      id: uid(),
      expectedVersion: 0,
      name: "Prod OTel",
      instructions: "Investigate prod errors.",
      connectionIds: [],
      enabled: true,
      captureOtelPayloads: true,
      delegation: "prepare-ticket",
    });
    expect(savedHook.url).toBeTruthy();

    const otlpRes = await routes.intake(
      new Request(`${savedHook.url}/v1/traces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: otlpTraces(
          [attr("service.name", "demo-app"), attr("deployment.environment.name", "production")],
          [
            {
              traceId: "trace-prod-001",
              spanId: "span-1",
              name: "agent.support",
              startTimeUnixNano: "1700000000000000000",
              endTimeUnixNano: "1700000000850000000",
              attributes: [
                attr("gen_ai.agent.name", "support-assistant"),
                attr("gen_ai.request.model", "gpt-6.1-sol"),
                attr("gen_ai.prompt.version", "v3"),
                { key: "gen_ai.usage.input_tokens", value: { intValue: "120" } },
                { key: "gen_ai.usage.output_tokens", value: { intValue: "45" } },
                { key: "feedback.score", value: { doubleValue: 0.95 } },
                attr("gen_ai.prompt", "Refund for max@example.de?"),
                attr("gen_ai.completion", "Within 30 days."),
              ],
            },
            {
              traceId: "trace-err-002",
              spanId: "span-2",
              name: "POST /api/pay",
              startTimeUnixNano: "1700000000000000000",
              endTimeUnixNano: "1700000000400000000",
              status: { code: 2, message: "Stripe timeout" },
              attributes: [attr("http.route", "/api/pay")],
            },
          ],
        ),
      }),
    );
    expect(otlpRes?.status).toBe(200);
    expect(await otlpRes?.json()).toMatchObject({ tracesAccepted: 1, incidentsAccepted: 1 });
    expect(woke).toContain(pid);
    const otelSnap = await ctrl.snapshot(mgr, pid);
    expect(otelSnap.hasMonitoringHook).toBe(true);
    expect(otelSnap.runs.find((r) => r.traceId === "trace-prod-001")).toMatchObject({
      agentId: otelAgent.id,
      source: "production",
      environment: "production",
      promptVersion: "v3",
      feedbackScore: 0.95,
      inputTokens: 120,
      outputTokens: 45,
      inputText: "Refund for [redacted-email]?",
    });

    const topo = createSystemTopologyController({ database: db });
    await expect(topo.snapshot(contrib, pid)).rejects.toThrow(/Developer or Project Manager/i);
    expect(
      (await topo.snapshot(devOnly, pid)).nodes.some((n) => n.id === "agent:support-assistant"),
    ).toBe(true);

    const targets = createDeployTargetsController({ database: db });
    await expect(targets.list(contrib, pid)).rejects.toThrow(/Developer or Project Manager/i);
    await expect(
      targets.save(devOnly, pid, {
        name: "Prod EU",
        provider: "kubernetes",
        environment: "production",
      }),
    ).rejects.toThrow(/Project Manager/i);

    await expect(
      targets.save(mgr, pid, {
        name: "Prod EU",
        provider: "kubernetes",
        environment: "production",
        runtimeSecrets: [{ name: "SLACK_BOT_TOKEN", value: "xoxb-secret-never-returned" }],
      }),
    ).rejects.toThrow("Secret storage is not configured; cannot save deploy target credentials");
    await expect(
      targets.save(mgr, pid, {
        name: "Prod EU",
        provider: "cloudflare",
        environment: "production",
        providerToken: "cf-secret-token",
      }),
    ).rejects.toThrow("Secret storage is not configured; cannot save deploy target credentials");

    const prodTarget = await targets.save(mgr, pid, {
      name: "Prod EU",
      provider: "kubernetes",
      environment: "production",
    });
    expect(prodTarget).toMatchObject({
      stateBackendMode: "garage",
      secretKeys: [],
    });
    const prodPlan = await targets.plan(devOnly, pid, prodTarget.id);
    expect(prodPlan.state).toBe("plan_ready");
    expect(prodPlan.planHash).toBeTruthy();
    await expect(targets.plan(devOnly, pid, prodTarget.id)).rejects.toThrow(
      "Another deployment promotion is already active for this target",
    );
    await expect(
      targets.approveAndApply(mgr, pid, prodPlan.id, prodPlan.planHash ?? ""),
    ).rejects.toThrow(/dry-run preview/i);
    const cancelledPlan = await targets.cancelPromotion(devOnly, pid, prodPlan.id);
    expect(cancelledPlan.state).toBe("cancelled");
    const replannedAfterCancel = await targets.plan(devOnly, pid, prodTarget.id);
    expect(replannedAfterCancel.state).toBe("plan_ready");

    await db.client`UPDATE kabiro.project SET repository_url='http://forge.local/kabiro/demo.git' WHERE id=${pid}`;
    const openBaoMem = new Map<
      string,
      { providerToken?: string | undefined; runtimeSecrets: Array<{ name: string; value: string }> }
    >();
    let otelUrl: string | null = null,
      otelTok: string | null = null,
      applyMode: "uncertain" | "ok" = "uncertain",
      applyRunCount = 0;
    const iso = createDeployTargetsController({
      database: db,
      kabiroOrigin: "https://kabiro.local",
      runtimeSecret: "test-signing-key",
      secrets: {
        configured: true,
        read: async (k) => openBaoMem.get(k),
        create: async (k, v) => {
          openBaoMem.set(k, v);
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
            otelUrl = req.otelEndpoint;
            otelTok = req.otelToken;
            return pulumiPlan(true, "pulumi refresh + preview ok", "Changed: image");
          }
          applyRunCount += 1;
          if (applyMode === "uncertain")
            return {
              status: "uncertain",
              executionMode: "kubernetes-pod",
              error: "Runner timed out mid-apply. Refresh state before retrying.",
              logs: "last log line",
            };
          return pulumiPlan(false, "pulumi up succeeded");
        },
      },
    });

    const secTarget = await iso.save(mgr, pid, {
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
    const updTarget = await iso.save(mgr, pid, {
      id: secTarget.id,
      name: "Prod Live",
      provider: "hetzner",
      environment: "production",
      runtimeSecrets: [{ name: "ADDED_KEY", value: "added-val" }],
      removeSecretKeys: ["DROP_KEY"],
      stackConfig: { region: "nbg1" },
    });
    expect(updTarget).toMatchObject({
      hasProviderSecret: true,
      secretKeys: ["ADDED_KEY", "KEEP_KEY"],
      stackConfig: { region: "nbg1" },
    });
    expect([...openBaoMem.values()].at(-1)?.providerToken).toBe("hcloud-initial-token");

    const liveProdPlan = await iso.plan(devOnly, pid, updTarget.id);
    expect(liveProdPlan.plan?.engine).toBe("pulumi");
    await expect(
      iso.approveAndApply(devOnly, pid, liveProdPlan.id, liveProdPlan.planHash ?? ""),
    ).rejects.toThrow(/Project Manager approval/i);

    const staging = await iso.save(mgr, pid, {
      name: "Staging EU",
      provider: "kubernetes",
      environment: "staging",
    });
    const pPlan = await iso.plan(devOnly, pid, staging.id);
    expect(pPlan).toMatchObject({
      executionMode: "kubernetes-pod",
      plan: { engine: "pulumi", driftDetected: true },
    });
    expect(pPlan.logs).toContain("pulumi refresh + preview ok");

    if (!otelUrl || !otelTok) throw new Error("Expected auto-wired OTLP endpoint and token");
    const liveRes = await routes.intake(
      new Request(otelUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${otelTok}` },
        body: otlpTraces(
          [
            attr("service.name", "checkout-api"),
            attr("service.version", "2.1.0"),
            attr("deployment.environment.name", "staging"),
          ],
          [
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
              attributes: [attr("db.system", "postgresql")],
            },
          ],
        ),
      }),
    );
    expect(liveRes?.status).toBe(200);
    const liveTopo = await topo.snapshot(devOnly, pid);
    expect(liveTopo.nodes.find((n) => n.id === "service:checkout-api")).toMatchObject({
      health: "healthy",
      version: "2.1.0",
      environment: "staging",
    });
    expect(
      liveTopo.edges.find(
        (e) => e.from === "service:checkout-api" && e.to === "datastore:postgres",
      ),
    ).toBeDefined();

    const uncApply = await iso.approveAndApply(devOnly, pid, pPlan.id, pPlan.planHash ?? "");
    expect(uncApply.promotion.state).toBe("uncertain");
    expect(uncApply.target.lastReleaseVersion).toBeNull();

    applyMode = "ok";
    const recPlan = await iso.reconcile(devOnly, pid, uncApply.promotion.id);
    expect(recPlan.state).toBe("plan_ready");
    const beforeRaceCount = applyRunCount;
    const raceResults = await Promise.allSettled([
      iso.approveAndApply(devOnly, pid, recPlan.id, recPlan.planHash ?? ""),
      iso.approveAndApply(devOnly, pid, recPlan.id, recPlan.planHash ?? ""),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
    const rejected = raceResults.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      "Promotion is no longer awaiting approval",
    );
    expect(applyRunCount - beforeRaceCount).toBe(1);
    const liveApply = (
      fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof iso.approveAndApply>>>
    ).value;
    expect(liveApply.promotion.state).toBe("succeeded");
    expect(liveApply.target.liveUrls).toEqual(["https://demo.example.com"]);
    expect(liveApply.promotion.logs).toContain("pulumi up succeeded");
    // Terminal succeeded state cleared activeKey so a new plan for the same target succeeds
    const nextPlan = await iso.plan(devOnly, pid, staging.id);
    expect(nextPlan.state).toBe("plan_ready");

    const aws = await iso.save(mgr, pid, {
      name: "AWS Enterprise",
      provider: "aws",
      environment: "production",
      authMode: "oidc",
      oidcRoleArn: "arn:aws:iam::123456789012:role/kabiro-prod",
    });
    const awsCheck = await iso.testConnection(devOnly, pid, aws.id);
    expect(awsCheck.ok).toBe(true);
    expect(awsCheck.details.some((d) => d.includes("/api/deploy-oidc"))).toBe(true);

    expect(
      (await topo.saveLayout(devOnly, pid, { "agent:support-assistant": { x: 310, y: 140 } }))
        .saved,
    ).toBe(true);
    const afterLayout = await topo.snapshot(devOnly, pid);
    expect(afterLayout.nodePositions["agent:support-assistant"]).toEqual({ x: 310, y: 140 });
    expect(afterLayout.workspaceOverlayPaths).toEqual([]);
  });
});

test.each<[string, Partial<ProjectAgentCapabilities>, Partial<ProjectAgentCapabilities>?]>([
  [
    "Dual Voice realtime (Google Gemini Live)",
    {
      voice: {
        mode: "realtime",
        provider: "google-gemini-live",
        model: "gemini-2.5-flash-native-audio",
        speaker: "Puck",
        language: "de-DE",
      },
    },
  ],
  [
    "Dual Voice composite (Deepgram STT + ElevenLabs TTS)",
    {
      voice: {
        mode: "composite",
        inputProvider: "deepgram",
        outputProvider: "elevenlabs",
        speaker: "Rachel",
        language: "en-US",
      },
    },
  ],
  [
    "Voice mode off normalizes to null",
    { voice: { mode: "off", provider: "openai-realtime" } },
    { voice: null },
  ],
  [
    "Channels persist and deduplicate duplicate kinds",
    {
      channels: [
        { kind: "web", enabled: true },
        { kind: "voice-ws", enabled: true },
        { kind: "slack", enabled: true },
        { kind: "slack", enabled: false },
        { kind: "teams", enabled: false },
        { kind: "discord", enabled: true },
      ],
    },
    {
      channels: [
        { kind: "web", enabled: true },
        { kind: "voice-ws", enabled: true },
        { kind: "slack", enabled: true },
        { kind: "teams", enabled: false },
        { kind: "discord", enabled: true },
      ],
    },
  ],
  [
    "Guardrails PII, promptInjection, and customProcessors persist deduplicated",
    {
      guardrails: {
        pii: ["iban", "email", "iban", "phone", "secrets"],
        promptInjection: true,
        customProcessors: ["pii-guardrail", "pii-guardrail", "tone-filter"],
      },
    },
    {
      guardrails: {
        pii: ["iban", "email", "phone", "secrets"],
        promptInjection: true,
        customProcessors: ["pii-guardrail", "tone-filter"],
      },
    },
  ],
  [
    "Scorers trim and deduplicate",
    { scorers: [" citation-grounding ", "citation-grounding", "faithfulness"] },
    { scorers: ["citation-grounding", "faithfulness"] },
  ],
  [
    "Schedules persist cron, prompt, and enabled flags",
    {
      schedules: [
        { id: "daily-audit", cron: "0 8 * * 1-5", prompt: "Summarize open alerts", enabled: true },
        { id: "weekly-sync", cron: "0 9 * * 1", prompt: "Audit stale docs", enabled: false },
      ],
    },
  ],
  [
    "Agent runtime MCP servers persist deduplicated",
    {
      mcpServers: [
        {
          id: "crm",
          name: "Customer CRM",
          url: "https://mcp.example.com/crm/sse",
          authEnvVar: "CRM_MCP_TOKEN",
          enabled: true,
        },
        {
          id: "crm",
          name: "Duplicate CRM",
          url: "https://mcp.example.com/dup",
          enabled: false,
        },
      ],
    },
    {
      mcpServers: [
        {
          id: "crm",
          name: "Customer CRM",
          url: "https://mcp.example.com/crm/sse",
          authEnvVar: "CRM_MCP_TOKEN",
          enabled: true,
        },
      ],
    },
  ],
  ["A2A enabled persists cleanly", { a2a: { enabled: true } }],
  ["A2A disabled persists cleanly", { a2a: { enabled: false } }],
])("Mastra capabilities persist and normalize: %s", async (_label, input, expected = input) => {
  await withAgentsDb("cap", async ({ ctrl, mgr, pid }) => {
    const created = await ctrl.createAgent(mgr, pid, {
      name: "Capabilities Agent",
      instructions: "Test Mastra capability persistence.",
    });
    const updated = await ctrl.updateAgent(mgr, pid, created.id, {
      capabilities: { ...DEFAULT_AGENT_CAPABILITIES, ...input },
    });
    expect(updated.capabilities).toMatchObject(expected);
    expect(
      (await ctrl.snapshot(mgr, pid)).agents.find((a) => a.id === created.id)?.capabilities,
    ).toMatchObject(expected);
  });
});

test.each<[string, Record<string, unknown>]>([
  ["unsupported voice mode", { voice: { mode: "telepathy" } }],
  [
    "invalid MCP URL scheme",
    { mcpServers: [{ id: "bad", name: "Bad", url: "file:///etc/passwd", enabled: true }] },
  ],
  [
    "lowercase MCP authEnvVar rejected",
    {
      mcpServers: [
        {
          id: "bad-env",
          name: "Bad Env",
          url: "https://mcp.example.com/sse",
          authEnvVar: "not_upper",
          enabled: true,
        },
      ],
    },
  ],
  ["unknown channel kind", { channels: [{ kind: "telegram", enabled: true }] }],
  ["invalid PII rule", { guardrails: { pii: ["passport"], promptInjection: false } }],
  ["non-boolean promptInjection flag", { guardrails: { pii: ["iban"], promptInjection: "yes" } }],
  ["empty scorer id", { scorers: ["   "] }],
  ["more than 20 scorers", { scorers: Array.from({ length: 21 }, (_, i) => `scorer-${i}`) }],
  [
    "schedule with blank cron",
    { schedules: [{ id: "s1", cron: "   ", prompt: "Run check", enabled: true }] },
  ],
  [
    "schedule with blank prompt",
    { schedules: [{ id: "s1", cron: "0 * * * *", prompt: " ", enabled: true }] },
  ],
  ["non-boolean a2a enabled flag", { a2a: { enabled: "true" } }],
])("Mastra capabilities validation rejects %s", (_label, capabilities) => {
  expect(projectAgentUpdateInput.safeParse({ capabilities }).success).toBe(false);
});

test("Deploy Targets controller rejects unconfigured secret writes, enforces activeKey uniqueness, and serializes concurrent approveAndApply", async () => {
  await withAgentsDb("deploy-lock", async ({ db, mgr, pid, addUser }) => {
    const dev = await addUser("Deploy Dev", "developer", false);
    const unconfigured = createDeployTargetsController({ database: db });
    await expect(
      unconfigured.save(mgr, pid, {
        name: "No Bao Token",
        provider: "cloudflare",
        environment: "staging",
        providerToken: "cf-secret-token",
      }),
    ).rejects.toThrow("Secret storage is not configured; cannot save deploy target credentials");
    await expect(
      unconfigured.save(mgr, pid, {
        name: "No Bao Runtime Secret",
        provider: "kubernetes",
        environment: "staging",
        runtimeSecrets: [{ name: "API_KEY", value: "sec-1" }],
      }),
    ).rejects.toThrow("Secret storage is not configured; cannot save deploy target credentials");

    await db.client`UPDATE kabiro.project SET repository_url='http://forge.local/kabiro/demo.git' WHERE id=${pid}`;
    let planOutcome: "ok" | "failed" = "failed";
    let applyOutcome: "failed" | "uncertain" | "ok" = "failed";
    let applyCalls = 0;
    const controller = createDeployTargetsController({
      database: db,
      kabiroOrigin: "https://kabiro.local",
      runtimeSecret: "test-signing-key",
      secrets: {
        configured: true,
        read: async () => undefined,
        create: async () => {},
      },
      runner: {
        configured: true,
        mode: "kubernetes-pod",
        async execute(req) {
          if (req.mode === "plan") {
            if (planOutcome === "failed") {
              return {
                status: "failed",
                executionMode: "kubernetes-pod",
                error: "pulumi preview failed",
                logs: "",
              };
            }
            return pulumiPlan(false, "pulumi preview ok");
          }
          applyCalls += 1;
          await Bun.sleep(40);
          if (applyOutcome === "failed") {
            return {
              status: "failed",
              executionMode: "kubernetes-pod",
              error: "pulumi up failed",
              logs: "",
            };
          }
          if (applyOutcome === "uncertain") {
            return {
              status: "uncertain",
              executionMode: "kubernetes-pod",
              error: "pulumi up timed out",
              logs: "",
            };
          }
          return pulumiPlan(false, "pulumi up succeeded");
        },
      },
    });

    const target = await controller.save(mgr, pid, {
      name: "Race Target",
      provider: "kubernetes",
      environment: "staging",
    });

    // plan_failed clears activeKey so a retry can immediately plan
    const failedPlan = await controller.plan(dev, pid, target.id);
    expect(failedPlan.state).toBe("plan_failed");

    planOutcome = "ok";
    const readyPlan = await controller.plan(dev, pid, target.id);
    expect(readyPlan.state).toBe("plan_ready");

    // Duplicate active plan for same target is rejected by deploy_promotion_active_key_key
    await expect(controller.plan(dev, pid, target.id)).rejects.toThrow(
      "Another deployment promotion is already active for this target",
    );

    // cancelled clears activeKey
    const cancelled = await controller.cancelPromotion(dev, pid, readyPlan.id);
    expect(cancelled.state).toBe("cancelled");

    // failed apply clears activeKey
    const planForFail = await controller.plan(dev, pid, target.id);
    const failedApply = await controller.approveAndApply(
      dev,
      pid,
      planForFail.id,
      planForFail.planHash ?? "",
    );
    expect(failedApply.promotion.state).toBe("failed");

    // uncertain apply clears activeKey
    applyOutcome = "uncertain";
    const planForUncertain = await controller.plan(dev, pid, target.id);
    const uncertainApply = await controller.approveAndApply(
      dev,
      pid,
      planForUncertain.id,
      planForUncertain.planHash ?? "",
    );
    expect(uncertainApply.promotion.state).toBe("uncertain");

    // Concurrent double-apply race: only 1 caller succeeds and runner spawns once
    applyOutcome = "ok";
    const planForRace = await controller.plan(dev, pid, target.id);
    const beforeRace = applyCalls;
    const settled = await Promise.allSettled([
      controller.approveAndApply(dev, pid, planForRace.id, planForRace.planHash ?? ""),
      controller.approveAndApply(dev, pid, planForRace.id, planForRace.planHash ?? ""),
    ]);
    const wins = settled.filter((r) => r.status === "fulfilled");
    const losses = settled.filter((r) => r.status === "rejected");
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    expect(String((losses[0] as PromiseRejectedResult).reason)).toContain(
      "Promotion is no longer awaiting approval",
    );
    expect(applyCalls - beforeRace).toBe(1);
    expect(
      (wins[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof controller.approveAndApply>>>)
        .value.promotion.state,
    ).toBe("succeeded");

    // succeeded clears activeKey so next plan works
    const afterSuccess = await controller.plan(dev, pid, target.id);
    expect(afterSuccess.state).toBe("plan_ready");
  });
});
