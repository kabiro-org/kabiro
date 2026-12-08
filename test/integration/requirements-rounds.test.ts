import { expect, test } from "bun:test";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import { zeroSchema } from "#zero-schema";
import { zeroServerMutators } from "#zero-schema/server";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/project-agent/controller";
import { fixture } from "../fixtures/change-agent-turns";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

test("Requirements entry is planning only; explicit Interview and round advancement do not replay inference", async () => {
  const process = await kabiroProcess();
  const db = process.connect();
  const question = (
    prompt: string,
    options: { id: string; label: string; description: string }[],
  ) => ({
    type: "single-select" as const,
    prompt,
    options,
    allowCustom: true,
  });
  let requests = 0;
  const output = {
    kind: "round",
    message: "Two open decisions",
    questions: [
      question("Who uses this?", [
        {
          id: "contributors",
          label: "Product contributors",
          description: "People defining requirements.",
        },
        { id: "developers", label: "Developers", description: "People implementing requirements." },
      ]),
      question("What outcome matters?", [
        {
          id: "clarity",
          label: "Clear requirements",
          description: "Make the intended result explicit.",
        },
        {
          id: "speed",
          label: "Faster implementation",
          description: "Reduce time spent on the next task.",
        },
      ]),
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
      const common = { id: "owned-round", created: 1, model: "owned-round-model" };
      if (!input.stream)
        return Response.json({
          ...common,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        });
      const sse = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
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
    const ticketID = uid();
    const zero = zeroDrizzle(zeroSchema, db.db);
    const ctx = { userId: owned.userID, systemManager: false };
    const args = {
      id: ticketID,
      projectId: owned.projectID,
      title: "An idea",
      description: "",
      state: "ready" as const,
    };
    const createTicket = (a = args) =>
      zero.transaction((tx) => zeroServerMutators.tickets.create.fn({ tx, ctx, args: a }));
    await Promise.all([createTicket(), createTicket()]);
    expect(await db.client`SELECT id FROM kabiro.ticket WHERE id=${ticketID}`).toHaveLength(1);
    await expect(createTicket({ ...args, title: "Different text" })).rejects.toThrow(
      "different content",
    );

    const controller = createProjectAgentController(db);
    await controller.recover();
    expect(requests).toBe(0);
    expect(await controller.get(owned.projectID, ticketID, owned.userID)).toBeNull();
    const interviewID = uid();
    const interview = () =>
      controller.message(
        owned.projectID,
        ticketID,
        "Start an AI interview for this Ticket.",
        owned.userID,
        interviewID,
        "requirements-interview",
      );
    await interview();
    await interview();
    const first = await eventually(
      () => controller.get(owned.projectID, ticketID, owned.userID),
      (v) => v?.turn?.state === "completed" && v.entries.some((e) => e.kind === "question"),
      "Round did not complete",
    );
    const firstQuestion = first?.entries.find((e) => e.kind === "question");
    if (!firstQuestion) throw new Error("No first question");
    expect(first?.entries.filter((e) => e.kind === "question")).toHaveLength(1);
    expect(requests).toBe(1);

    const answerID = uid();
    const answer = { selectedOptionIds: ["contributors"], customText: "" };
    const second = await controller.answer(
      owned.projectID,
      ticketID,
      firstQuestion.id,
      answer,
      owned.userID,
      answerID,
    );
    expect(second?.entries.filter((e) => e.kind === "question")).toHaveLength(2);
    expect(requests).toBe(1);
    await controller.answer(
      owned.projectID,
      ticketID,
      firstQuestion.id,
      answer,
      owned.userID,
      answerID,
    );
    expect(requests).toBe(1);
    expect(
      (await controller.get(owned.projectID, ticketID, owned.userID))?.entries.filter(
        (e) => e.kind === "answer",
      ),
    ).toHaveLength(1);
    await controller.recover();
    expect(requests).toBe(1);

    for (const [state, expectedVersion] of [
      ["inbox", 1],
      ["ready", 2],
    ] as const)
      await zero.transaction((tx) =>
        zeroServerMutators.tickets.move.fn({
          tx,
          ctx,
          args: { projectId: owned.projectID, ticketId: ticketID, state, expectedVersion },
        }),
      );
    await controller.recover();
    expect(requests).toBe(1);
    const currentQuestion = second?.entries.filter((e) => e.kind === "question").at(-1);
    if (!currentQuestion) throw new Error("Missing next question");
    await controller.message(
      owned.projectID,
      ticketID,
      "Change direction: this is internal-only",
      owned.userID,
      uid(),
    );
    await expect(
      controller.answer(
        owned.projectID,
        ticketID,
        currentQuestion.id,
        { selectedOptionIds: [], customText: "Product contributors" },
        owned.userID,
        uid(),
      ),
    ).rejects.toThrow("direction changed");
    expect(requests).toBe(2);
    await createProjectAgentController(db).recover();
    expect(requests).toBe(2);

    const retainedID = uid();
    await createTicket({ ...args, id: retainedID, title: "Retained after unavailable model" });
    const connectionKeys = ["KABIRO_PLANNING_MODEL_API_KEY", "KABIRO_MODEL_API_KEY"] as const;
    const savedKeys = connectionKeys.map((k) => [k, Bun.env[k]] as const);
    try {
      for (const k of connectionKeys) Bun.env[k] = "";
      await controller.recover();
      expect(await controller.get(owned.projectID, retainedID, owned.userID)).toBeNull();
      await expect(
        controller.message(
          owned.projectID,
          retainedID,
          "Start an AI interview for this retained Ticket.",
          owned.userID,
          uid(),
          "requirements-interview",
        ),
      ).rejects.toThrow();
      const failed = await eventually(
        () => controller.get(owned.projectID, retainedID, owned.userID),
        (v) => v?.turn?.state === "failed",
        "Missing retained model failure",
      );
      expect(failed?.turn?.state).toBe("failed");
      expect(await db.client`SELECT id FROM kabiro.ticket WHERE id=${retainedID}`).toHaveLength(1);
      expect(requests).toBe(2);
    } finally {
      for (const [k, v] of savedKeys) {
        if (v === undefined) delete Bun.env[k];
        else Bun.env[k] = v;
      }
    }
    await controller.message(
      owned.projectID,
      retainedID,
      "Continue elaborating my retained Ticket",
      owned.userID,
      uid(),
      "requirements-interview",
    );
    expect(requests).toBe(3);
    expect(
      (await controller.get(owned.projectID, retainedID, owned.userID))?.entries.some(
        (e) => e.kind === "question",
      ),
    ).toBe(true);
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
