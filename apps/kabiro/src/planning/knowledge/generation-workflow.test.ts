import { expect, spyOn, test } from "bun:test";
import {
  mergeGeneratedDocument,
  type WikiGenerationOutput,
  type WikiPageSnapshot,
} from "#domain/knowledge";
import { knownModelRejection } from "../../agents/models/execution-policy";
import { generateWiki, type WikiGenerationInput } from "./generation-workflow";
import { prepareWikiPublication } from "./publication";

type Role = "planner" | "writer";
type Prompt = Record<string, unknown> & { input?: Record<string, unknown>; correction?: string };
type Seen = { role: Role; prompt: Prompt; toolChoice?: string; maxTokens?: number; index: number };
type Reply = { output: unknown } | { tool: string[] } | { raw: string; finish?: "length" | "stop" };

const SHA = "a".repeat(40);
const topic = (
  slug: string,
  paths: string[],
  parentSlug: string | null,
  pageIDs: string[] = [],
) => ({
  slug,
  title: `Title ${slug}`,
  purpose: "Explain a reader task",
  paths,
  pageIDs,
  parentSlug,
});
const snap = (
  o: Partial<WikiPageSnapshot> & Pick<WikiPageSnapshot, "slug" | "body">,
): WikiPageSnapshot => ({
  id: crypto.randomUUID(),
  title: o.slug,
  version: 3,
  revisionId: crypto.randomUUID(),
  parentId: null,
  state: "active",
  citations: [],
  ...o,
});
const page = (body: string, sources = ["src/file-0.ts"]) => ({ pages: [{ body, sources }] });
const upd = (id: string, title: string, body: string, sources: string[]) => ({
  pages: [{ id, title, body, sources }],
});
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const textOf = (c: string | Array<{ text?: string }> | null) =>
  typeof c === "string" ? c : (c?.find((p) => p.text !== undefined)?.text ?? "");

type Opts = Partial<
  Pick<
    WikiGenerationInput,
    "pages" | "completedPageIDs" | "sources" | "inventory" | "readFiles" | "preparePublication"
  >
> & {
  topics?: ReturnType<typeof topic>[];
  reply?(seen: Seen): Reply | undefined;
  budget?: { remaining: number };
  onPublish?(output: WikiGenerationOutput): void;
  publishError?: Error;
};

async function handleMockOpenAI(
  request: Request,
  reqs: number,
  seen: Seen[],
  opts: Opts,
): Promise<Response> {
  const inc = (await request.json()) as {
    tool_choice?: string;
    max_completion_tokens?: number;
    max_tokens?: number;
    messages: Array<{ role: string; content: string | Array<{ text?: string }> | null }>;
  };
  const role: Role = inc.messages.some(
    (m) => m.role === "system" && textOf(m.content).includes("Research manifests"),
  )
    ? "planner"
    : "writer";
  const raw = textOf(
    inc.messages.find((m) => m.role === "user" && textOf(m.content).includes("{"))?.content ?? "",
  );
  const prompt = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  const maxTokens = inc.max_completion_tokens ?? inc.max_tokens;
  const entry: Seen = {
    role,
    prompt,
    ...(inc.tool_choice ? { toolChoice: inc.tool_choice } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    index: seen.filter((e) => e.role === role).length,
  };
  seen.push(entry);
  const t = (prompt.input ?? prompt)["topic"] as { slug?: string; paths?: string[] } | undefined;
  const reply: Reply =
    opts.reply?.(entry) ??
    (role === "planner"
      ? { output: { topics: opts.topics ?? [] } }
      : { output: page(`Body of ${t?.slug ?? "topic"}.`, t?.paths?.slice(0, 1)) });
  const chunks: unknown[] = [];
  if ("tool" in reply) {
    chunks.push({
      id: "w",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `r-${reqs}`,
                type: "function",
                function: { name: "readSource", arguments: JSON.stringify({ paths: reply.tool }) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  } else {
    chunks.push({
      id: "w",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: "raw" in reply ? reply.raw : JSON.stringify(reply.output),
          },
          finish_reason: null,
        },
      ],
    });
  }
  const finish_reason =
    "tool" in reply ? "tool_calls" : "raw" in reply ? (reply.finish ?? "stop") : "stop";
  chunks.push({
    id: "w",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  return new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function runRaw(opts: Opts) {
  const seen: Seen[] = [];
  let pages = opts.pages ? [...opts.pages] : [];
  const files =
    opts.inventory ??
    Array.from({ length: 12 }, (_, i) => ({ path: `src/file-${i}.ts`, sha: SHA, size: 30 }));
  let [reqs, inFlight, maxInFlight, pubs, lastToolRounds] = [0, 0, 0, 0, 0];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      reqs++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      try {
        return await handleMockOpenAI(request, reqs, seen, opts);
      } finally {
        inFlight--;
      }
    },
  });

  let error: unknown;
  try {
    await generateWiki({
      name: "Wiki",
      commit: SHA,
      modelId: "m",
      connection: {
        provider: "openai",
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "t",
      },
      pages,
      inventory: files,
      changedPaths: files.map((f) => f.path),
      sources: opts.sources ?? [],
      signal: AbortSignal.timeout(20_000),
      ...(opts.completedPageIDs ? { completedPageIDs: opts.completedPageIDs } : {}),
      providerRequests: opts.budget ?? { remaining: 60 },
      ...(opts.preparePublication ? { preparePublication: opts.preparePublication } : {}),
      progress: async (v) => {
        lastToolRounds = v.stats?.toolRounds ?? lastToolRounds;
      },
      readFiles: async (paths) =>
        opts.readFiles
          ? opts.readFiles(paths)
          : paths.map((path) => ({ path, content: `export const v = "${path}";` })),
      publish: async (output) => {
        if (opts.publishError) throw opts.publishError;
        pubs++;
        for (const item of output.pages) {
          const next = snap({
            id: item.id ?? crypto.randomUUID(),
            slug: item.slug,
            title: item.title,
            body: item.body,
            version: 1,
            parentId: pages[0]?.id ?? null,
            citations: item.sources.map((path) => ({ path, commitSha: SHA })),
          });
          const idx = pages.findIndex((c) => c.slug === item.slug);
          pages = idx >= 0 ? pages.with(idx, next) : [...pages, next];
        }
        opts.onPublish?.(output);
        return pages;
      },
    });
  } catch (cause) {
    error = cause;
  } finally {
    await server.stop(true);
  }
  return { error, seen, pubs, pages, reqs, maxInFlight, lastToolRounds };
}

const runWriter = (reply: (e: Seen) => Reply | undefined, extra: Opts = {}) =>
  runRaw({
    topics: [topic("overview", ["src/file-0.ts"], null)],
    ...extra,
    reply: (e) => (e.role === "writer" ? reply(e) : undefined),
  });

test("plan validation refusals & progressive workflow", async () => {
  const readme = { path: "README", content: "Hello\n" };
  for (const [topics, reason] of [
    [[topic("overview", ["README.md"], null)], "Unknown seed paths: README.md"],
    [
      [topic("overview", ["README"], null, ["00000000-0000-4000-8000-000000000001"])],
      "Unavailable or repeated pageIDs",
    ],
    [
      [topic("overview", ["README"], null), topic("guide", ["README"], "not-a-page")],
      "Every parent must name an earlier planned topic",
    ],
    [[topic("overview", ["README"], "not-a-page")], "Initial Wiki needs a checked overview first"],
  ] as Array<[ReturnType<typeof topic>[], string]>) {
    const res = await runRaw({
      inventory: [{ path: "README", sha: "b".repeat(40), size: 6 }],
      sources: [readme],
      readFiles: async () => [readme],
      topics,
    });
    expect([errMsg(res.error), res.reqs, res.pubs]).toEqual([
      expect.stringContaining(reason),
      2,
      0,
    ]);
  }

  const files = Array.from({ length: 8 }, (_, i) => ({
    path: `src/f-${i}.ts`,
    sha: SHA,
    size: 30,
  }));
  const topics = Array.from({ length: 4 }, (_, i) =>
    topic(i ? `guide-${i}` : "overview", [files[i]?.path ?? ""], i ? "overview" : null),
  );
  for (const kind of [
    "success",
    "no-op",
    "conflict",
    "repair",
    "budget-exhausted",
    "sibling-fails",
  ] as const) {
    const budget = { remaining: kind === "budget-exhausted" ? 1 : 32 };
    const pubSlugs = new Set<string>();
    const res = await runRaw({
      ...(kind === "no-op" ? { pages: [snap({ slug: "overview", body: "Ready." })] } : {}),
      inventory: files,
      budget,
      ...(kind === "conflict" ? { publishError: new Error("Conflict") } : {}),
      onPublish: (o) => {
        for (const p of o.pages) {
          if (p.parentSlug) expect(pubSlugs.has(p.parentSlug)).toBe(true);
          pubSlugs.add(p.slug);
          expect(p.body).not.toContain("## Sources");
        }
      },
      reply: ({ role, prompt }) => {
        if (role === "planner") return { output: { topics: kind === "no-op" ? [] : topics } };
        const t = (prompt.input ?? prompt)["topic"] as (typeof topics)[number];
        if (kind === "sibling-fails" && t.slug === "guide-1")
          return { output: { pages: [{ body: "Bad #wiki/overview", sources: [] }] } };
        let body = `Verified ${t.slug}.${t.parentSlug ? "\n\n[Overview](#wiki/overview)" : ""}`;
        if (!prompt.correction && kind === "repair")
          body =
            t.slug === "overview"
              ? "x".repeat(3_001)
              : t.slug === "guide-1"
                ? "See #wiki/overview."
                : body;
        else if (!prompt.correction && t.slug === "overview")
          body = "Verified.\n\n## Sources\n\nNoise.";
        return { output: { pages: [{ body, sources: t.paths }] } };
      },
    });
    if (kind === "budget-exhausted")
      expect([knownModelRejection(res.error), res.pubs, budget.remaining]).toEqual([true, 0, 0]);
    else if (kind === "conflict" || kind === "sibling-fails")
      expect([errMsg(res.error), res.pubs]).toEqual([
        expect.stringContaining(kind === "conflict" ? "Conflict" : "bounded quality checks"),
        kind === "conflict" ? 0 : 3,
      ]);
    else
      expect([res.error, res.pubs, res.maxInFlight <= 3]).toEqual([
        undefined,
        kind === "no-op" ? 0 : 4,
        true,
      ]);
  }
}, 20_000);

test("identity, human merge, bounded tools, source repair, citation diagnostics, and recovery", async () => {
  const [cur, src] = [
    snap({ slug: "overview", title: "Overview", body: "Starter.\n\nHuman note." }),
    { path: "README.md", content: "# Overview\n\nUpdated intro." },
  ];
  let [genBody, pubBody] = ["Starter.", cur.body];
  const curTopic = { pages: [cur], topics: [topic(cur.slug, ["src/file-0.ts"], null, [cur.id])] };
  const msgs: string[] = [];
  const spy = spyOn(console, "error").mockImplementation(
    (...v: unknown[]) => void msgs.push(v.map(String).join(" ")),
  );
  try {
    const [merged, foreign, skipped, bounded, repaired, bad, trunc, final, unlinked] =
      await Promise.all([
        runWriter(() => ({ output: upd(cur.id, cur.title, "Updated intro.", [src.path]) }), {
          pages: [cur],
          inventory: [{ path: src.path, sha: SHA, size: src.content.length }],
          sources: [src],
          readFiles: async () => [src],
          topics: [topic(cur.slug, [src.path], null, [cur.id])],
          preparePublication: (o) =>
            prepareWikiPublication([{ ...cur, generatedBody: genBody }], o),
          onPublish: (o) => {
            const m = mergeGeneratedDocument(genBody, pubBody, o.pages[0]?.body ?? "");
            [genBody, pubBody] = [m.generatedBody, m.body];
          },
        }),
        runWriter(
          () => ({ output: upd(crypto.randomUUID(), "X", "B.", ["src/file-0.ts"]) }),
          curTopic,
        ),
        runRaw({ ...curTopic, completedPageIDs: [cur.id] }),
        runWriter(({ toolChoice }) =>
          toolChoice !== "none" ? { tool: ["src/file-5.ts"] } : undefined,
        ),
        runWriter(
          ({ index }) =>
            index === 0
              ? { output: upd(cur.id, cur.title, "B.", []) }
              : index === 1
                ? { tool: ["src/file-1.ts"] }
                : { output: upd(cur.id, cur.title, "B.", ["src/file-1.ts"]) },
          curTopic,
        ),
        runWriter(
          () => ({
            output: upd(cur.id, cur.title, "B.", ["src/file-1.ts", "https://bad?t=SECRET"]),
          }),
          {
            ...curTopic,
            readFiles: async (paths) => paths.map((path) => ({ path, content: "SECRET_CONTENT" })),
          },
        ),
        runWriter((e) =>
          e.index === 0
            ? { raw: '{"pages":[{"body":"Stops', finish: "length" }
            : { output: page("Short.") },
        ),
        runWriter((e) =>
          e.index < 2
            ? { output: { pages: [...page("1.").pages, ...page("2.").pages] } }
            : { output: page("Ok.") },
        ),
        runWriter(
          (e) =>
            ((e.prompt.input ?? e.prompt)["topic"] as { slug: string }).slug === "overview"
              ? { output: page("See [Broken](#wiki/broken).") }
              : { output: { pages: [{ body: "Bad #wiki/overview", sources: [] }] } },
          {
            topics: [
              topic("overview", ["src/file-0.ts"], null),
              topic("broken", ["src/file-0.ts"], "overview"),
            ],
          },
        ),
      ]);
    const [tw, fw] = [
      trunc.seen.filter((e) => e.role === "writer"),
      final.seen.filter((e) => e.role === "writer"),
    ];
    expect([
      merged.error,
      pubBody,
      errMsg(foreign.error),
      skipped.pubs,
      bounded.seen.filter((e) => e.role === "writer").length,
      bounded.lastToolRounds,
      repaired.pages.find((p) => p.id === cur.id)?.citations.map((c) => c.path),
      errMsg(bad.error),
      msgs.join("\n").includes("knownUnreadCitations=1 unknownCitationPaths=1"),
      msgs.join("\n").includes("SECRET"),
      tw[1]?.maxTokens,
      fw[2]?.toolChoice,
      unlinked.pages.find((p) => p.slug === "overview")?.body,
    ]).toEqual([
      undefined,
      "Updated intro.\n\nHuman note.",
      expect.stringContaining("Structured output"),
      0,
      7,
      6,
      ["src/file-1.ts"],
      expect.stringContaining("bounded quality checks"),
      true,
      false,
      (tw[0]?.maxTokens ?? 0) * 2,
      "none",
      "See Broken.",
    ]);
  } finally {
    spy.mockRestore();
  }
});
