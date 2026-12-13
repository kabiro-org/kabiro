import { afterEach, describe, expect, test } from "bun:test";
import type { ProjectAgentOutput } from "#domain/conversation";
import { planningDesign, planningProduct } from "../../../../../test/fixtures/technical-planning";
import type { ConversationEntry } from "../conversations/store";
import { nativeInputSize } from "../models/execution-policy";
import { starterSkills } from "../skills/starters";
import { generateProjectResponse } from "./adapter";
import { compactResearchPrompt, createResearchContextProcessor } from "./research-service";
import { createProjectStreamRuntime } from "./stream-runtime";
import { ProjectAgentOutputError } from "./structured-output";

const requirementsInterviewSkill = (() => {
  const skill = starterSkills[0]?.content;
  if (!skill) throw new Error("Missing requirements-interview starter skill");
  return skill;
})();

type ReqOpts = Parameters<typeof generateProjectResponse>[0];
type Obj = Record<string, unknown>;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const serve = (fn: (req: Request, step: number) => Response | Promise<Response>) => {
  let hits = 0;
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => fn(r, ++hits) });
  cleanups.push(() => s.stop(true));
  return { url: `http://127.0.0.1:${s.port}/v1`, hits: () => hits };
};
const unusedRead = async () => {
  throw new Error("Unused");
};
const baseRes: ReqOpts["research"] = { search: async () => [], read: unusedRead };
const callAgent = (baseURL: string, over: Partial<ReqOpts> = {}) =>
  generateProjectResponse({
    mode: "plan",
    modelId: "owned-model",
    connection: { baseURL, apiKey: "owned-test-token" },
    prompt: "Say hello",
    history: [],
    signal: AbortSignal.timeout(5000),
    research: baseRes,
    ...over,
  });
const fnCall = (id: string, name: string, args: unknown) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const chunk = (model: string, delta: Obj, finish: string | null = null, usage?: Obj) => ({
  id: `c-${model}`,
  object: "chat.completion.chunk",
  created: 1,
  model,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {}),
});
const sse = (evts: unknown[], done = true) =>
  new Response(
    `${evts.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}${done ? "data: [DONE]\n\n" : ""}`,
    { headers: { "content-type": "text/event-stream" } },
  );
const sseStream = (
  run: (emit: (e: unknown) => void, raw: (s: string) => void) => Promise<void>,
) => {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(c) {
        const raw = (s: string) => c.enqueue(enc.encode(s));
        await run((e) => raw(`data: ${JSON.stringify(e)}\n\n`), raw);
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};
const chatReply = (
  model: string,
  o: { content?: string; tool_calls?: Obj[] },
  stream?: unknown,
) => {
  const fin = o.tool_calls ? "tool_calls" : "stop";
  const msg = o.tool_calls
    ? { role: "assistant", content: null, tool_calls: o.tool_calls }
    : { role: "assistant", content: o.content ?? "" };
  if (!stream)
    return Response.json({
      id: `chat-${model}`,
      object: "chat.completion",
      created: 1,
      model,
      choices: [{ index: 0, message: msg, finish_reason: fin }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    });
  const delta = o.tool_calls
    ? { role: "assistant", tool_calls: o.tool_calls.map((c, index) => ({ ...c, index })) }
    : { role: "assistant", content: o.content ?? "" };
  return sse([chunk(model, delta), chunk(model, {}, fin)]);
};
const rMsg = (text: string, id = "msg-owned") => ({
  type: "message",
  id,
  role: "assistant",
  content: [{ type: "output_text", annotations: [], text }],
});
const rUsage = {
  input_tokens: 20,
  output_tokens: 10,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 2 },
};
const rJson = (model: string, output: unknown[], extra: Obj = {}) =>
  Response.json({
    id: `r-${model}`,
    created_at: 1,
    model,
    status: "completed",
    output,
    usage: rUsage,
    ...extra,
  });
const rDelta = (delta: string) => ({
  type: "response.output_text.delta",
  item_id: "msg-owned",
  output_index: 0,
  delta,
});
const lunaSSE = (
  model: string,
  item: Obj,
  doneItem: Obj,
  runDeltas: (emitDelta: (s: string) => void) => Promise<void> | void,
  usage: Obj = rUsage,
) =>
  sseStream(async (emit) => {
    emit({ type: "response.created", response: { id: "r1", created_at: 1, model } });
    emit({ type: "response.output_item.added", output_index: 0, item });
    await runDeltas((s) => emit(rDelta(s)));
    emit({ type: "response.output_item.done", output_index: 0, item: doneItem });
    emit({ type: "response.completed", response: { usage } });
  });
const chatStream = (
  model: string,
  run: (send: (c: string) => void) => Promise<void>,
  usage?: Obj,
) =>
  sseStream(async (emit, raw) => {
    await run((c) => emit(chunk(model, { role: "assistant", content: c })));
    emit(chunk(model, {}, "stop", usage));
    raw("data: [DONE]\n\n");
  });
const codeRes = (
  projectID: string,
  commitSha: string,
  paths: (q: string) => string[],
  readBody: (path: string) => string | Promise<string>,
  authorize?: () => Promise<void>,
): ReqOpts["research"] => ({
  ...baseRes,
  ...(authorize ? { authorize } : {}),
  code: {
    projectID,
    paths: async (q) => ({ commitSha, paths: paths(q), truncated: false }),
    read: async (input) => ({
      ...input,
      body: await readBody(input.path),
      truncated: false,
      url: `https://forge.invalid/${input.path}`,
    }),
  },
});
const outJson = (output: Obj) => JSON.stringify({ output });
const ansJson = (message: string, citations: unknown[] = []) =>
  outJson({ kind: "answer", message, citations });
const designJson = (message: string, citations: unknown[] = []) =>
  outJson({
    kind: "technical-design",
    message,
    design: { ...planningDesign, diagrams: [] },
    citations,
  });
const techCtx = (sourceCommit: string) => ({
  requirementRevisionId: crypto.randomUUID(),
  documentId: null,
  previousDesignId: null,
  sourceCommit,
});
const codeCite = (id: string, commitSha: string, path: string, reference?: null) => ({
  source: "code",
  id,
  label: path,
  commitSha,
  path,
  ...(reference === null ? { reference } : {}),
});
const mkEntry = (ordinal: number, v: Partial<ConversationEntry> = {}): ConversationEntry => ({
  id: crypto.randomUUID(),
  ordinal,
  actor: "project-agent",
  kind: "agent-message",
  mode: "plan",
  body: "",
  payload: {},
  citations: [],
  inReplyToEntryId: null,
  requirementRevisionId: null,
  createdAt: "2026-10-13T00:00:00Z",
  ...v,
});

test("preserves structured context, sends current input once, and checks technical design prompt", async () => {
  let cap = "";
  const s1 = serve(async (req) => {
    cap = JSON.stringify(((await req.json()) as Obj)["messages"]);
    return chatReply("owned-context", { content: ansJson("Local.") });
  });
  const opts = [
    { id: "a", label: "A", description: "OPTION_SEMANTICS_REQUIRED" },
    { id: "b", label: "B", description: "Other" },
  ];
  const q = mkEntry(1, {
    kind: "question",
    body: "Choose A or B",
    payload: {
      question: {
        type: "single-select",
        prompt: "Choose A or B",
        allowCustom: true,
        options: opts,
      },
    },
  });
  const reqPayload = {
    requirement: {
      summary: "PROPOSAL_SCOPE_REQUIRED",
      acceptanceCriteria: ["Read-only"],
      nonGoals: [],
    },
  };
  const history = [
    q,
    mkEntry(2, {
      kind: "answer",
      actor: "user",
      body: "A",
      inReplyToEntryId: q.id,
      payload: { answer: { selectedOptionIds: ["a"], customText: "" } },
    }),
    ...Array.from({ length: 26 }, (_, i) => mkEntry(i + 3, { body: "Chatter" })),
    mkEntry(29, { kind: "requirement", body: "Proposal", payload: reqPayload }),
    mkEntry(30, { kind: "user-message", actor: "user", body: "CURRENT_UNIQUE_INPUT" }),
  ];
  await callAgent(s1.url, { modelId: "owned-context", prompt: "CURRENT_UNIQUE_INPUT", history });
  const ctxNeedles = [
    "OPTION_SEMANTICS_REQUIRED",
    q.id,
    "PROPOSAL_SCOPE_REQUIRED",
    "Write for the next decision",
    "Do not repeat the Ticket, question or supplied context",
    "typically 3–6 concise, independently verifiable criteria",
  ];
  for (const s of ctxNeedles) expect(cap).toContain(s);
  expect(cap.split("CURRENT_UNIQUE_INPUT")).toHaveLength(2);

  let langCap = "";
  const langSrv = serve(async (req) => {
    langCap = JSON.stringify(((await req.json()) as Obj)["messages"] ?? []);
    return chatReply("owned-locale", { content: ansJson("OK.") });
  });
  for (const [locale, expectedNeedle] of [
    ["de", "strictly in German (Deutsch)"],
    ["en", "strictly in English"],
    [undefined, "in the user's language"],
  ] as const) {
    await callAgent(langSrv.url, {
      modelId: "owned-locale",
      ...(locale ? { responseLocale: locale } : {}),
    });
    expect(langCap).toContain(expectedNeedle);
  }

  let techCap = "";
  const commit = "b".repeat(40);
  const projectID = crypto.randomUUID();
  const s2 = serve(async (req) => {
    techCap = JSON.stringify(((await req.json()) as Obj)["messages"] ?? []);
    return chatReply("owned-coding", {
      content: designJson("Ready.", [codeCite(projectID, commit, "src/invoices.ts", null)]),
    });
  });
  const res = await callAgent(s2.url, {
    modelId: "owned-coding",
    technicalPlanning: techCtx(commit),
    previousTechnicalDesign: {
      design: JSON.stringify(planningDesign),
      previousRequirement: JSON.stringify(planningProduct),
    },
    prompt: "Prepare the technical design.",
    research: codeRes(
      projectID,
      commit,
      () => ["src/invoices.ts"],
      () => "1: export async function authorizedInvoices() {}",
    ),
  });
  expect(res.kind).toBe("technical-design");
  const techNeedles = [
    "self-grill internally",
    "readable in ~30 seconds",
    "Scope sizing:",
    "2–4 concise bullets",
    "file-by-file change plan",
    "at most 2–4 terse",
    "default to [] (empty array)",
    "Omit (empty array) for single-module, single-package, UI/CSS, or straightforward changes",
    "edit inline or reply in chat with adjustments",
    "When revising an existing design",
    "Delta-first update mode",
    "WITHOUT re-researching unchanged files",
  ];
  for (const s of techNeedles) expect(techCap).toContain(s);
});

test.each([
  ["openai", "gpt-6-luna"],
  ["openai", "owned-chat-model"],
  ["anthropic", "owned-messages-model"],
  ["deepseek", "owned-deepseek-model"],
] as const)(
  "native %s/%s Interview uses Ticket provenance and loaded guidance",
  async (provider, modelId) => {
    const [sourceID, skillID, reqID, optID, manID] = Array.from({ length: 5 }, () =>
      crypto.randomUUID(),
    );
    let schemaText = "";
    const qOpts = [
      { id: "h", label: "Header", description: "Top." },
      { id: "m", label: "Menu", description: "Actions." },
    ];
    const round = outJson({
      kind: "round",
      message: "One decision.",
      questions: [{ type: "single-select", prompt: "Where?", options: qOpts, allowCustom: true }],
      citations: [{ source: "ticket", id: sourceID, label: "Account summary", reference: null }],
    });
    const s = serve(async (req) => {
      const b = (await req.json()) as {
        text?: { format: { schema: unknown } };
        response_format?: { json_schema?: { schema: unknown } };
        messages?: unknown;
        input?: unknown;
        system?: unknown;
      };
      schemaText = JSON.stringify(
        b.text?.format.schema ?? b.response_format?.json_schema?.schema ?? {},
      );
      const raw = JSON.stringify([b.messages, b.input, b.system]);
      expect(raw).toContain("REQUIRED_GUIDANCE_ALREADY_LOADED");
      expect(raw).not.toContain("OPTIONAL_GUIDANCE_NOT_PRELOADED");
      expect(raw).not.toContain("MANUAL_GUIDANCE_NOT_AUTOLOADED");
      expect(raw).toContain(requirementsInterviewSkill.instructions.replaceAll("\n", "\\n"));
      expect(raw).toContain(
        requirementsInterviewSkill.references[0]?.body.replaceAll("\n", "\\n") ?? "missing",
      );
      if (provider === "anthropic")
        return Response.json({
          id: "m1",
          type: "message",
          role: "assistant",
          model: modelId,
          content: [{ type: "text", text: round }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        });
      return modelId === "gpt-6-luna"
        ? rJson(modelId, [rMsg(round, "m1")])
        : chatReply(modelId, { content: round });
    });
    const mkSk = (id: string, key: string, instructions: string, manualOnly?: boolean) => ({
      id,
      revision: 1,
      digest: "b".repeat(64),
      content: {
        ...requirementsInterviewSkill,
        references: [],
        key,
        instructions,
        ...(manualOnly ? { manualOnly } : {}),
      },
    });
    const out = await callAgent(s.url, {
      requirementsInterview: true,
      modelId,
      connection: { provider, baseURL: s.url, apiKey: "owned-test-token" },
      prompt: "Clarify Ticket.",
      skills: [
        {
          id: skillID ?? "",
          revision: 1,
          digest: "a".repeat(64),
          content: requirementsInterviewSkill,
        },
        mkSk(reqID ?? "", "mandatory", "REQUIRED_GUIDANCE_ALREADY_LOADED"),
        mkSk(optID ?? "", "optional", "OPTIONAL_GUIDANCE_NOT_PRELOADED"),
        mkSk(manID ?? "", "manual", "MANUAL_GUIDANCE_NOT_AUTOLOADED", true),
      ],
      requiredSkillRevisionIds: [reqID ?? "", manID ?? ""],
      skillsLoaded: async (ids) => {
        expect([ids, s.hits()]).toEqual([[skillID ?? "", reqID ?? ""], 0]);
      },
    });
    expect([out.kind, s.hits()]).toEqual(["round", 1]);
    expect(out.citations).toEqual([
      { source: "ticket", id: sourceID ?? "", label: "Account summary" },
    ]);
    const schemas: Obj[] = [];
    const walk = (v: unknown) => {
      if (!v || typeof v !== "object") return;
      const obj = v as Obj;
      const p = obj["properties"] as
        | Record<string, { enum?: string[]; const?: string }>
        | undefined;
      if (p && (p["source"]?.enum?.includes("ticket") || p["source"]?.const === "ticket"))
        schemas.push(p);
      for (const c of Object.values(obj)) Array.isArray(c) ? c.forEach(walk) : walk(c);
    };
    walk(JSON.parse(schemaText));
    if (modelId === "gpt-6-luna") expect(schemas.length).toBeGreaterThan(0);
    for (const p of schemas) expect(["commitSha" in p, "path" in p]).toEqual([false, false]);
  },
);

test("Luna Responses reasoning/tools/store=false, batched memoized research, and planning step budget", async () => {
  const lunaReqs: Obj[] = [];
  let searches = 0;
  const src1 = crypto.randomUUID();
  const lunaOut = ansJson("Drafts stay private.", [
    { source: "knowledge", id: src1, label: "Drafts" },
  ]);
  const sLuna = serve(async (req, step) => {
    expect(new URL(req.url).pathname).toBe("/v1/responses");
    const b = (await req.json()) as Obj;
    lunaReqs.push(b);
    const call = step === 1;
    const fcArgs = JSON.stringify({ query: "draft", source: "knowledge" });
    const item = call
      ? { type: "function_call", id: "fc", call_id: "c1", name: "searchProject", arguments: fcArgs }
      : { type: "message", id: "msg-owned" };
    const done = call ? item : rMsg(lunaOut);
    if (!b["stream"]) return rJson("gpt-6-luna", [done]);
    return lunaSSE("gpt-6-luna", item, done, (emitDelta) => {
      if (!call) emitDelta(lunaOut);
    });
  });
  const o1 = await callAgent(sLuna.url, {
    modelId: "gpt-6-luna",
    prompt: "Drafts?",
    research: {
      search: async (_q, src) => {
        expect(src).toBe("knowledge");
        searches++;
        return [{ source: "knowledge", id: src1, label: "Drafts", excerpt: "Private." }];
      },
      read: unusedRead,
    },
  });
  expect([o1.kind, searches, lunaReqs.length]).toEqual(["answer", 1, 2]);
  for (const b of lunaReqs) {
    expect(b["reasoning"]).toMatchObject({ effort: "low" });
    expect(b["store"]).toBe(false);
    expect((b["tools"] as { name: string }[]).map((t) => t.name)).toEqual([
      "searchProject",
      "readProject",
    ]);
  }

  let loads = 0;
  let auths = 0;
  const queries: string[] = [];
  const sampleQ = ["same", " same ", "ｓａｍｅ", "İ", "i\u0307"];
  const calls16 = Array.from({ length: 16 }, (_, i) =>
    fnCall(`c-${i}`, "searchProject", { query: i < 5 ? sampleQ[i] : `q-${i}` }),
  );
  const sBatch = serve(async (req, step) => {
    const stream = ((await req.json()) as Obj)["stream"];
    return chatReply(
      "owned-model",
      step === 1 ? { tool_calls: calls16 } : { content: ansJson("Done") },
      stream,
    );
  });
  const o2 = await callAgent(sBatch.url, {
    prompt: "Research",
    research: {
      authorize: async () => {
        auths++;
      },
      search: async (q) => {
        loads++;
        queries.push(q);
        return [{ source: "ticket", id: src1, label: "O", excerpt: "K" }];
      },
      read: unusedRead,
    },
  });
  const sameCount = queries.filter((q) => q.normalize("NFKC").trim() === "same").length;
  expect([o2.kind, loads, sameCount, auths, sBatch.hits()]).toEqual(["answer", 14, 1, 18, 2]);
  expect([queries.includes("İ"), queries.includes("i\u0307")]).toEqual([true, true]);

  const planReqs: Obj[] = [];
  const sPlan = serve(async (req) => {
    const b = (await req.json()) as Obj;
    const step = planReqs.push(b) - 1;
    const reply =
      b["tool_choice"] === "none"
        ? { content: ansJson("Synthesized.") }
        : { tool_calls: [fnCall(`s-${step}`, "searchProject", { query: `t-${step}` })] };
    return chatReply("owned-plan", reply);
  });
  const o3 = await callAgent(sPlan.url, {
    modelId: "owned-plan",
    prompt: "Auth?",
    research: {
      search: async (q) => [{ source: "knowledge", id: src1, label: q, excerpt: "O" }],
      read: unusedRead,
    },
  });
  const firstSys = JSON.stringify(planReqs[0]?.["messages"] ?? []);
  expect([o3.kind, o3.message, planReqs.length, planReqs.at(-1)?.["tool_choice"]]).toEqual([
    "answer",
    "Synthesized.",
    20,
    "none",
  ]);
  expect(firstSys).toContain("Batch independent lookups in parallel");
  expect(firstSys).not.toContain("@startuml");
});

test("stream coalesces bursts, throttles authorize, and never exposes partial planning outputs", async () => {
  const release = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const burstParts: string[] = [];
  const sBurst = serve(() =>
    chatStream("owned-stream", async (send) => {
      send('{"output":{"kind":"answer","message":"First');
      await release.promise;
      for (let i = 0; i < 100; i++) send(" x");
      send(' Tail","citations":[]}}');
    }),
  );
  const pBurst = callAgent(sBurst.url, {
    modelId: "owned-stream",
    answerText: async (t) => {
      burstParts.push(t);
      first.resolve();
    },
  });
  void pBurst.catch(() => {});
  try {
    await first.promise;
    expect(burstParts).toEqual(["First"]);
    release.resolve();
    const res = await pBurst;
    const exp = `First${" x".repeat(100)} Tail`;
    expect([burstParts.at(-1), res.message, burstParts.length < 15]).toEqual([exp, exp, true]);
  } finally {
    release.resolve();
    await pBurst.catch(() => {});
  }

  let authCalls = 0;
  const authParts: string[] = [];
  const sAuth = serve(() =>
    chatStream("owned-stream", async (send) => {
      send('{"output":{"kind":"answer","message":"Chunk0');
      for (let i = 1; i <= 4; i++) {
        await Bun.sleep(50);
        send(` Chunk${i}`);
      }
      send('","citations":[]}}');
    }),
  );
  const rAuth = await callAgent(sAuth.url, {
    modelId: "owned-stream",
    research: {
      ...baseRes,
      authorize: async () => {
        authCalls++;
      },
    },
    answerText: async (t) => {
      authParts.push(t);
    },
  });
  expect([rAuth.kind, rAuth.message, authParts.length >= 4, authCalls]).toEqual([
    "answer",
    "Chunk0 Chunk1 Chunk2 Chunk3 Chunk4",
    true,
    2,
  ]);

  const req = { summary: "Read-only", acceptanceCriteria: ["Show account"], nonGoals: [] };
  const mkMem = (key: string) => ({
    key,
    existingTicketId: null,
    expectedVersion: null,
    title: `Show ${key}`,
    description: "Read-only",
    requirement: req,
    dependsOn: [],
  });
  const outs: ProjectAgentOutput[] = [
    {
      kind: "question",
      message: "Choose",
      question: { type: "free-text", prompt: "Who?", placeholder: "Audience" },
      citations: [],
    },
    {
      kind: "requirement",
      message: "Ready",
      ticket: { title: "Account", description: "Read-only" },
      requirement: req,
      citations: [],
    },
    {
      kind: "epic",
      message: "Group",
      proposal: {
        epic: { title: "Account", description: "Views" },
        members: ["name", "email"].map(mkMem),
      },
      citations: [],
    },
  ];
  for (const output of outs) {
    const parts: string[] = [];
    const srv = serve(() =>
      chatReply("owned-stream", { content: JSON.stringify({ output }) }, true),
    );
    const r = await callAgent(srv.url, {
      modelId: "owned-stream",
      answerText: async (t) => {
        parts.push(t);
      },
    });
    expect([r.kind, parts]).toEqual([output.kind, []]);
  }
});

test.each(["owned-stream", "gpt-6-luna"])(
  "native %s delivers answer text before completion",
  async (modelId) => {
    const release = Promise.withResolvers<void>();
    const firstText = Promise.withResolvers<string>();
    const parts: string[] = [];
    let finished = false;
    const prefix = '{"output":{"kind":"answer","message":"Hello';
    const suffix = ' world","citations":[]}}';
    const luna = modelId === "gpt-6-luna";
    const s = serve(async (req) => {
      const b = (await req.json()) as Obj;
      if (!b["stream"]) {
        await release.promise;
        return chatReply(modelId, { content: prefix + suffix });
      }
      if (luna)
        return lunaSSE(
          modelId,
          { type: "message", id: "msg-owned" },
          rMsg(prefix + suffix),
          async (emitDelta) => {
            emitDelta(prefix);
            await release.promise;
            emitDelta(suffix);
          },
          { input_tokens: 10, output_tokens: 5 },
        );
      return chatStream(
        modelId,
        async (send) => {
          send(prefix);
          await release.promise;
          send(suffix);
        },
        { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      );
    });
    const pending = callAgent(s.url, {
      modelId,
      answerText: async (t) => {
        parts.push(t);
        firstText.resolve(t);
      },
    }).finally(() => {
      finished = true;
    });
    void pending.catch(() => {});
    try {
      const live = await Promise.race([
        firstText.promise,
        Bun.sleep(700).then(() => {
          throw new Error("No live text");
        }),
      ]);
      expect([live, finished]).toEqual(["Hello", false]);
      release.resolve();
      const res = await pending;
      expect([res.kind, res.message, parts.at(-1), s.hits()]).toEqual([
        "answer",
        "Hello world",
        "Hello world",
        1,
      ]);
    } finally {
      release.resolve();
      await pending.catch(() => {});
    }
  },
);

test.each([
  [false, "none"],
  [false, "authority"],
  [false, "cancelled"],
  [true, "none"],
  [true, "authority"],
  [true, "cancelled"],
] as const)(
  "technical planning extended research & interruption (stream=%s, interrupt=%s)",
  async (streaming, interruption) => {
    const projectID = crypto.randomUUID();
    const commit = "a".repeat(40);
    const paths = Array.from({ length: 8 }, (_, i) => `tools/f${i}.mjs`);
    const calls = paths.flatMap((p) => [
      { name: "findCode", args: { query: p } },
      { name: "readCode", args: { path: p, commitSha: commit, startLine: 1, lineCount: 80 } },
    ]);
    const reqs: Obj[] = [];
    const inspected: string[] = [];
    const cancel = new AbortController();
    let lookups = 0;
    const finalJson = designJson("Add CLI help.", [
      codeCite(projectID, commit, paths[0] ?? "", null),
    ]);
    const s = serve(async (req) => {
      const b = (await req.json()) as Obj;
      const step = reqs.push(b) - 1;
      const tool = calls[step];
      const reply = tool
        ? { tool_calls: [fnCall(`r-${step}`, tool.name, tool.args)] }
        : { content: finalJson };
      return chatReply("owned-tech", reply, b["stream"]);
    });
    const response = callAgent(s.url, {
      modelId: "owned-tech",
      technicalPlanning: techCtx(commit),
      prompt: "Design CLI help.",
      signal: AbortSignal.any([AbortSignal.timeout(10_000), cancel.signal]),
      ...(streaming ? { answerText: async () => {} } : {}),
      research: codeRes(
        projectID,
        commit,
        (q) => {
          lookups++;
          return [q];
        },
        (path) => {
          lookups++;
          inspected.push(path);
          if (interruption === "cancelled" && lookups >= 14) cancel.abort(new Error("Cancelled"));
          return "1: source";
        },
        async () => {
          if (interruption === "authority" && lookups >= 14) throw new Error("Revoked");
        },
      ),
    });
    if (interruption !== "none") {
      await expect(response).rejects.toThrow();
      expect([lookups, reqs.length]).toEqual([14, 14]);
      return;
    }
    const res = await response;
    const final = reqs.at(-1);
    const hasTools = ((final?.["tools"] as unknown[]) ?? []).length > 0;
    expect([res.kind, lookups, reqs.length, hasTools, final?.["tool_choice"] ?? "auto"]).toEqual([
      "technical-design",
      16,
      17,
      true,
      "auto",
    ]);
    expect(inspected).toEqual(paths);
    const codeResults = ((final?.["messages"] as { role: string; content?: unknown }[]) ?? [])
      .filter((m) => m.role === "tool" && typeof m.content === "string")
      .map((m) => JSON.parse(m.content as string))
      .filter((r) => typeof r.path === "string");
    expect(codeResults).toHaveLength(paths.length);
    for (const r of codeResults) expect(r.citation).toEqual(codeCite(projectID, commit, r.path));
  },
  20_000,
);

test.each([false, true])(
  "Technical Planning preserves output room (truncates=%s)",
  async (trunc) => {
    const reqs: Obj[] = [];
    const s = serve(async (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/responses");
      const b = (await req.json()) as Obj;
      reqs.push(b);
      const limit = b["max_output_tokens"];
      const inc = trunc || (typeof limit === "number" && limit <= 6000);
      const text = inc
        ? '{"output":{"kind":"technical-design","message":"Preparing'
        : designJson("Complete.");
      const usage = {
        input_tokens: 10,
        output_tokens: inc ? 6000 : 6500,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: inc ? 5900 : 6100 },
      };
      return rJson("gpt-6.1-sol", [rMsg(text, "m1")], {
        status: inc ? "incomplete" : "completed",
        ...(inc ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        usage,
      });
    });
    const run = callAgent(s.url, {
      modelId: "gpt-6.1-sol",
      technicalPlanning: techCtx("a".repeat(40)),
      prompt: "Complete.",
    });
    if (trunc) {
      const err = await run.catch((c: unknown) => c);
      expect(err).toBeInstanceOf(ProjectAgentOutputError);
      if (err instanceof ProjectAgentOutputError)
        expect(err.diagnostic).toBe("STRUCTURED_OUTPUT_TRUNCATED");
    } else {
      expect(await run).toMatchObject({
        kind: "technical-design",
        design: { context: planningDesign.context },
      });
    }
    const sent = JSON.stringify(reqs[0]);
    expect([reqs.length, "max_output_tokens" in (reqs[0] ?? {}), reqs[0]?.["store"]]).toEqual([
      1,
      false,
      false,
    ]);
    expect(sent).not.toMatch(/dev.?container|compose/i);
    for (const tok of [
      "native ActorTemplate",
      "frozenProject.project.actorTemplatePath",
      ".kabiro/actor-template.json",
      ".kabiro/system.json",
    ])
      expect(sent).toContain(tok);
  },
);

test.each([
  ["chat", "owned-research-context", "/v1/chat/completions"],
  ["responses", "gpt-6.1-sol", "/v1/responses"],
] as const)(
  "read-only %s research finishes after source pages exceed prompt bound",
  async (transport, modelId, expPath) => {
    const commit = "a".repeat(40);
    const paths = Array.from({ length: 24 }, (_, i) => `src/routes/page-${i}.astro`);
    const firstPath = paths[0] ?? "";
    const reads: string[] = [];
    const seen: string[] = [];
    const out = ansJson("All inspected.");
    const s = serve(async (req, n) => {
      const step = n - 1;
      expect(new URL(req.url).pathname).toBe(expPath);
      const b = (await req.json()) as { messages?: unknown[]; input?: unknown[]; store?: boolean };
      seen.push(JSON.stringify(b.messages ?? b.input));
      if (transport === "responses") expect(b.store).toBe(false);
      const calls: { name: string; args: Record<string, string | number> }[] =
        step === 0
          ? [{ name: "findCode", args: { query: "src/routes" } }]
          : paths.slice((step - 1) * 4, step * 4).map((path) => ({
              name: "readCode",
              args: { commitSha: commit, path, startLine: 1, lineCount: 80 },
            }));
      if (step === 7)
        calls.push({
          name: "readCode",
          args: { commitSha: commit, path: firstPath, startLine: 1, lineCount: 80 },
        });
      const done = step > 0 && !calls.length;
      if (transport === "responses") {
        const items = done
          ? [rMsg(out, `m-${n}`)]
          : calls.map((c, i) => ({
              type: "function_call",
              id: `fc-${n}-${i}`,
              call_id: `read-${n}-${i}`,
              name: c.name,
              arguments: JSON.stringify(c.args),
            }));
        return rJson(modelId, items);
      }
      return chatReply(
        modelId,
        done
          ? { content: out }
          : { tool_calls: calls.map((c, i) => fnCall(`read-${n}-${i}`, c.name, c.args)) },
      );
    });
    const res = await callAgent(s.url, {
      modelId,
      prompt: "Inspect all source pages. HUMAN_SCOPE_MUST_REMAIN_READ_ONLY.",
      signal: AbortSignal.timeout(8_000),
      research: codeRes(
        crypto.randomUUID(),
        commit,
        () => paths,
        (path) => {
          reads.push(path);
          return `1: IMMUTABLE_BODY_FOR_${path}\n${"// retained immutable route implementation\n".repeat(400)}`.slice(
            0,
            15_500,
          );
        },
      ),
    });
    expect([res.kind, res.message, seen.length]).toEqual(["answer", "All inspected.", 9]);
    expect(reads).toEqual(paths);
    for (const x of seen) expect(x).toContain("HUMAN_SCOPE_MUST_REMAIN_READ_ONLY");
    for (const p of paths.slice(-4)) expect(seen[7]).toContain(`IMMUTABLE_BODY_FOR_${p}`);
    expect(seen.at(-1)).toContain(`IMMUTABLE_BODY_FOR_${firstPath}`);
    expect(seen.at(-1)).toContain("sourceTextOmittedFromPrompt");
    expect(Math.max(...seen.map((x) => Buffer.byteLength(x)))).toBeLessThan(paths.length * 15_500);
  },
);

test.each([
  [
    "replays cached chunks and tails live",
    ['{"output":{"kind":"answer","message":"**Cached prefix**', ' and live tail","citations":[]}}'],
    "**Cached prefix**",
    "**Cached prefix** and live tail",
    true,
    false,
  ],
  [
    "detaching observer does not interrupt agent",
    ['{"output":{"kind":"answer","message":"Hello', ' world","citations":[]}}'],
    "Hello",
    "Hello world",
    true,
    true,
  ],
  [
    "background stream without answerText is observable",
    ['{"output":{"kind":"answer","message":"Background', ' reply","citations":[]}}'],
    "Background",
    "Background reply",
    false,
    false,
  ],
] as const)(
  "resumable stream runtime: %s",
  async (_name, chunks, first, final, withInit, detach) => {
    const rt = createProjectStreamRuntime({ cleanupTimeoutMs: 5_000 });
    cleanups.push(() => rt.shutdown());
    const runId = crypto.randomUUID();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cleanups.push(async () => release.resolve());
    const srv = serve(() =>
      chatStream("owned-stream", async (send) => {
        send(chunks[0]);
        if (!withInit) ready.resolve();
        await release.promise;
        for (const ch of chunks.slice(1)) send(ch);
      }),
    );
    const initial: string[] = [];
    const observed: string[] = [];
    const gotFirst = Promise.withResolvers<void>();
    const abort = new AbortController();
    const pending = callAgent(srv.url, {
      runId,
      streamRuntime: rt,
      modelId: "owned-stream",
      ...(withInit
        ? {
            answerText: async (t) => {
              initial.push(t);
              ready.resolve();
            },
          }
        : {}),
    });
    void pending.catch(() => {});
    await ready.promise;
    if (withInit) expect(initial).toEqual([first]);
    const obs = rt.observeAnswerText(runId, {
      signal: detach ? abort.signal : AbortSignal.timeout(5_000),
      onText: (t) => {
        observed.push(t);
        if (t === first || !withInit) gotFirst.resolve();
      },
    });
    await gotFirst.promise;
    if (detach) {
      abort.abort();
      await obs.catch(() => {});
      release.resolve();
      expect([(await pending).message, observed]).toEqual([final, [first]]);
    } else {
      if (withInit) expect(observed).toEqual([first]);
      release.resolve();
      const [res] = await Promise.all([pending, obs]);
      expect([res.message, observed.at(-1)]).toEqual([final, final]);
    }
  },
);

test("stream runtime fans out progress events across subscribers", async () => {
  const rt = createProjectStreamRuntime({ cleanupTimeoutMs: 5_000 });
  cleanups.push(() => rt.shutdown());
  const runId = crypto.randomUUID();
  const received: { phase: string; completedLookups: number }[] = [];
  const gotTwo = Promise.withResolvers<void>();
  const unsub = await rt.subscribeProgress(runId, (v) => {
    received.push(v);
    if (received.length === 2) gotTwo.resolve();
  });
  cleanups.push(unsub);
  await rt.publishProgress(runId, { phase: "searching", completedLookups: 0 });
  await rt.publishProgress(runId, { phase: "reading", completedLookups: 3 });
  await gotTwo.promise;
  expect(received).toEqual([
    { phase: "searching", completedLookups: 0 },
    { phase: "reading", completedLookups: 3 },
  ]);
});

describe("research context compaction", () => {
  type Prompt = Parameters<typeof compactResearchPrompt>[0];
  type ReqParam = Parameters<
    NonNullable<ReturnType<typeof createResearchContextProcessor>["processLLMRequest"]>
  >[0];
  type ToolVal = Record<string, string | number | boolean | Record<string, string | number>>;

  const commitSha = "a".repeat(40);
  const toolStep = (
    id: string,
    toolName: string,
    input: Record<string, string | number>,
    value: ToolVal,
  ): Prompt => [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName, input }] },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: id, toolName, output: { type: "json", value } }],
    },
  ];
  const sourceStep = (id: string, body: string, toolName = "readCode"): Prompt =>
    toolStep(
      id,
      toolName,
      { commitSha, path: `src/${id}.astro`, startLine: 1, lineCount: 80 },
      {
        body,
        path: `src/${id}.astro`,
        commitSha,
        startLine: 1,
        lineCount: 80,
        citation: { id: "owned-project", source: "code", reference: 1 },
        truncated: false,
      },
    );

  test("retains authority, paired calls, provenance, latest reads, and compacts readCode/readProject", () => {
    const sys = { role: "system" as const, content: "Binding read-only authority" };
    const usr = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "Decisions intact" }],
    };
    const codePrompt: Prompt = [
      sys,
      usr,
      ...sourceStep("old", "old immutable source\n".repeat(14_000)),
      ...sourceStep("latest", "latest"),
    ];
    const before = JSON.stringify(codePrompt);
    const proj = compactResearchPrompt(codePrompt);
    expect(JSON.stringify(codePrompt)).toBe(before);
    expect([
      proj[0] === codePrompt[0],
      proj[1] === codePrompt[1],
      proj[2] === codePrompt[2],
      proj.at(-1) === codePrompt.at(-1),
    ]).toEqual([true, true, true, true]);
    expect(proj[3]?.role === "tool" ? proj[3].content[0] : null).toMatchObject({
      toolCallId: "old",
      toolName: "readCode",
      output: {
        type: "json",
        value: {
          sourceTextOmittedFromPrompt: true,
          path: "src/old.astro",
          commitSha,
          citation: { id: "owned-project", source: "code", reference: 1 },
          reread: {
            tool: "readCode",
            arguments: { path: "src/old.astro", commitSha, startLine: 1, lineCount: 80 },
          },
        },
      },
    });
    expect(nativeInputSize({ messages: proj, systemMessages: [] }).textBytes).toBeLessThan(
      256 * 1024,
    );
    const short = sourceStep("small", "Small");
    expect(compactResearchPrompt(short)).toBe(short);

    const wProj = compactResearchPrompt([
      sys,
      usr,
      ...toolStep(
        "wiki-old",
        "readProject",
        { source: "knowledge", id: "page-1", offset: 0 },
        { id: "page-1", version: 2, body: "Long wiki prose\n".repeat(18_000) },
      ),
      ...sourceStep("latest", "latest"),
    ]);
    expect(nativeInputSize({ messages: wProj, systemMessages: [] }).textBytes).toBeLessThan(
      256 * 1024,
    );
    expect(wProj[3]?.role === "tool" ? wProj[3].content[0] : null).toMatchObject({
      toolCallId: "wiki-old",
      toolName: "readProject",
      output: {
        type: "json",
        value: {
          id: "page-1",
          version: 2,
          sourceTextOmittedFromPrompt: true,
          reread: {
            tool: "readProject",
            arguments: { source: "knowledge", id: "page-1", offset: 0 },
          },
        },
      },
    });
  });

  test("cannot bypass oversized authored input, latest results, mutations, or authority loss", async () => {
    const proc = createResearchContextProcessor({
      signal: AbortSignal.timeout(2_000),
      authorize: async () => {},
    });
    for (const prompt of [
      [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: "x".repeat(256 * 1024) }],
        },
        ...sourceStep("old", "old\n".repeat(25_000)),
        ...sourceStep("latest", "latest"),
      ],
      sourceStep("latest", "new source\n".repeat(30_000)),
      [
        ...sourceStep("mutation", "retained effectful result\n".repeat(12_000), "createTicket"),
        ...sourceStep("latest", "latest"),
      ],
    ] as Prompt[])
      await expect(proc.processLLMRequest?.({ prompt } as ReqParam)).rejects.toThrow(
        "Model input bound reached",
      );

    const revoked = createResearchContextProcessor({
      signal: AbortSignal.timeout(2_000),
      authorize: async () => {
        throw new Error("Execution authority ended");
      },
    });
    await expect(
      revoked.processLLMRequest?.({ prompt: sourceStep("small", "small") } as ReqParam),
    ).rejects.toThrow("Execution authority ended");
  });
});
