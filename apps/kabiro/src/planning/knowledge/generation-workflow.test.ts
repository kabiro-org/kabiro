import { expect, test } from "bun:test";
import {
  mergeGeneratedDocument,
  type WikiGenerationOutput,
  type WikiPageSnapshot,
} from "#domain/knowledge";
import { chatCompletionResponse, sseChunk } from "../../../../../test/fixtures/integration-helpers";
import { knownModelRejection, modelExecutionBound } from "../../agents/models/execution-policy";
import { generateWiki, type WikiGenerationInput } from "./generation-workflow";

type Role = "planner" | "writer";
type Prompt = Record<string, unknown> & { input?: Record<string, unknown>; correction?: string };
type Seen = { role: Role; prompt: Prompt; toolChoice?: string; index: number };
type Reply = { output: unknown } | { tool: string[] } | { raw: string; finish?: "length" | "stop" };
type Opts = Partial<
  Pick<WikiGenerationInput, "pages" | "sources" | "inventory" | "readFiles" | "contextBounds">
> & {
  topics?: ReturnType<typeof topic>[];
  reply?(seen: Seen): Reply | undefined;
  budget?: { remaining: number };
  onPublish?(output: WikiGenerationOutput): void;
  publishError?: Error;
};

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

async function runRaw(opts: Opts) {
  const seen: Seen[] = [];
  let pages = opts.pages ? [...opts.pages] : [];
  const files =
    opts.inventory ??
    Array.from({ length: 8 }, (_, i) => ({ path: `src/file-${i}.ts`, sha: SHA, size: 30 }));
  let [reqs, pubs, lastToolRounds] = [0, 0, 0];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      reqs++;
      const inc = (await request.json()) as {
        tool_choice?: string;
        messages: Array<{ role: string; content: string | Array<{ text?: string }> | null }>;
      };
      const role: Role = inc.messages.some(
        (m) => m.role === "system" && textOf(m.content).includes("Research manifests"),
      )
        ? "planner"
        : "writer";
      const raw = textOf(
        inc.messages.find((m) => m.role === "user" && textOf(m.content).includes("{"))?.content ??
          "",
      );
      const prompt = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
      const entry: Seen = {
        role,
        prompt,
        ...(inc.tool_choice ? { toolChoice: inc.tool_choice } : {}),
        index: seen.filter((e) => e.role === role).length,
      };
      seen.push(entry);
      const t = (prompt.input ?? prompt)["topic"] as
        | { slug?: string; paths?: string[] }
        | undefined;
      const reply: Reply =
        opts.reply?.(entry) ??
        (role === "planner"
          ? { output: { topics: opts.topics ?? [] } }
          : { output: page(`Body of ${t?.slug ?? "topic"}.`, t?.paths?.slice(0, 1)) });
      if ("tool" in reply || "output" in reply)
        return chatCompletionResponse(
          true,
          { id: "w", model: "m" },
          {
            toolCalls: [
              "tool" in reply
                ? {
                    id: `r-${reqs}`,
                    type: "function",
                    function: {
                      name: "readSource",
                      arguments: JSON.stringify({ paths: reply.tool }),
                    },
                  }
                : {
                    id: `obj-${reqs}`,
                    type: "function",
                    function: { name: "generate_object", arguments: JSON.stringify(reply.output) },
                  },
            ],
          },
        );
      const content = reply.raw;
      if (!reply.finish || reply.finish === "stop")
        return chatCompletionResponse(true, { id: "w", model: "m" }, { content });
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      const body = new TextDecoder().decode(
        Buffer.concat([
          sseChunk("w", { role: "assistant", content }, null, undefined, "m"),
          sseChunk("w", {}, reply.finish, usage, "m"),
        ]),
      );
      return new Response(`${body}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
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
      ...(opts.contextBounds ? { contextBounds: opts.contextBounds } : {}),
      signal: AbortSignal.timeout(20_000),
      providerRequests: opts.budget ?? { remaining: 60 },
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
  return { error, seen, pubs, pages, reqs, lastToolRounds };
}

const runWriter = (reply: (e: Seen) => Reply | undefined, extra: Opts = {}) =>
  runRaw({
    topics: [topic("overview", ["src/file-0.ts"], null)],
    ...extra,
    reply: (e) => (e.role === "writer" ? reply(e) : undefined),
  });

test("plan validation, progressive publish, repair, budget, and merge", async () => {
  const readme = { path: "README", content: "Hello\n" };
  for (const [topics, reason] of [
    [[topic("overview", ["README.md"], null)], "Unknown seed paths"],
    [[topic("overview", ["README"], "not-a-page")], "Initial Wiki needs"],
  ] as Array<[ReturnType<typeof topic>[], string]>) {
    const res = await runRaw({
      inventory: [{ path: "README", sha: "b".repeat(40), size: 6 }],
      sources: [readme],
      readFiles: async () => [readme],
      topics,
    });
    expect([errMsg(res.error), res.pubs]).toEqual([expect.stringContaining(reason), 0]);
  }

  const topics = [
    topic("overview", ["src/file-0.ts"], null),
    topic("guide-1", ["src/file-1.ts"], "overview"),
  ];
  const ok = await runRaw({ topics });
  expect([ok.error, ok.pubs]).toEqual([undefined, 2]);
  const budget = { remaining: 1 };
  expect(knownModelRejection((await runRaw({ topics, budget })).error)).toBe(true);
  expect(errMsg((await runRaw({ topics, publishError: new Error("Conflict") })).error)).toContain(
    "Conflict",
  );

  const [cur, src] = [
    snap({ slug: "overview", title: "Overview", body: "Starter." }),
    { path: "README.md", content: "# Overview\n\nUpdated." },
  ];
  let [genBody, pubBody] = ["Starter.", cur.body];
  const curTopic = { pages: [cur], topics: [topic(cur.slug, ["src/file-0.ts"], null, [cur.id])] };
  const [merged, foreign, bounded, repaired, trunc] = await Promise.all([
    runWriter(() => ({ output: upd(cur.id, cur.title, "Updated.", [src.path]) }), {
      pages: [cur],
      inventory: [{ path: src.path, sha: SHA, size: src.content.length }],
      sources: [src],
      readFiles: async () => [src],
      topics: [topic(cur.slug, [src.path], null, [cur.id])],
      onPublish: (o) => {
        const m = mergeGeneratedDocument(genBody, pubBody, o.pages[0]?.body ?? "");
        [genBody, pubBody] = [m.generatedBody, m.body];
      },
    }),
    runWriter(() => ({ output: upd(crypto.randomUUID(), "X", "B.", ["src/file-0.ts"]) }), curTopic),
    runWriter(({ index }) => (index < 6 ? { tool: ["src/file-5.ts"] } : undefined)),
    runWriter(
      ({ index }) =>
        index === 0
          ? { output: upd(cur.id, cur.title, "B.", []) }
          : index === 1
            ? { tool: ["src/file-1.ts"] }
            : { output: upd(cur.id, cur.title, "B.", ["src/file-1.ts"]) },
      curTopic,
    ),
    runWriter((e) =>
      e.index === 0
        ? { raw: '{"pages":[{"body":"Stops', finish: "length" }
        : { output: page("Short.") },
    ),
  ]);
  expect([
    merged.error,
    pubBody,
    errMsg(foreign.error),
    bounded.lastToolRounds,
    repaired.pages.find((p) => p.id === cur.id)?.citations.map((c) => c.path),
    trunc.error,
  ]).toEqual([
    undefined,
    "Updated.",
    expect.stringContaining("Structured output"),
    6,
    ["src/file-1.ts"],
    undefined,
  ]);
}, 20_000);

test("upfront repo tree orientation, unrestricted self-navigation, and graceful compaction", async () => {
  const inventory = [
    { path: "package.json", sha: SHA, size: 120 },
    { path: ".kabiro/system.json", sha: SHA, size: 80 },
    ...Array.from({ length: 240 }, (_, i) => ({
      path: `packages/mod-${Math.floor(i / 20)}/file-${i}.ts`,
      sha: SHA,
      size: 6_000,
    })),
  ];
  const pkg = {
    path: "package.json",
    content: JSON.stringify({ name: "big-repo", scripts: { test: "bun test" } }),
  };
  const deepPath = "packages/mod-11/file-239.ts";

  const ok = await runRaw({
    inventory,
    sources: [pkg],
    contextBounds: { softLimitBytes: 18_000, hardLimitBytes: 64_000 },
    readFiles: async (paths) =>
      paths.map((path) => ({ path, content: `// ${path}\n${"a".repeat(8_000)}` })),
    topics: [topic("overview", ["package.json"], null)],
    reply: (seen) => {
      if (seen.role === "planner") return undefined;
      if (seen.index === 0) return { tool: ["packages/mod-0/file-0.ts"] };
      if (seen.index === 1) return { tool: [deepPath] };
      return { output: page("Documented across large repo.", ["package.json", deepPath]) };
    },
  });
  expect(ok.error).toBeUndefined();
  expect(ok.pubs).toBe(1);
  const plannerPayload = ok.seen.find((e) => e.role === "planner")?.prompt;
  const repo = plannerPayload?.["repository"] as Record<string, unknown> | undefined;
  expect(repo?.["files"]).toBe(inventory.length);
  expect(repo?.["truncated"]).toBe(true);
  expect((repo?.["paths"] as string[] | undefined)?.slice(0, 2)).toEqual([
    ".kabiro/system.json",
    "package.json",
  ]);
  expect((repo?.["paths"] as string[] | undefined)?.length).toBe(200);
  expect(plannerPayload?.["changedPathsTotal"]).toBe(inventory.length);
  expect((plannerPayload?.["changedPaths"] as string[] | undefined)?.length).toBe(200);
  expect(ok.pages[0]?.citations.map((c) => c.path)).toEqual(["package.json", deepPath]);

  const ceiling = await runRaw({
    inventory: [{ path: "src/a.ts", sha: SHA, size: 500 }],
    sources: [{ path: "src/a.ts", content: "x".repeat(500) }],
    contextBounds: { softLimitBytes: 100, hardLimitBytes: 256 },
    topics: [topic("overview", ["src/a.ts"], null)],
  });
  expect(modelExecutionBound(ceiling.error)).toBe("input");
}, 20_000);
