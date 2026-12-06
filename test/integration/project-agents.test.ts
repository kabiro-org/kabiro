import { expect, test } from "bun:test";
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

    // Updating instructions records a new prompt revision
    const revised = await controller.updateAgent(contributor, projectID, created.id, {
      instructions: "Always cite our return policy and escalate above 500 EUR.",
    });
    expect(revised.revisions).toHaveLength(2);
    expect(revised.revisions[1]?.version).toBe(2);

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

    // Developer cannot approve production deploy; Project Manager can
    await expect(
      deployTargets.approveAndApply(developerOnly, projectID, prodPlan.id, prodPlan.planHash ?? ""),
    ).rejects.toThrow(/Project Manager approval/i);

    const applied = await deployTargets.approveAndApply(
      manager,
      projectID,
      prodPlan.id,
      prodPlan.planHash ?? "",
    );
    expect(applied.promotion.state).toBe("succeeded");
    expect(applied.target.lastReleaseVersion).toBe(prodPlan.releaseVersion);

    // 9. Stage 3 isolated Pulumi runner: real plan with drift + uncertain apply recovery + succeeded apply with liveUrls
    await database.client`UPDATE kabiro.project SET repository_url = 'http://forge.local/kabiro/demo.git' WHERE id = ${projectID}`;
    let applyMode: "uncertain" | "ok" = "uncertain";
    const isolatedRunnerTargets = createDeployTargetsController({
      database,
      kabiroOrigin: "https://kabiro.local",
      runner: {
        configured: true,
        mode: "kubernetes-pod",
        async execute(req) {
          if (req.mode === "plan") {
            expect(req.otelEndpoint).toContain("/api/monitoring/hooks/");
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

    await topology.saveBlueprint(developerOnly, projectID, [
      {
        id: "bp:postgres-1",
        catalogId: "postgres",
        kind: "datastore",
        name: "Primary Postgres",
        size: "medium",
        port: 5432,
        connectsTo: [],
      },
      {
        id: "bp:web-1",
        catalogId: "web-service",
        kind: "service",
        name: "Storefront API",
        port: 3000,
        replicas: 2,
        connectsTo: ["bp:postgres-1"],
      },
    ]);
    const bpSnap = await topology.snapshot(developerOnly, projectID);
    expect(bpSnap.blueprintComponents).toHaveLength(2);
    expect(bpSnap.nodes.some((n) => n.id === "bp:postgres-1")).toBe(true);
    expect(bpSnap.edges.some((e) => e.from === "bp:web-1" && e.to === "bp:postgres-1")).toBe(true);
  } finally {
    await database.client.end();
  }
});
