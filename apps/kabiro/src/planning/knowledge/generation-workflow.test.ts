import { expect, spyOn, test } from "bun:test";
import { mergeGeneratedDocument } from "#domain/knowledge/document-merge";
import type {
  WikiGenerationOutput,
  WikiGenerationProgress,
  WikiPageSnapshot,
} from "#domain/knowledge/generation";
import { knownModelRejection } from "../../agents/models/execution-policy";
import type { WikiGenerationInput } from "./generation-contracts";
import { overviewHardLimit } from "./generation-prompts";
import { generateWiki, maximumTopicConcurrency, wikiPlanReviewSchema } from "./generation-workflow";
import { prepareWikiPublication, WikiPublicationConflict } from "./publication";

type Role = "planner" | "coverage" | "repair" | "investigator" | "writer" | "checker";
type Prompt = Record<string, unknown> & {
  input?: Record<string, unknown>;
  correction?: string;
  rejectedResult?: Record<string, unknown>;
};
type Seen = {
  role: Role;
  system: string;
  prompt: Prompt;
  toolChoice?: string;
  maxTokens?: number;
  index: number;
};
type Reply =
  | { output: unknown }
  | { tool: string[] }
  | { raw: string; finish?: "length" | "stop" }
  | { status: number; body: unknown; headers?: Record<string, string> };

const SHA = "a".repeat(40);
const topic = (
  slug: string,
  paths: string[],
  parentSlug: string | null,
  pageIDs: string[] = [],
  title = `Title ${slug}`,
) => ({ slug, title, purpose: "Explain a reader task", paths, pageIDs, parentSlug });
const fileList = (n: number, prefix = "src/file-") =>
  Array.from({ length: n }, (_, i) => ({ path: `${prefix}${i}.ts`, sha: SHA, size: 30 }));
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
const finding = (readerTask: string, requiredChange: string, sourcePaths: string[]) => ({
  kind: "actionable" as const,
  readerTask,
  requiredChange,
  sourcePaths,
});
const count = (seen: Seen[], role: Role) => seen.filter((e) => e.role === role).length;
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const textOf = (c: string | Array<{ text?: string }> | null) =>
  typeof c === "string" ? c : (c?.find((p) => p.text !== undefined)?.text ?? "");

const ROLE_MATCH: Array<[string, Role]> = [
  ["Review the whole proposed Wiki topic plan", "coverage"],
  ["Return the complete corrected topic plan", "repair"],
  ["Research manifests", "planner"],
  ["Follow relationships", "investigator"],
  ["Write only this topic", "writer"],
];

type ScenarioOpts = Partial<
  Pick<
    WikiGenerationInput,
    | "pages"
    | "completedPageIDs"
    | "changedPaths"
    | "commit"
    | "actorTemplatePath"
    | "sources"
    | "inventory"
    | "readFiles"
    | "preparePublication"
  >
> & {
  topics?: ReturnType<typeof topic>[];
  reply?(seen: Seen): Reply | undefined | Promise<Reply | undefined>;
  coverage?(seen: Seen): Reply | Promise<Reply>;
  beforeRespond?(n: number): Reply | undefined | Promise<Reply | undefined>;
  budget?: { remaining: number } | null;
  authorize?: (reqs: number) => Promise<void>;
  onPublish?(output: WikiGenerationOutput, pages: readonly WikiPageSnapshot[]): void;
  publishError?: Error;
  delayMs?: number;
};

function mockReply(reply: Reply, id: number) {
  if ("status" in reply)
    return Response.json(reply.body, {
      status: reply.status,
      ...(reply.headers ? { headers: reply.headers } : {}),
    });
  const finish =
    "tool" in reply ? "tool_calls" : "raw" in reply ? (reply.finish ?? "stop") : "stop";
  const fn = (paths: string[]) => ({ name: "readSource", arguments: JSON.stringify({ paths }) });
  const message =
    "tool" in reply
      ? {
          role: "assistant",
          content: null,
          tool_calls: [{ id: `r-${id}`, type: "function", function: fn(reply.tool) }],
        }
      : { role: "assistant", content: "raw" in reply ? reply.raw : JSON.stringify(reply.output) };
  return Response.json({
    id: "w",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

async function runRaw(opts: ScenarioOpts) {
  const seen: Seen[] = [];
  const published: WikiGenerationOutput["pages"] = [];
  const progress: WikiGenerationProgress[] = [];
  const reads: string[][] = [];
  const [readSet, toolNames] = [new Set<string>(), new Set<string>()];
  const commit = opts.commit ?? SHA;
  let pages = opts.pages ? [...opts.pages] : [];
  const files = opts.inventory ?? fileList(12);
  let [reqs, inFlight, maxInFlight, largest, fetched, pub, overlaps, pubs] = [
    0, 0, 0, 0, 0, 0, 0, 0,
  ];
  let truncated = false;
  const requests = opts.budget === null ? undefined : (opts.budget ?? { remaining: 60 });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      reqs++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      try {
        if (opts.delayMs) await Bun.sleep(opts.delayMs);
        const early = await opts.beforeRespond?.(reqs);
        if (early) return mockReply(early, reqs);
        const inc = (await request.json()) as {
          tools?: Array<{ function?: { name?: string } }>;
          tool_choice?: string;
          max_completion_tokens?: number;
          max_tokens?: number;
          messages: Array<{ role: string; content: string | Array<{ text?: string }> | null }>;
        };
        largest = Math.max(largest, JSON.stringify(inc).length);
        for (const t of inc.tools ?? []) toolNames.add(t.function?.name ?? "");
        const hasNext = (m: (typeof inc.messages)[number]) =>
          m.role === "tool" && JSON.stringify(m.content).includes("nextStartLine");
        if (inc.messages.some(hasNext)) truncated = true;
        const sys = inc.messages
          .filter((m) => m.role === "system")
          .map((m) => textOf(m.content))
          .join("\n");
        const uMsg = inc.messages.find((m) => m.role === "user" && textOf(m.content).includes("{"));
        const raw = textOf(uMsg?.content ?? "");
        const role: Role = ROLE_MATCH.find(([k]) => sys.includes(k))?.[1] ?? "checker";
        const maxTokens = inc.max_completion_tokens ?? inc.max_tokens;
        const prompt = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
        const entry: Seen = {
          role,
          system: sys,
          prompt,
          ...(inc.tool_choice ? { toolChoice: inc.tool_choice } : {}),
          ...(maxTokens ? { maxTokens } : {}),
          index: count(seen, role),
        };
        seen.push(entry);
        const t = prompt["topic"] as { slug?: string; paths?: string[] } | undefined;
        const fallback = (): Reply => {
          if (role === "planner") return { output: { topics: opts.topics ?? [] } };
          if (role === "investigator")
            return {
              output: {
                findings: [{ claim: "Verified", paths: (t?.paths ?? []).slice(0, 1) }],
                uncertainties: [],
              },
            };
          if (role === "writer")
            return { output: page(`Body of ${t?.slug ?? "topic"}.`, t?.paths?.slice(0, 1)) };
          return { output: { issues: [] } };
        };
        const reply =
          role === "coverage"
            ? await (opts.coverage?.(entry) ?? { output: { findings: [] } })
            : ((await opts.reply?.(entry)) ?? fallback());
        return mockReply(reply, reqs);
      } finally {
        inFlight--;
      }
    },
  });

  let outcome: WikiGenerationOutput | undefined;
  let error: unknown;
  try {
    outcome = await generateWiki({
      name: "Wiki fixture",
      commit,
      modelId: "controlled-wiki",
      connection: {
        provider: "openai",
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "owned-test-not-a-secret",
      },
      pages,
      inventory: files,
      changedPaths: opts.changedPaths ?? files.map((f) => f.path),
      sources: opts.sources ?? [],
      signal: AbortSignal.timeout(20_000),
      ...(opts.actorTemplatePath ? { actorTemplatePath: opts.actorTemplatePath } : {}),
      ...(opts.completedPageIDs ? { completedPageIDs: opts.completedPageIDs } : {}),
      ...(requests ? { providerRequests: requests } : {}),
      ...(opts.authorize ? { authorize: () => opts.authorize?.(reqs) ?? Promise.resolve() } : {}),
      ...(opts.preparePublication ? { preparePublication: opts.preparePublication } : {}),
      progress: async (v) => {
        progress.push(v);
      },
      readFiles: async (paths) => {
        reads.push([...paths]);
        for (const p of paths) {
          readSet.add(p);
          fetched++;
        }
        return opts.readFiles
          ? opts.readFiles(paths)
          : paths.map((path) => ({ path, content: `export const v = "${path}";` }));
      },
      publish: async (output) => {
        if (opts.publishError) throw opts.publishError;
        pubs++;
        if (pub++) overlaps++;
        if (opts.delayMs) await Bun.sleep(5);
        pub--;
        for (const item of output.pages) {
          published.push(item);
          const idx = pages.findIndex((c) => c.slug === item.slug);
          const next = snap({
            id: item.id ?? crypto.randomUUID(),
            slug: item.slug,
            title: item.title,
            body: item.body,
            version: 1,
            parentId: pages[0]?.id ?? null,
            citations: item.sources.map((path) => ({ path, commitSha: commit })),
          });
          if (idx >= 0) pages[idx] = next;
          else pages = [...pages, next];
        }
        opts.onPublish?.(output, pages);
        return pages;
      },
    });
  } catch (cause) {
    error = cause;
  } finally {
    await server.stop(true);
  }
  return {
    outcome,
    error,
    seen,
    published,
    pubs,
    progress,
    requests,
    reads,
    readSet,
    pages,
    toolNames,
    reqs,
    maxInFlight,
    largest,
    truncated,
    fetched,
    overlaps,
  };
}

async function runScenario(opts: ScenarioOpts) {
  const res = await runRaw(opts);
  if (res.error) throw res.error;
  return res;
}

// 1. Plan validation & bounded repository map

test.each([
  ["unknown-source", "Unknown seed paths: README.md"],
  ["unavailable-page", "Unavailable or repeated pageIDs"],
  ["missing-parent", "Every parent must name an earlier planned topic"],
  ["missing-root", "Initial Wiki needs a checked overview first"],
] as const)("extensionless source preserves exact plan refusal: %s", async (kind, reason) => {
  const base = topic("overview", ["README"], null);
  const topics = [base];
  if (kind === "unknown-source") base.paths = ["README.md"];
  if (kind === "unavailable-page") base.pageIDs = ["00000000-0000-4000-8000-000000000001"];
  if (kind === "missing-parent") topics.push({ ...base, slug: "guide", parentSlug: "not-a-page" });
  if (kind === "missing-root") base.parentSlug = "not-a-page";
  const readme = { path: "README", content: "Hello World!\n" };
  const res = await runRaw({
    inventory: [{ path: "README", sha: "b".repeat(40), size: 13 }],
    sources: [readme],
    readFiles: async () => [readme],
    topics,
  });
  expect(errMsg(res.error)).toContain(reason);
  expect([res.reqs, res.pubs]).toEqual([2, 0]);
});

test("planner receives configured native ActorTemplate first in bounded manifest map", async () => {
  const actor = "ops/native/project-runtime.json";
  const pkgs = Array.from({ length: 60 }, (_, i) => `packages/package-${i}/package.json`);
  const inv = [
    ...pkgs.map((path) => ({ path, sha: SHA, size: 30 })),
    { path: actor, sha: "b".repeat(40), size: 50 },
    { path: ".kabiro/system.json", sha: "c".repeat(40), size: 50 },
  ];
  const res = await runScenario({
    actorTemplatePath: actor,
    inventory: inv,
    topics: [topic("overview", [actor], null)],
  });
  const repo = res.seen.find((e) => e.role === "planner")?.prompt["repository"];
  expect(repo).toMatchObject({
    manifests: [actor, ".kabiro/system.json", ...pkgs.sort().slice(0, 38)],
  });
  expect(res.published).toHaveLength(1);
});

// 2. Checked progressive multi-topic workflow matrix

const CHECKER_RULES = [
  "normalized publication package, not a raw writer response",
  "Do not flag these fields or request schema changes",
  "Judge the current draft, not an earlier rejected version",
  "Never request source-code changes",
  "Clearly labelled advice",
  "Do not invent an overclaim that the draft does not make",
  "A topic purpose cannot require onward navigation to unpublished planned guides",
  "Repository-document pointers are optional, not a substitute publication gate",
];

const MATRIX_CASES = [
  "success",
  "wrong-parent",
  "publication-conflict",
  "repair-needs-rejected-research",
  "unread-research-once",
  "unread-research-always",
  "verbose-overview",
  "checker-budget-exhausted",
  "invalid-plan-once",
  "verbose-topic-plan",
  "bare-wiki-reference",
  "large-repository",
  "many-topics",
  "authority-change",
  "rate-limited-once",
  "shared-budget-exhausted",
  "one-sibling-fails",
  "large-source",
] as const;

test.each(MATRIX_CASES)(
  "checked progressive multi-topic workflow: %s",
  async (kind) => {
    const files = fileList(kind === "many-topics" ? 114 : 64, "src/flow-");
    if (kind === "large-repository")
      files.push(...fileList(3083, "apps/web/src/components/modules/services/feature-"));
    const topics = Array.from({ length: kind === "many-topics" ? 6 : 4 }, (_, i) =>
      topic(
        i ? `guide-${i}` : "overview",
        files.slice(i * 16, i * 16 + 16).map((f) => f.path),
        i ? "overview" : null,
        [],
        `Flow ${i}`,
      ),
    );
    const limit =
      kind === "checker-budget-exhausted" ? 4 : kind === "shared-budget-exhausted" ? 5 : 32;
    const budget = kind === "many-topics" ? null : { remaining: limit };
    const [pubSlugs, checkedSrc] = [new Set<string>(), new Set<string>()];
    const [resCalls, lookups] = [new Map<string, number>(), new Map<string, number>()];
    const corrections: Prompt[] = [];
    let [plans, researches, writes, checks] = [0, 0, 0, 0];

    const res = await runRaw({
      inventory: files,
      budget,
      delayMs: 10,
      ...(kind === "large-repository"
        ? { changedPaths: files.slice(0, 64).map((f) => f.path) }
        : {}),
      ...(kind === "publication-conflict"
        ? { publishError: new WikiPublicationConflict("Conflict") }
        : {}),
      authorize: async (n) => {
        if (kind === "authority-change" && n > 0)
          throw new Error("Wiki execution authority changed");
      },
      beforeRespond: (n) =>
        kind === "rate-limited-once" && n === 3
          ? {
              status: 429,
              body: { error: { message: "Rate limit" } },
              headers: { "retry-after": "0" },
            }
          : undefined,
      readFiles: async (paths) => {
        const content =
          kind === "large-source"
            ? "export const valid = true;\n".repeat(520)
            : "export const valid = true;";
        return paths.map((path) => ({ path, content }));
      },
      onPublish: (o) => {
        for (const p of o.pages) {
          pubSlugs.add(p.slug);
          expect(p.body).not.toContain("## Sources");
          if (kind === "wrong-parent")
            expect(p.parentSlug).toBe(p.slug === "overview" ? null : "overview");
          if (kind === "bare-wiki-reference") expect(p.body).not.toContain("See #wiki/overview");
        }
      },
      reply: ({ role, system, prompt }) => {
        const inp = (prompt.input ?? prompt) as {
          topic: (typeof topics)[number];
          issues?: string[];
          sources?: Array<{ path: string }>;
          currentPages?: unknown[];
          findings?: unknown;
        };
        if (role === "planner") {
          plans++;
          if (prompt.correction) corrections.push(prompt);
          if (kind === "verbose-topic-plan" && plans === 2)
            expect(JSON.stringify(prompt)).toContain("800");
          const base = kind === "checker-budget-exhausted" ? topics.slice(0, 1) : topics;
          const mapped = base.map((t, i) => ({
            ...t,
            ...(i === 0 && kind === "invalid-plan-once" && plans === 1
              ? { paths: ["src/missing.ts"] }
              : {}),
            ...(i === 1 && kind === "verbose-topic-plan" && plans === 1
              ? { purpose: "x".repeat(801) }
              : {}),
          }));
          return { output: { topics: mapped } };
        }
        if (role === "investigator") {
          researches++;
          const slug = inp.topic.slug;
          const nth = (resCalls.get(slug) ?? 0) + 1;
          resCalls.set(slug, nth);
          const r = lookups.get(slug) ?? 0;
          if (kind === "many-topics" && r < 3) {
            lookups.set(slug, r + 1);
            return {
              tool: [files[96 + topics.findIndex((t) => t.slug === slug) * 3 + r]?.path ?? ""],
            };
          }
          const rej = prompt.rejectedResult as
            | { findings?: Array<{ claim?: string; paths?: string[] }> }
            | undefined;
          const rejOk =
            rej?.findings?.[0]?.claim?.length === 6001 &&
            prompt.correction?.includes("findings.0.claim");
          if (prompt.correction && kind.startsWith("unread-research")) {
            expect(prompt.correction).toContain("Research cites unread source: src/flow-63.ts");
            expect(prompt.correction).toContain("use readSource");
            expect(rej?.findings?.[0]?.paths).toEqual(["src/flow-63.ts"]);
          }
          const overlong =
            kind === "repair-needs-rejected-research" && slug === "overview" && nth <= 2 && !rejOk;
          const unread =
            kind === "unread-research-always" ||
            (kind === "unread-research-once" && slug === "overview" && nth === 1);
          const paths = unread ? ["src/flow-63.ts"] : inp.topic.paths.slice(0, 8);
          return {
            output: {
              findings: [{ claim: overlong ? "x".repeat(6001) : "Verified", paths }],
              uncertainties: [],
            },
          };
        }
        if (role === "writer") {
          writes++;
          if (inp.topic.parentSlug) expect(pubSlugs.has(inp.topic.parentSlug)).toBe(true);
          expect(inp.sources?.map((s) => s.path)).toEqual(inp.topic.paths.slice(0, 8));
          expect(inp.currentPages).toEqual([]);
          const root = inp.topic.slug === "overview";
          let body = `Verified ${inp.topic.slug}.${inp.topic.parentSlug ? "\n\n[Overview](#wiki/overview)" : ""}`;
          if (!inp.issues?.length) {
            if (kind === "bare-wiki-reference" && inp.topic.slug === "guide-1")
              body = "See #wiki/overview.";
            else if (kind === "verbose-overview" && root) body = "x".repeat(overviewHardLimit + 1);
            else if (root) body = "Verified.\n\n## Sources\n\nNoise.";
          }
          const extra = kind === "wrong-parent" && !root ? { parentSlug: null } : {};
          return { output: { pages: [{ body, ...extra, sources: inp.topic.paths }] } };
        }
        checks++;
        expect(inp.findings).toBeUndefined();
        for (const rule of CHECKER_RULES) expect(system).toContain(rule);
        if (kind === "large-source" && !checkedSrc.has(inp.topic.slug)) {
          checkedSrc.add(inp.topic.slug);
          return { tool: inp.topic.paths.slice(0, 1) };
        }
        const issues =
          kind === "one-sibling-fails" && inp.topic.slug === "guide-1" ? ["Unsupported"] : [];
        return { output: { issues } };
      },
    });

    const failures: Partial<
      Record<(typeof MATRIX_CASES)[number], [string | null, number, boolean?]>
    > = {
      "authority-change": ["Wiki execution authority changed", 0],
      "checker-budget-exhausted": ["Wiki topic failed bounded quality checks", 0],
      "unread-research-always": ["Research cites unread source: src/flow-63.ts", 0],
      "shared-budget-exhausted": [null, 0, true],
      "publication-conflict": ["Conflict", 0],
      "one-sibling-fails": ["Wiki topic failed bounded quality checks", 3],
    };
    const fail = failures[kind];
    if (fail) {
      if (fail[2]) expect(knownModelRejection(res.error)).toBe(true);
      else expect(errMsg(res.error)).toContain(fail[0] ?? "");
      expect(res.pubs).toBe(fail[1]);
      if (kind === "authority-change") expect(res.reqs).toBe(1);
      if (kind === "checker-budget-exhausted") expect([res.reqs, checks]).toEqual([4, 0]);
      if (kind === "unread-research-always") expect(researches).toBeGreaterThanOrEqual(2);
      if (kind === "shared-budget-exhausted") expect([res.reqs, budget?.remaining]).toEqual([5, 0]);
      return;
    }

    expect(res.error).toBeUndefined();
    expect([res.outcome?.pages.length, res.overlaps, res.maxInFlight <= 4]).toEqual([0, 0, true]);
    if (kind === "invalid-plan-once") {
      const rejTopics = corrections[0]?.rejectedResult?.["topics"] as Array<{ paths?: string[] }>;
      expect(rejTopics?.[0]?.paths).toEqual(["src/missing.ts"]);
      expect(corrections[0]?.correction).toContain("Unknown seed paths: src/missing.ts");
    }
    if (kind === "rate-limited-once") expect(budget?.remaining).toBe(32 - res.reqs);
    if (kind === "large-repository") {
      expect(res.largest).toBeLessThan(60_000);
      expect([...res.toolNames]).toEqual(
        expect.arrayContaining(["readSource", "listDirectory", "findFiles"]),
      );
    }
    if (kind === "success") {
      const done = res.progress.map((e) => e.topicsDone);
      expect([res.maxInFlight > 1, done]).toEqual([true, [...done].sort((a, b) => a - b)]);
      expect(res.progress[0]).toMatchObject({
        phase: "writing",
        topicsTotal: 4,
        topicsDone: 0,
        currentTopic: "Flow 0",
      });
      expect(res.progress.at(-1)).toMatchObject({
        phase: "publishing",
        topicsTotal: 4,
        topicsDone: 4,
        currentTopic: null,
      });
      expect(res.progress.at(-1)?.stats?.modelSteps).toBeGreaterThanOrEqual(res.reqs - 1);
    }
    if (kind === "many-topics") {
      expect([res.reqs > 32, res.pubs, res.readSet.size]).toEqual([true, 6, 114]);
      return;
    }
    expect([res.readSet.size, res.fetched, res.pubs]).toEqual([64, 64, 4]);
    expect(writes).toBe(kind === "verbose-overview" || kind === "bare-wiki-reference" ? 5 : 4);
    expect(checks).toBe(kind === "large-source" ? 8 : 4);
    if (kind === "large-source")
      expect([res.truncated, res.largest < 120_000]).toEqual([true, true]);
    expect(researches).toBe(
      kind === "repair-needs-rejected-research" || kind === "unread-research-once" ? 5 : 4,
    );
    expect(plans).toBe(kind === "invalid-plan-once" || kind === "verbose-topic-plan" ? 2 : 1);
  },
  20_000,
);

// 3. Existing Wiki identity, human-preserving merges & publication link gate

test.each(["update", "no-op", "foreign-id", "identity-field", "checked-retry"] as const)(
  "existing Wiki writer preserves Kabiro-owned identity: %s",
  async (kind) => {
    const cur = snap({
      slug: "original-guide",
      title: "Original",
      body: "Human.",
      version: 2,
      parentId: crypto.randomUUID(),
    });
    const res = await runRaw({
      pages: [cur],
      ...(kind === "checked-retry" ? { completedPageIDs: [cur.id] } : {}),
      inventory: [{ path: "src/main.ts", sha: SHA, size: 30 }],
      topics: [topic("planned-package", ["src/main.ts"], null, [cur.id])],
      reply: ({ role }) => {
        if (role !== "writer") return undefined;
        if (kind === "no-op") return { output: { pages: [] } };
        const id = kind === "foreign-id" ? crypto.randomUUID() : cur.id;
        const extra = kind === "identity-field" ? { slug: "renamed" } : {};
        return {
          output: {
            pages: [
              {
                id,
                title: "Updated",
                body: "Human.\n\nVerified.",
                sources: ["src/main.ts"],
                ...extra,
              },
            ],
          },
        };
      },
      onPublish: (o) => {
        const expected = {
          id: cur.id,
          slug: "original-guide",
          title: "Updated",
          body: "Human.\n\nVerified.",
          sources: ["src/main.ts"],
          parentSlug: null,
        };
        expect(o.pages).toEqual(kind === "no-op" ? [] : [expected]);
      },
    });
    if (kind === "foreign-id" || kind === "identity-field") {
      expect(errMsg(res.error)).toContain("Structured output validation failed");
      expect(res.pubs).toBe(0);
    } else {
      expect(res.error).toBeUndefined();
      expect(res.pubs).toBe(kind === "checked-retry" ? 0 : 1);
      if (kind === "checked-retry") expect(count(res.seen, "planner")).toBe(1);
    }
  },
);

test("checker reviews human-merged overview and keeps restored links gated", async () => {
  const [base, ref, intro] = ["Starter app.", "Handover: KNO-4C.", "Final flight overview."];
  const human = `${ref} Release team owns demo.`;
  const cur = snap({ slug: "overview", title: "Final flight", body: `${base}\n\n${human}` });
  const src = { path: "README.md", content: `# Final flight\n\n${intro}` };
  const checked: string[] = [];
  let [genBody, pubBody] = [base, cur.body];
  const res = await runScenario({
    pages: [cur],
    inventory: [{ path: src.path, sha: SHA, size: src.content.length }],
    sources: [src],
    readFiles: async () => [src],
    topics: [topic(cur.slug, [src.path], null, [cur.id])],
    preparePublication: (o) => prepareWikiPublication([{ ...cur, generatedBody: genBody }], o),
    reply: ({ role, prompt, index }) => {
      if (role === "writer") {
        expect(JSON.stringify(prompt)).not.toContain('"generatedBody"');
        if (index === 1)
          expect(prompt["previousDraft"]).toMatchObject({
            pages: [{ body: `${intro}\n\n${ref}\n\n${human}` }],
          });
        return {
          output: upd(cur.id, cur.title, index === 0 ? `${intro}\n\n${ref}` : intro, [src.path]),
        };
      }
      if (role === "checker") {
        const body = (prompt["draft"] as WikiGenerationOutput).pages[0]?.body ?? "";
        checked.push(body);
        expect([body.includes(human), body.split(ref).length - 1]).toEqual([
          true,
          index === 0 ? 2 : 1,
        ]);
        return { output: { issues: [], advisory: index === 0 ? ["Keep handover once."] : [] } };
      }
      return undefined;
    },
    onPublish: (o, pages) => {
      expect(o.pages[0]?.body).toBe(intro);
      const merged = mergeGeneratedDocument(genBody, pubBody, o.pages[0]?.body ?? "");
      expect(merged.conflict).toBe(false);
      [genBody, pubBody] = [merged.generatedBody, merged.body];
      const next = pages.find((p) => p.id === cur.id);
      if (next) next.body = merged.body;
    },
  });
  expect([pubBody, genBody, checked.at(-1)]).toEqual([
    `${intro}\n\n${human}`,
    intro,
    `${intro}\n\n${human}`,
  ]);
  expect([count(res.seen, "writer"), count(res.seen, "checker"), res.requests?.remaining]).toEqual([
    2, 2, 54,
  ]);

  const broken = snap({
    slug: "guide",
    title: "Guide",
    body: "Old.\n\nSee #wiki/missing.",
    version: 2,
  });
  const gated = await runRaw({
    pages: [broken],
    topics: [topic("guide", ["src/file-0.ts"], null, [broken.id])],
    preparePublication: (o) => prepareWikiPublication([{ ...broken, generatedBody: "Old." }], o),
    reply: ({ role }) =>
      role === "writer"
        ? { output: upd(broken.id, broken.title, "Now.", ["src/file-0.ts"]) }
        : undefined,
  });
  expect(errMsg(gated.error)).toContain("Wiki topic failed bounded quality checks");
  expect([count(gated.seen, "writer"), count(gated.seen, "checker"), gated.pubs]).toEqual([
    3, 0, 0,
  ]);
});

// 4. Merged fast path, bounded tool rounds, evidence citations & diagnostics

test("small root merges into one writer; large/child keeps investigators; tool rounds are bounded", async () => {
  const smallPaths = ["src/file-0.ts", "src/file-1.ts", "src/file-2.ts"];
  const small = await runScenario({ topics: [topic("overview", smallPaths, null)] });
  expect([
    count(small.seen, "investigator"),
    count(small.seen, "writer"),
    count(small.seen, "checker"),
  ]).toEqual([0, 1, 1]);
  const w = small.seen.find((e) => e.role === "writer");
  expect(w?.prompt["findings"]).toBeUndefined();
  expect(((w?.prompt["sources"] ?? []) as Array<{ path: string }>).map((f) => f.path)).toEqual(
    smallPaths,
  );

  const many = fileList(9).map((f) => f.path);
  const large = await runScenario({
    topics: [topic("overview", many, null), topic("guide", ["src/file-0.ts"], "overview")],
  });
  expect([count(large.seen, "investigator"), large.published.map((e) => e.slug)]).toEqual([
    2,
    ["overview", "guide"],
  ]);

  for (const [role, rounds] of [
    ["investigator", 6],
    ["writer", 3],
  ] as const) {
    const res = await runScenario({
      topics: [topic("overview", role === "writer" ? ["src/file-0.ts"] : many, null)],
      reply: ({ role: cur, toolChoice }) =>
        cur === role && toolChoice !== "none" ? { tool: ["src/file-5.ts"] } : undefined,
    });
    expect(count(res.seen, role)).toBe(rounds + 1);
    expect(res.progress.at(-1)?.stats?.toolRounds).toBeGreaterThanOrEqual(rounds);
  }
});

test.each(["seeded", "cached tool read"] as const)(
  "merged existing update accepts %s evidence, preserves human note and checks pinned draft",
  async (mode) => {
    const commit = "8689987fd9f9d05fe8485a41e3e52cca069a9c3e";
    const human = "Human note: check release window.";
    const cur = snap({ slug: "app-tests", title: "App", body: `Old.\n\n${human}` });
    const cited = mode === "seeded" ? "src/file-0.ts" : "src/file-1.ts";
    const src = { path: cited, content: `export const delivered = "${commit}";` };
    const body = `Exposes delivered.\n\n${human}`;
    const res = await runScenario({
      pages: [cur],
      commit,
      sources: mode === "seeded" ? [src] : [],
      topics: [topic(cur.slug, ["src/file-0.ts"], null, [cur.id])],
      readFiles: async (paths) =>
        paths.map((p) => (p === cited ? src : { path: p, content: "export const ok = 1;" })),
      reply: ({ role, prompt, index }) => {
        if (role === "planner" && mode === "cached tool read" && index === 0)
          return { tool: [cited] };
        if (role === "writer") {
          expect(prompt["findings"]).toBeUndefined();
          if (mode === "cached tool read" && index === 0) return { tool: [cited] };
          if (mode === "seeded") expect(prompt["sources"]).toMatchObject([src]);
          return { output: upd(cur.id, cur.title, body, [cited]) };
        }
        if (role === "checker") expect(prompt["sources"]).toEqual([src]);
        return undefined;
      },
    });
    expect([
      count(res.seen, "investigator"),
      count(res.seen, "writer"),
      count(res.seen, "checker"),
    ]).toEqual([0, mode === "seeded" ? 1 : 2, 1]);
    expect(res.reads.flat().filter((p) => p === cited)).toHaveLength(1);
    expect(res.pages).toMatchObject([
      { id: cur.id, body, citations: [{ path: cited, commitSha: commit }] },
    ]);
  },
);

test("source repair gives exact citation choices and admits a new successful readSource", async () => {
  const [seed, added] = ["src/file-0.ts", "src/file-1.ts"];
  const cur = snap({ slug: "app-tests", title: "App", body: "Existing.\n\nHuman note." });
  const src = { path: added, content: "export const submitted = true;" };
  const body = "Exposes submitted.\n\nHuman note.";
  const res = await runScenario({
    pages: [cur],
    topics: [topic(cur.slug, [seed], null, [cur.id])],
    readFiles: async (paths) =>
      paths.map((p) => (p === added ? src : { path: p, content: "export const ok = 1;" })),
    reply: ({ role, index }) => {
      if (role === "writer") {
        if (index === 1) return { tool: [added] };
        return {
          output: upd(
            cur.id,
            cur.title,
            index === 2 ? `${body}\n\nUnsupported.` : body,
            index === 0 ? [] : [added],
          ),
        };
      }
      return role === "checker"
        ? { output: { issues: index === 0 ? ["Remove unsupported."] : [] } }
        : undefined;
    },
  });
  const writers = res.seen.filter((e) => e.role === "writer");
  expect(writers).toHaveLength(4);
  expect(writers[1]?.system).toContain("Every page.sources must be a nonempty array");
  expect(writers[1]?.prompt).toMatchObject({
    readPaths: [seed],
    issues: ["Wiki update must cite sources actually read"],
  });
  const rules = [
    "repository-relative path strings copied exactly",
    "readPaths",
    "sources[].path",
    "successful readSource result",
    "listDirectory and findFiles",
  ];
  for (const w of writers) for (const rule of rules) expect(w.system).toContain(rule);
  expect(writers.map((w) => w.prompt["readPaths"])).toEqual([
    [seed],
    [seed],
    [seed],
    [seed, added],
  ]);
  expect(res.reads).toEqual([[seed], [added]]);
  const checkers = res.seen.filter((e) => e.role === "checker");
  expect(checkers.map((c) => c.prompt["sources"])).toEqual([[src], [src]]);
  expect(checkers[1]?.prompt["previousIssues"]).toEqual(["Remove unsupported."]);
  expect(res.progress.at(-1)?.stats).toMatchObject({ modelSteps: 8, toolRounds: 1 });
});

const MALICIOUS = "https://invalid.example/private?token=fixture-only\n[kabiro] forged log";

test.each([
  ["empty", [[], []], "emptySourceLists=2 knownUnreadCitations=0 unknownCitationPaths=0"],
  [
    "known unread",
    [["src/file-1.ts"], ["src/file-0.ts"]],
    "emptySourceLists=0 knownUnreadCitations=1 unknownCitationPaths=0",
  ],
  [
    "noncanonical",
    [["./src/file-0.ts"], ["src/file-0.ts"]],
    "emptySourceLists=0 knownUnreadCitations=0 unknownCitationPaths=1",
  ],
  [
    "mixed",
    [[], ["src/file-0.ts", "src/file-1.ts", "src/file-1.ts", "src/unknown.ts", MALICIOUS]],
    "emptySourceLists=1 knownUnreadCitations=2 unknownCitationPaths=2",
  ],
  [
    "source limit",
    [Array<string>(64).fill("src/file-1.ts"), Array<string>(64).fill(MALICIOUS)],
    "emptySourceLists=0 knownUnreadCitations=64 unknownCitationPaths=64",
  ],
] as const)(
  "invalid citations fail after 3 rounds with bounded safe diagnostics: %s",
  async (_mode, citations, expected) => {
    const [human, secret] = ["Human note must not leak.", "Private source must not leak."];
    const pages = ["application-and-tests", "test-guide"].map((slug) =>
      snap({ slug, body: human }),
    );
    const msgs: string[] = [];
    const spies = (["error", "info", "warn", "log", "debug"] as const).map((fn) =>
      spyOn(console, fn).mockImplementation((...v: unknown[]) => {
        msgs.push(v.map(String).join(" "));
      }),
    );
    try {
      const res = await runRaw({
        pages,
        topics: [
          topic(
            "application-and-tests",
            ["src/file-0.ts"],
            null,
            pages.map((p) => p.id),
          ),
        ],
        readFiles: async (paths) => paths.map((path) => ({ path, content: secret })),
        reply: (e) => {
          if (e.role === "planner" && e.index === 0) return { tool: ["src/file-1.ts"] };
          if (e.role !== "writer") return undefined;
          const out = pages.map((p, i) => ({
            id: p.id,
            title: p.title,
            body: `${human}\n\nUpdated.`,
            sources: [...(citations[i] ?? [])],
          }));
          return { output: { pages: out } };
        },
      });
      expect(errMsg(res.error)).toContain("Wiki topic failed bounded quality checks");
      const diags = msgs.filter((l) => l.includes("rejected before the check:"));
      const line = (r: number) =>
        `[kabiro] Wiki topic application-and-tests round ${r} rejected before the check: Wiki update must cite sources actually read | sourceRejections ${expected}`;
      expect(diags).toEqual([1, 2, 3].map(line));
      expect(diags.every((l) => l.length < 400)).toBe(true);
      for (const s of [
        "src/file-0.ts",
        "src/file-1.ts",
        "fixture-only",
        "forged log",
        human,
        secret,
      ])
        expect(msgs.join("\n")).not.toContain(s);
      expect([count(res.seen, "writer"), count(res.seen, "checker"), res.pubs]).toEqual([3, 0, 0]);
      expect(res.reads.flat()).toEqual(["src/file-1.ts", "src/file-0.ts"]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  },
);

test.each([
  ["rewording only", ["src/other.ts"], "Run `npm test` to verify within 5 minutes.", 0],
  ["cited file changed", ["src/file-0.ts"], "Run `npm test` to verify within 5 minutes.", 1],
  ["new fact added", ["src/other.ts"], "Run `npm run build` to verify within 5 minutes.", 1],
] as const)(
  "checker skips only wording-only updates: %s",
  async (_name, changedPaths, body, checks) => {
    const cur = snap({
      slug: "guide",
      title: "Guide",
      body: "To verify run `npm test`. Finishes within 5 minutes.",
      version: 2,
    });
    const res = await runScenario({
      pages: [cur],
      changedPaths: [...changedPaths],
      topics: [topic("guide-update", ["src/file-0.ts"], null, [cur.id])],
      reply: ({ role }) =>
        role === "writer" ? { output: upd(cur.id, "Guide", body, ["src/file-0.ts"]) } : undefined,
    });
    expect([count(res.seen, "checker"), res.published.length]).toEqual([checks, 1]);
  },
);

// 5. Quality/advisory repair rounds & structured output recovery

test("quality failure runs 3 rounds, advisory earns 1 repair, and repairs carry prior draft/issues", async () => {
  const rej = await runRaw({
    topics: [topic("overview", ["src/file-0.ts"], null)],
    reply: (e) => (e.role === "checker" ? { output: { issues: ["Invented"] } } : undefined),
  });
  expect(errMsg(rej.error)).toContain("Wiki topic failed bounded quality checks");
  expect([count(rej.seen, "writer"), count(rej.seen, "checker")]).toEqual([3, 3]);

  let checks = 0;
  const adv = await runScenario({
    topics: [topic("overview", ["src/file-0.ts"], null)],
    reply: ({ role }) =>
      role === "checker"
        ? { output: { issues: [], advisory: [checks++ === 0 ? "Tighten" : "Still unhappy"] } }
        : undefined,
  });
  expect([count(adv.seen, "writer"), count(adv.seen, "checker"), adv.published.length]).toEqual([
    2, 2, 1,
  ]);

  const rep = await runScenario({
    topics: [topic("overview", ["src/file-0.ts"], null)],
    reply: ({ role, index }) =>
      role === "writer"
        ? { output: page(`Draft ${index}.`) }
        : role === "checker"
          ? { output: { issues: index === 0 ? ["Unsupported"] : [] } }
          : undefined,
  });
  const [ws, cs] = [
    rep.seen.filter((e) => e.role === "writer"),
    rep.seen.filter((e) => e.role === "checker"),
  ];
  expect(ws[0]?.prompt["previousDraft"]).toBeUndefined();
  expect(cs[0]?.prompt["previousIssues"]).toBeUndefined();
  expect(ws[1]?.prompt["previousDraft"]).toBeDefined();
  expect([ws[1]?.prompt["issues"], cs[1]?.prompt["previousIssues"]]).toEqual([
    ["Unsupported"],
    ["Unsupported"],
  ]);
});

const RECOVERY_CASES =
  "truncated-json minimal-json-final always-invalid empty-repaired stray-identity-dropped footer-and-planned-link parentless-guide-under-overview".split(
    " ",
  );

test.each(RECOVERY_CASES)(
  "structured output recovery and new-topic normalization: %s",
  async (kind) => {
    const paths = ["src/file-0.ts"];
    const topics =
      kind === "footer-and-planned-link"
        ? [topic("overview", paths, null), topic("setup", paths, "overview")]
        : kind === "parentless-guide-under-overview"
          ? [topic("overview", paths, null), topic("guide", paths, null)]
          : [topic("overview", paths, null)];
    const res = await runRaw({
      topics,
      reply: (e) => {
        if (e.role !== "writer") return undefined;
        if (kind === "truncated-json")
          return e.index === 0
            ? { raw: '{"pages":[{"body":"Stops mid', finish: "length" }
            : { output: page("Short.") };
        if (kind === "minimal-json-final")
          return e.index < 2
            ? { output: { pages: [...page("1.").pages, ...page("2.").pages] } }
            : { output: page("Valid.") };
        if (kind === "always-invalid") return { output: { pages: [] } };
        if (kind === "empty-repaired")
          return e.index === 0 ? { output: { pages: [] } } : { output: page("Overview.") };
        if (kind === "stray-identity-dropped")
          return {
            output: { pages: [{ title: "Own", slug: "own", body: "Verified.", sources: paths }] },
          };
        if (kind === "footer-and-planned-link")
          return {
            output: page("See [Setup](#wiki/setup) next.\n\n## Sources\n\n- src/file-0.ts", paths),
          };
        const slug = (e.prompt["topic"] as { slug: string }).slug;
        return { output: page(slug === "guide" ? "Long guide. ".repeat(200) : "Short.", paths) };
      },
    });
    const writers = res.seen.filter((e) => e.role === "writer");
    if (kind === "always-invalid") {
      expect(errMsg(res.error)).toContain("Structured output validation failed");
      expect(writers).toHaveLength(3);
      return;
    }
    expect(res.error).toBeUndefined();
    if (kind === "truncated-json") {
      expect([writers.length, writers[1]?.maxTokens]).toEqual([
        2,
        (writers[0]?.maxTokens ?? 0) * 2,
      ]);
      expect(writers[1]?.prompt.correction).toContain("Return a shorter result");
    } else if (kind === "minimal-json-final") {
      expect([writers.length, writers[2]?.toolChoice]).toEqual([3, "none"]);
      expect(writers[2]?.prompt.correction).toContain("Return only the JSON for this schema");
    } else if (kind === "empty-repaired") expect(writers).toHaveLength(2);
    else if (kind === "stray-identity-dropped") {
      expect(writers).toHaveLength(1);
      expect(res.published[0]).toMatchObject({ slug: "overview", title: "Title overview" });
    } else if (kind === "footer-and-planned-link")
      expect([writers.length, res.published[0]?.body]).toEqual([2, "See Setup next."]);
    else
      expect(res.published.map((e) => [e.slug, e.parentSlug])).toEqual([
        ["overview", null],
        ["guide", "overview"],
      ]);
  },
);

// 6. Whole-Wiki plan coverage, review contract & pre-execution repair

test("plan review schema rejects malformed shapes; coverage previews are bounded, retry 429s, and finish before writers", async () => {
  const bad = [
    { findings: [{ kind: "actionable", readerTask: "Setup", sourcePaths: ["README.md"] }] },
    { findings: [{ kind: "actionable", requiredChange: "Add", sourcePaths: ["README.md"] }] },
    {
      findings: [
        { kind: "actionable", readerTask: "Setup", requiredChange: "Add", sourcePaths: [] },
      ],
    },
    { findings: [{ kind: "nonissue", reason: "Covered", requiredChange: "Add" }] },
    { findings: [{ kind: "unknown", reason: "Covered" }] },
    { findings: [], issues: ["Missing"] },
  ];
  expect(bad.every((r) => !wikiPlanReviewSchema.safeParse(r).success)).toBe(true);

  const large = { path: "docs/large.md", content: `# Large\n${"Run npm test.\n".repeat(900)}` };
  let refusals = 0;
  let reviewed: Array<{ content: string; truncated?: boolean }> = [];
  const budget = { remaining: 10 };
  await runScenario({
    pages: [snap({ slug: "overview", body: "Run npm test.", version: 1 })],
    inventory: [{ path: large.path, sha: "b".repeat(40), size: large.content.length }],
    changedPaths: [],
    sources: [large],
    budget,
    readFiles: async () => [large],
    coverage: ({ prompt }) => {
      if (refusals++ === 0)
        return {
          status: 429,
          body: { error: { message: "Rate limit" } },
          headers: { "retry-after-ms": "5" },
        };
      reviewed = prompt["sources"] as typeof reviewed;
      return { output: { findings: [] } };
    },
    onPublish: () => {
      throw new Error("Empty plan publishes nothing");
    },
  });
  expect([
    refusals,
    budget.remaining,
    reviewed[0]?.truncated,
    (reviewed[0]?.content.length ?? 9999) <= 2_000,
  ]).toEqual([2, 7, true, true]);

  const file = "src/file-0.ts";
  const [overview, setup] = [topic("overview", [file], null), topic("setup", [file], "overview")];
  let [coverageDone, writerStart] = [0, 0];
  const rep = await runScenario({
    sources: [{ path: file, content: "Setup." }],
    topics: [overview],
    coverage: async ({ prompt }) => {
      await Bun.sleep(30);
      coverageDone = performance.now();
      return {
        output: {
          findings: prompt["previousFindings"] ? [] : [finding("Setup", "Add setup.", [file])],
        },
      };
    },
    reply: ({ role, prompt }) => {
      if (role === "repair") {
        expect(prompt["plannedTopics"]).toEqual([overview]);
        return { output: { topics: [overview, setup] } };
      }
      if (role === "writer") writerStart ||= performance.now();
      return undefined;
    },
  });
  expect([writerStart > coverageDone, rep.published.map((e) => e.slug)]).toEqual([
    true,
    ["overview", "setup"],
  ]);
});

const COVERAGE_CASES = [
  ["missing-guide", null],
  ["genuine-no-op", null],
  ["nonissue", null],
  ["mixed-findings", "Wiki topic plan omits essential reader coverage"],
  ["malformed-coverage", "Structured output validation failed"],
  ["unread-evidence", "Research cites unread source: src/unread.ts"],
  ["unavailable-reviewer", ""],
  ["valid-root-update", null],
  ["empty-repair", "Wiki topic plan omits essential reader coverage"],
  ["reject-duplicate", null],
  ["reject-completed-duplicate", null],
  ["update-owner", null],
  ["repeated-owner", "Unavailable or repeated pageIDs"],
  ["completed-owner", "Unavailable or repeated pageIDs"],
  ["removed-parent", "Every parent must name an earlier planned topic"],
] as const;

test.each(COVERAGE_CASES)(
  "whole-Wiki coverage & pre-execution plan repair: %s",
  async (mode, reason) => {
    const human = "Human release handover.";
    const root = snap({ slug: "overview", title: "Project", body: `npm test.\n\n${human}` });
    const src = { path: "docs/forms.md", content: "# Local Forms\nnpm run check." };
    const paths = [src.path];
    const isFull = mode === "valid-root-update" || mode === "empty-repair";
    const isNoPlan =
      "missing-guide genuine-no-op nonissue mixed-findings malformed-coverage unread-evidence unavailable-reviewer"
        .split(" ")
        .includes(mode);
    const pages = isFull
      ? [
          root,
          ...["app-tests", "production"].map((s) =>
            snap({ slug: s, body: `Old ${s}.`, parentId: root.id }),
          ),
        ]
      : [root];
    const initialTopics = isNoPlan
      ? []
      : isFull
        ? [
            topic(root.slug, paths, null, [root.id]),
            topic("orientation-copy", paths, root.slug),
            ..."account pre-demo demo-accts session"
              .split(" ")
              .map((s) => topic(s, paths, root.slug)),
          ]
        : [topic("forms-copy", paths, mode === "removed-parent" ? root.slug : null)];
    const updateRoot = topic(root.slug, paths, null, [root.id]);
    const added = topic("forms-development", paths, root.slug, [], "Local Forms");
    const repairedTopics: Partial<Record<typeof mode, ReturnType<typeof topic>[]>> = {
      "missing-guide": [added],
      "valid-root-update": initialTopics.filter((t) => t.slug !== "orientation-copy"),
      "update-owner": [updateRoot],
      "repeated-owner": [updateRoot, topic("second-owner", paths, null, [root.id])],
      "completed-owner": [updateRoot],
      "removed-parent": [topic("child", paths, "forms-copy")],
    };
    const prep = (o: WikiGenerationOutput) =>
      prepareWikiPublication([{ ...root, generatedBody: "npm test." }], o);
    let [writing, maxWriting, covCalls] = [0, 0, 0];
    const res = await runRaw({
      pages,
      ...(mode === "reject-completed-duplicate" || mode === "completed-owner"
        ? { completedPageIDs: [root.id] }
        : {}),
      inventory: [
        { path: src.path, sha: "b".repeat(40), size: src.content.length },
        { path: "src/unread.ts", sha: "c".repeat(40), size: 30 },
      ],
      changedPaths: paths,
      sources: [src],
      readFiles: async () => [src],
      topics: initialTopics,
      preparePublication: prep,
      coverage: ({ system, prompt }) => {
        covCalls++;
        expect(system).toContain("Reject a new topic whose reader task is already covered");
        expect(system).toContain("Do not invent a requiredChange");
        if (prompt["previousFindings"]) expect(prompt["previousTopics"]).toEqual(initialTopics);
        if (mode === "unavailable-reviewer")
          return { status: 503, body: { error: { message: "Unavailable" } } };
        if (mode === "malformed-coverage") return { output: { findings: [], issues: ["bad"] } };
        const nonissue = { kind: "nonissue", reason: "Current pages suffice." };
        const act = finding(
          "Local setup",
          "Fix coverage.",
          mode === "unread-evidence" ? ["src/unread.ts"] : paths,
        );
        const list =
          mode === "genuine-no-op" || (reason === null && covCalls === 2)
            ? []
            : mode === "nonissue"
              ? [nonissue]
              : mode === "mixed-findings"
                ? [nonissue, act]
                : [act];
        return { output: { findings: list } };
      },
      reply: async (e) => {
        if (e.role === "planner") {
          expect(e.system).toContain("Prefer updating an existing page by pageIDs");
          expect(e.system).toContain("documentedAreas are source exploration hints");
          return { output: { topics: initialTopics } };
        }
        if (e.role === "repair") {
          expect((e.prompt.input ?? e.prompt)["currentPages"]).toEqual(pages);
          expect(JSON.stringify(e.prompt)).not.toContain('"kind":"nonissue"');
          return { output: { topics: repairedTopics[mode] ?? [] } };
        }
        if (e.role === "writer") {
          maxWriting = Math.max(maxWriting, ++writing);
          await Bun.sleep(15);
          writing--;
          const t = e.prompt["topic"] as ReturnType<typeof topic>;
          return t.pageIDs.length
            ? { output: upd(root.id, root.title, "npm run check.", paths) }
            : undefined;
        }
        if (
          e.role === "checker" &&
          (e.prompt["draft"] as WikiGenerationOutput).pages[0]?.id === root.id
        )
          expect((e.prompt["draft"] as WikiGenerationOutput).pages[0]?.body).toContain(human);
        return undefined;
      },
      onPublish: (o, nextPages) => {
        const merged = prep(o).pages[0];
        const cur = nextPages.find((p) => p.id === root.id);
        if (merged?.id === root.id && cur) cur.body = merged.body;
      },
    });

    if (reason !== null) {
      expect(res.error).toBeDefined();
      if (reason) expect(errMsg(res.error)).toContain(reason);
      expect([res.pubs, count(res.seen, "writer"), count(res.seen, "investigator")]).toEqual([
        0, 0, 0,
      ]);
      return;
    }
    expect(res.error).toBeUndefined();
    if (mode === "genuine-no-op" || mode === "nonissue") {
      expect([count(res.seen, "repair"), covCalls, res.pubs]).toEqual([0, 1, 0]);
      return;
    }
    expect([count(res.seen, "repair"), covCalls]).toEqual([1, 2]);
    if (mode === "valid-root-update")
      expect([maxWriting > 1, maxWriting <= maximumTopicConcurrency, res.pubs]).toEqual([
        true,
        true,
        5,
      ]);
    else
      expect(res.published.map((e) => e.slug)).toEqual(
        mode === "missing-guide" ? [added.slug] : mode === "update-owner" ? [root.slug] : [],
      );
    const wantBody =
      mode === "valid-root-update" || mode === "update-owner"
        ? `npm run check.\n\n${human}`
        : root.body;
    expect(res.pages.find((p) => p.id === root.id)?.body).toBe(wantBody);
  },
);
