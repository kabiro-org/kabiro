import { expect, test } from "bun:test";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { fixture } from "../fixtures/change-agent-turns";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

test("Requirements entry triggers no unsolicited AI; Interview advances rounds locally and rejects superseded answers", async () => {
  const process = await kabiroProcess();
  const db = process.connect();
  let requests = 0;
  const output = {
    kind: "round",
    message: "Two open decisions",
    questions: [
      {
        type: "single-select" as const,
        prompt: "Who uses this?",
        allowCustom: true,
        options: [
          {
            id: "contributors",
            label: "Product contributors",
            description: "Define requirements.",
          },
          { id: "developers", label: "Developers", description: "Implement requirements." },
        ],
      },
      {
        type: "single-select" as const,
        prompt: "What outcome matters?",
        allowCustom: true,
        options: [
          { id: "clarity", label: "Clear requirements", description: "Explicit intent." },
          { id: "speed", label: "Faster implementation", description: "Less time spent." },
        ],
      },
    ],
    citations: [],
  };
  const model = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const input = (await request.json()) as { stream?: boolean };
      requests++;
      const content = JSON.stringify({ output });
      const base = { id: "owned-round", created: 1, model: "owned-round-model" };
      if (!input.stream)
        return Response.json({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        });
      const sse = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return new Response(
        `${sse({ role: "assistant", content }, null)}${sse({}, "stop")}data: [DONE]\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    },
  });
  const overrides = {
    KABIRO_PLANNING_MODEL_BASE_URL: `http://127.0.0.1:${model.port}/v1`,
    KABIRO_PLANNING_MODEL_API_KEY: "owned-test-token",
    KABIRO_PROJECT_AGENT_MODEL: "owned-round-model",
  };
  const previous = Object.keys(overrides).map((k) => [k, Bun.env[k]] as const);
  Object.assign(Bun.env, overrides);
  try {
    const owned = await fixture(undefined, undefined, db);
    const planning = createPlanningService(db);
    const ticketID = uid();
    const args = {
      id: ticketID,
      projectId: owned.projectID,
      title: "An idea",
      description: "",
      state: "ready" as const,
    };
    await Promise.all([
      planning.createTicket(owned.userID, args),
      planning.createTicket(owned.userID, args),
    ]);
    expect(await db.client`SELECT id FROM kabiro.ticket WHERE id=${ticketID}`).toHaveLength(1);
    await expect(
      planning.createTicket(owned.userID, { ...args, title: "Different" }),
    ).rejects.toThrow("different content");

    const controller = createProjectAgentController(db);
    await controller.recover();
    expect([requests, await controller.get(owned.projectID, ticketID, owned.userID)]).toEqual([
      0,
      null,
    ]);

    const interviewID = uid();
    await controller.message(
      owned.projectID,
      ticketID,
      "Start interview.",
      owned.userID,
      interviewID,
      "requirements-interview",
    );
    await controller.message(
      owned.projectID,
      ticketID,
      "Start interview.",
      owned.userID,
      interviewID,
      "requirements-interview",
    );
    const first = await eventually(
      () => controller.get(owned.projectID, ticketID, owned.userID),
      (v) => v?.turn?.state === "completed" && v.entries.some((e) => e.kind === "question"),
      "Round did not complete",
    );
    const q1 = first?.entries.find((e) => e.kind === "question");
    if (!q1) throw new Error("No first question");
    expect(requests).toBe(1);

    const answerID = uid();
    const answer = { selectedOptionIds: ["contributors"], customText: "" };
    const second = await controller.answer(
      owned.projectID,
      ticketID,
      q1.id,
      answer,
      owned.userID,
      answerID,
    );
    await controller.answer(owned.projectID, ticketID, q1.id, answer, owned.userID, answerID);
    expect([second?.entries.filter((e) => e.kind === "question").length, requests]).toEqual([2, 1]);

    const q2 = second?.entries.filter((e) => e.kind === "question").at(-1);
    if (!q2) throw new Error("Missing next question");
    await controller.message(
      owned.projectID,
      ticketID,
      "Change direction: internal-only",
      owned.userID,
      uid(),
    );
    await expect(
      controller.answer(
        owned.projectID,
        ticketID,
        q2.id,
        { selectedOptionIds: [], customText: "Any" },
        owned.userID,
        uid(),
      ),
    ).rejects.toThrow("direction changed");
    expect(requests).toBe(2);
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete Bun.env[k];
      else Bun.env[k] = v;
    }
    await model.stop(true);
    await db.client.end();
    await process.dispose();
  }
}, 60_000);
