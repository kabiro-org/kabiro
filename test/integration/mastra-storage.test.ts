import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import { authUser } from "#db/schema";
import { createOrchestratorTriggerRouter } from "../../apps/kabiro/src/agents/agent/triggers";
import { createWorkerWatchdog } from "../../apps/kabiro/src/agents/agent/watchdog";
import { createMastraRuntime } from "../../apps/kabiro/src/agents/mastra/runtime";
import { MASTRA_PG_SCHEMA } from "../../apps/kabiro/src/agents/mastra/storage";
import { generateProjectResponse } from "../../apps/kabiro/src/agents/project-agent/adapter";
import { createProjectStreamRuntime } from "../../apps/kabiro/src/agents/project-agent/stream-runtime";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("Mastra PostgresStore persists workflow snapshots exclusively inside the isolated mastra schema", async () => {
  const isolated = await kabiroProcess();
  const database = isolated.connect();
  const runtime = createMastraRuntime({
    connectionString: isolated.databaseURL,
    schemaName: MASTRA_PG_SCHEMA,
    maxConnections: 2,
  });
  try {
    const storage = await runtime.getStorage();
    expect(storage).toBeDefined();
    if (!storage) throw new Error("Expected PostgresStore");

    const step = createStep({
      id: "plan",
      inputSchema: z.object({ topic: z.string() }),
      outputSchema: z.object({ summary: z.string() }),
      execute: async ({ inputData }) => ({ summary: `Planned ${inputData.topic}` }),
    });
    const workflow = createWorkflow({
      id: "kabiro-mastra-storage-test",
      inputSchema: z.object({ topic: z.string() }),
      outputSchema: z.object({ summary: z.string() }),
    })
      .then(step)
      .commit();

    const runId = `test-run:${crypto.randomUUID()}`;
    const mastra = runtime.createHost({ workflows: { test: workflow }, storage });
    const run = await mastra.getWorkflow("test").createRun({ runId });
    const result = await run.start({ inputData: { topic: "wiki" } });
    expect(result.status).toBe("success");

    const workflowStore = await storage.getStore("workflows");
    const persisted = await workflowStore?.getWorkflowRunById({
      runId,
      workflowName: "kabiro-mastra-storage-test",
    });
    expect(persisted?.runId).toBe(runId);

    const leakedKabiroTables = await database.client<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema IN ('kabiro', 'auth') AND table_name LIKE 'mastra_%'
    `;
    expect([...leakedKabiroTables]).toEqual([]);

    const [snapshotOptions] = await database.client<{ reloptions: string[] | null }[]>`
      SELECT c.reloptions
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${MASTRA_PG_SCHEMA} AND c.relname = 'mastra_workflow_snapshot'
    `;
    expect(snapshotOptions?.reloptions ?? []).toContain("autovacuum_vacuum_scale_factor=0.01");

    // Verify durable Project Agent execution with structured output + resumable observer
    const releaseTail = Promise.withResolvers<void>();
    const prefixPublished = Promise.withResolvers<void>();
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            async start(controller) {
              const emit = (content: string, finished = false) =>
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      id: "durable-project-turn",
                      object: "chat.completion.chunk",
                      created: 1,
                      model: "owned-durable",
                      choices: [
                        {
                          index: 0,
                          delta: finished ? {} : { role: "assistant", content },
                          finish_reason: finished ? "stop" : null,
                        },
                      ],
                    })}\n\n`,
                  ),
                );
              emit('{"output":{"kind":"answer","message":"**Durable**');
              await releaseTail.promise;
              emit(' research","citations":[]}}');
              emit("", true);
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const streamRuntime = createProjectStreamRuntime({ runtime });
    const durableRunId = crypto.randomUUID();
    const observedParts: string[] = [];
    const replayed = Promise.withResolvers<void>();
    try {
      const pending = generateProjectResponse({
        runId: durableRunId,
        streamRuntime,
        durableCheckpoints: true,
        mode: "plan",
        modelId: "owned-durable",
        connection: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "owned" },
        prompt: "Check durable execution",
        history: [],
        signal: AbortSignal.timeout(10_000),
        research: {
          search: async () => [],
          read: async () => {
            throw new Error("Unused");
          },
        },
        answerText: async () => {
          prefixPublished.resolve();
        },
      });
      void pending.catch(() => {});
      await prefixPublished.promise;

      const observation = streamRuntime.observeAnswerText(durableRunId, {
        signal: AbortSignal.timeout(10_000),
        onText: (text) => {
          observedParts.push(text);
          if (text === "**Durable**") replayed.resolve();
        },
      });
      await replayed.promise;
      releaseTail.resolve();

      const [answer] = await Promise.all([pending, observation]);
      expect(answer).toMatchObject({ kind: "answer", message: "**Durable** research" });
      expect(observedParts.at(-1)).toBe("**Durable** research");
    } finally {
      releaseTail.resolve();
      await streamRuntime.shutdown();
      await provider.stop(true);
    }
  } finally {
    await runtime.shutdown();
    await database.client.end();
    await isolated.dispose();
  }
}, 60_000);

test("Worker Watchdog skips idle projects with zero LLM calls and escalates stalled workers once", async () => {
  const isolated = await kabiroProcess();
  const database = isolated.connect();
  try {
    const userID = crypto.randomUUID();
    const projectID = crypto.randomUUID();
    const ticketID = crypto.randomUUID();
    const revisionID = crypto.randomUUID();
    const approvalID = crypto.randomUUID();
    const changeID = crypto.randomUUID();
    const orchConvID = crypto.randomUUID();
    const turnID = crypto.randomUUID();
    const ownerToken = crypto.randomUUID();

    await database.db
      .insert(authUser)
      .values({ id: userID, email: "watch@example.invalid", name: "Watchdog User" });
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES (${projectID},${`watch-${projectID.slice(0, 8)}`},'Watchdog Project','https://example.invalid/watch.git','main','.kabiro/actor-template.json',${userID})`;
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES (${ticketID},${projectID},'Export Timeout','Fix timeout in export tests','ready',${userID})`;
    await database.client`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by)
      VALUES (${revisionID},${ticketID},1,'Fix export timeout',${createHash("sha256").update("Fix export timeout").digest("hex")},${userID})`;
    await database.client`UPDATE kabiro.ticket
      SET requirement_approval_id=${approvalID},approved_requirement_revision_id=${revisionID},requirement_approved_by=${userID},requirement_approved_at=now()
      WHERE id=${ticketID}`;
    await database.client`INSERT INTO kabiro.change(id,project_id,ticket_id,requirement_approval_id,branch_name,base_sha,state,created_by)
      VALUES (${changeID},${projectID},${ticketID},${approvalID},'kabiro/change-0123456789ab',${"a".repeat(40)},'active',${userID})`;
    await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode)
      VALUES (${orchConvID},${projectID},NULL,${userID},'plan')`;

    let evaluations = 0;
    const watchdog = createWorkerWatchdog({
      database,
      modelSettings: {
        resolve: async () => "watchdog-test-model",
      } as never,
      modelConnections: {
        reference: async () => ({ connectionID: crypto.randomUUID(), version: 1 }),
        resolve: async () => ({ baseURL: "http://127.0.0.1:1/v1", apiKey: "owned" }),
      } as never,
      retainedMessages: async () => ({
        messages: [{ role: "assistant", text: "Retrying export.test.ts: timeout on port 4173" }],
        messagesAvailable: true,
      }),
      isClosed: () => false,
      signal: AbortSignal.timeout(10_000),
      stallThresholdMs: 60_000,
      cooldownMs: 600_000,
      evaluate: async () => {
        evaluations++;
        return {
          verdict: "looping",
          reason: "Repeating the same port 4173 timeout in export.test.ts.",
        };
      },
    });

    // Idle fast-path: no stalled running turns yet -> 0 evaluations.
    expect(await watchdog.sweep()).toEqual({ checked: 0, escalated: 0 });
    expect(evaluations).toBe(0);

    // Insert a running build turn started 12 minutes ago.
    await database.client`INSERT INTO kabiro.agent_turn(
      id,command_id,project_id,ticket_id,conversation_id,change_id,created_by,input,authority,state,owner_token,owner_expires_at,meta,created_at,updated_at
    ) VALUES (
      ${turnID},${crypto.randomUUID()},${projectID},${ticketID},NULL,${changeID},${userID},
      ${JSON.stringify({ kind: "change-start", commandId: crypto.randomUUID() })}::jsonb,
      ${JSON.stringify({ mode: "build", modelId: "build-model", skillRevisionIds: [], requirementRevisionId: revisionID })}::jsonb,
      'running',${ownerToken},now()+interval '5 minutes',
      ${JSON.stringify({ inputDigest: "c".repeat(64) })}::jsonb,
      now()-interval '12 minutes',now()-interval '12 minutes'
    )`;

    // First sweep detects the stall and posts one blocked gate broadcast.
    expect(await watchdog.sweep()).toEqual({ checked: 1, escalated: 1 });
    expect(evaluations).toBe(1);

    // Second sweep respects cooldown -> 0 evaluations.
    expect(await watchdog.sweep()).toEqual({ checked: 0, escalated: 0 });
    expect(evaluations).toBe(1);

    const broadcasts = await database.client<{ payload: Record<string, unknown>; body: string }[]>`
      SELECT payload, body FROM kabiro.conversation_entry WHERE conversation_id = ${orchConvID}`;
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.payload["workerBroadcast"]).toMatchObject({
      ticketId: ticketID,
      gate: "blocked",
      gateKey: `watchdog:${turnID}:looping`,
    });

    // Forgejo Trigger & Thread-Subscription Router:
    // 1. Bot/self comments are dropped deterministically.
    // 2. Human PR review feedback on a subscribed active branch routes directly to the Worker.
    // 3. PR approval & merge broadcast clean Chief-of-Staff gates to the Orchestrator.
    const routedCalls: { changeID: string; text: string; commandID: string }[] = [];
    const triggers = createOrchestratorTriggerRouter({
      database,
      forgeOwner: "kabiro-mutation",
      promptWorker: async (cID, text, _uID, commandID) => {
        routedCalls.push({ changeID: cID, text, commandID });
      },
    });
    expect(
      await triggers.handleForgeEvent({
        projectID,
        event: "pull_request_review_comment",
        deliveryID: "d-bot",
        payload: {
          sender: { login: "kabiro-mutation" },
          pull_request: { number: 7, head: { ref: "kabiro/change-0123456789ab" } },
          comment: { id: 1, body: "Automated bot note" },
        },
      }),
    ).toEqual({ disposition: "ignored" });
    expect(routedCalls).toHaveLength(0);

    expect(
      await triggers.handleForgeEvent({
        projectID,
        event: "pull_request_review_rejected",
        deliveryID: "d-review-1",
        payload: {
          sender: { login: "max" },
          pull_request: { number: 7, head: { ref: "kabiro/change-0123456789ab" } },
          review: { id: 42, content: "Please handle null timeout cleanly." },
        },
      }),
    ).toEqual({ disposition: "routed" });
    expect(routedCalls).toHaveLength(1);
    expect(routedCalls[0]?.changeID).toBe(changeID);
    expect(routedCalls[0]?.text).toContain("Please handle null timeout cleanly.");

    expect(
      await triggers.handleForgeEvent({
        projectID,
        event: "pull_request_review_approved",
        deliveryID: "d-approve-1",
        payload: {
          sender: { login: "max" },
          pull_request: { number: 7, head: { ref: "kabiro/change-0123456789ab" } },
        },
      }),
    ).toEqual({ disposition: "broadcast" });

    expect(
      await triggers.handleForgeEvent({
        projectID,
        event: "pull_request",
        deliveryID: "d-merge-1",
        payload: {
          action: "closed",
          sender: { login: "max" },
          pull_request: { number: 7, merged: true, head: { ref: "kabiro/change-0123456789ab" } },
        },
      }),
    ).toEqual({ disposition: "broadcast" });

    const allBroadcasts = await database.client<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM kabiro.conversation_entry WHERE conversation_id = ${orchConvID} ORDER BY ordinal ASC`;
    expect(
      allBroadcasts.map((row) => (row.payload["workerBroadcast"] as { gate: string }).gate),
    ).toEqual(["blocked", "ready-for-review", "delivered"]);
  } finally {
    await database.client.end();
    await isolated.dispose();
  }
}, 60_000);
