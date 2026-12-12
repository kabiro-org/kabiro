import { expect, spyOn, test } from "bun:test";
import { ModelExecutionBoundError } from "../../apps/kabiro/src/agents/models/execution-policy";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import { generateWiki } from "../../apps/kabiro/src/planning/knowledge/generation-agent";
import {
  WikiHumanEditConflict,
  WikiSourceEvidenceError,
  WikiTopicPlanError,
  WikiTopicQualityError,
} from "../../apps/kabiro/src/planning/knowledge/generation-failure";
import { WikiPublicationConflict } from "../../apps/kabiro/src/planning/knowledge/publication";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const offlineEnv = {
  KABIRO_FORGEJO_API_URL: "https://forge.invalid/api/v1/",
  KABIRO_FORGEJO_PUBLIC_URL: "https://forge.invalid",
  KABIRO_FORGEJO_OWNER: "owned",
  KABIRO_FORGEJO_TOKEN: "offline-not-a-credential",
  KABIRO_MODEL_BASE_URL: "https://provider.invalid/v1",
  KABIRO_MODEL_API_KEY: "offline-not-a-credential",
  KABIRO_PLANNING_MODEL_BASE_URL: "https://provider.invalid/v1",
  KABIRO_PLANNING_MODEL_API_KEY: "offline-not-a-credential",
  KABIRO_PROJECT_AGENT_MODEL: "controlled-wiki",
  KABIRO_AGENT_MODEL_ID: "controlled-wiki",
  KABIRO_MODEL_PROVIDER: "openai",
  KABIRO_PLANNING_MODEL_PROVIDER: "openai",
  KABIRO_AUTH_SECRET: "offline-wiki-wiring-fixture-signing-secret",
};

const controlledEnv = {
  KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
  KABIRO_FORGEJO_TOKEN: "controlled",
  KABIRO_FORGEJO_OWNER: "owned",
  KABIRO_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
  KABIRO_MODEL_API_KEY: "controlled",
  KABIRO_PROJECT_AGENT_MODEL: "controlled-wiki",
};

type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function withWikiEnv<T>(
  opts: {
    prefix: string;
    role?: "developer" | "product-contributor";
    defaultBranch?: string;
    repoUrl?: string;
    actorTemplatePath?: string;
    env: Record<string, string>;
    blockNetwork?: boolean;
  },
  run: (ctx: {
    db: Db;
    userID: string;
    projectID: string;
    fetchSpy?: ReturnType<typeof spyOn>;
    onCleanup: (fn: () => Promise<void> | void) => void;
  }) => Promise<T>,
) {
  const { env } = opts;
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const owned = await kabiroProcess();
  const db = owned.connect();
  const userID = uid(),
    projectID = uid();
  const cleanups: Array<() => Promise<void> | void> = [];
  const fetchSpy = opts.blockNetwork
    ? spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network admitted"))
    : undefined;
  try {
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${userID},'Owned Wiki author',${`${opts.prefix}-${userID}@kabiro.invalid`},true)`;
    await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`${opts.prefix}-${projectID}`},'Owned Wiki',${opts.repoUrl ?? "https://forge.invalid/owned/wiki.git"},
        ${opts.defaultBranch ?? "main"},${opts.actorTemplatePath ?? ".kabiro/actor-template.json"},${userID})`;
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${projectID},${userID},${opts.role ?? "developer"},${userID})`;
    return await run({ db, userID, projectID, fetchSpy, onCleanup: (fn) => cleanups.push(fn) });
  } finally {
    for (const fn of cleanups.reverse()) await fn();
    fetchSpy?.mockRestore();
    await db.client.end();
    await owned.dispose();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test.each(["version", "revision", "state"] as const)(
  "owned PostgreSQL Wiki publication keeps baselines private and fences changed %s",
  async (drift) => {
    await withWikiEnv(
      { prefix: "wiring", blockNetwork: true, env: offlineEnv },
      async ({ db, userID, projectID, fetchSpy, onCleanup }) => {
        const generationID = uid();
        const commit = "3e221e212b256976b9835629693c2a07b4c9396e";
        const note = "Human handover: arrange the review with the release team.";
        const base = "Old generated overview.";
        const row = {
          id: uid(),
          slug: "overview",
          title: "Overview",
          body: `${base}\n\n${note}`,
          generatedBody: base,
          version: 3,
          revisionId: String(uid()),
          parentId: null,
          state: "active",
          citations: [{ path: "README.md", commitSha: "a".repeat(40) }],
        };
        const inline = {
          ...row,
          id: uid(),
          revisionId: uid(),
          slug: "guide",
          title: "Guide",
          body: "The color is green.",
          generatedBody: "The color is blue.",
        };
        let calls = 0;
        const wiki = createKnowledgeController(
          db,
          {
            getDefaultBranch: async () => ({ name: "main", headSha: commit }),
            listFiles: async () => [{ path: "README.md", sha: "b".repeat(40), size: 20 }],
            getFileInfo: async () => ({
              sha: "b".repeat(40),
              content: "# Project\n\nCurrent guidance.",
            }),
          },
          async (input) => {
            calls++;
            expect(input.pages).toHaveLength(2);
            for (const p of input.pages) expect(p).not.toHaveProperty("generatedBody");
            const prepare = fixtureValue(input.preparePublication, "publication preparation");
            const publish = fixtureValue(input.publish, "checked publication");
            const output = (body: string, page = row) => ({
              pages: [
                {
                  id: page.id,
                  slug: page.slug,
                  title: page.title,
                  body,
                  parentSlug: null,
                  sources: ["README.md"],
                },
              ],
            });
            expect(() => prepare(output("The color is red.", inline))).toThrow(
              WikiHumanEditConflict,
            );
            if (calls === 1) {
              const first = output("Current generated overview.");
              const checked = prepare(first);
              expect(checked.pages[0]?.body).toBe(`Current generated overview.\n\n${note}`);
              const published = await publish(first);
              for (const p of published) expect(p).not.toHaveProperty("generatedBody");
              expect(published.find((p) => p.id === row.id)?.body).toBe(checked.pages[0]?.body);
              const [saved] = await db.client<
                { body: string; generatedBody: string; version: number; revisionId: string }[]
              >`
              SELECT current_body AS body,generated_body AS "generatedBody",version::integer AS version,current_revision_id AS "revisionId"
              FROM kabiro.knowledge_page WHERE id=${row.id}`;
              Object.assign(row, fixtureValue(saved, "published page"));
              expect(row.generatedBody).toBe("Current generated overview.");
              const [rev] = await db.client<{ body: string }[]>`
              SELECT rev->>'body' AS body FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE id=${row.id} AND rev->>'id'=${row.revisionId}`;
              expect(rev).toEqual({
                body: checked.pages[0]?.body ?? "",
              });
              const next = output("A later generated overview.");
              expect(prepare(next).pages[0]?.body).toBe(`A later generated overview.\n\n${note}`);
              if (drift === "state") {
                inline.state = "archived";
                await db.client`UPDATE kabiro.knowledge_page SET state='archived' WHERE id=${inline.id}`;
              } else {
                row.body += "\n\nA concurrent human note.";
                if (drift === "version") row.version++;
                else {
                  row.revisionId = uid();
                  const concurrentRevision = JSON.stringify([
                    {
                      id: row.revisionId,
                      ordinal: 5,
                      kind: "human",
                      title: row.title,
                      body: row.body,
                      sourceCommitSha: commit,
                      citations: [],
                      generationId: null,
                      createdBy: userID,
                      createdAt: new Date().toISOString(),
                    },
                  ]);
                  await db.client`UPDATE kabiro.knowledge_page SET revisions = revisions || ${concurrentRevision}::jsonb WHERE id=${row.id}`;
                }
                await db.client`UPDATE kabiro.knowledge_page SET current_body=${row.body},version=${row.version},current_revision_id=${row.revisionId} WHERE id=${row.id}`;
              }
              await expect(publish(next)).rejects.toThrow(WikiPublicationConflict);
              expect(
                await db.client`SELECT rev->>'id' AS id FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE rev->>'kind'='generated'`,
              ).toHaveLength(1);
              throw new WikiPublicationConflict("Retry the changed snapshot");
            }
            expect(calls).toBe(2);
            expect(input.completedPageIDs).toEqual([row.id]);
            if (drift === "state")
              expect(input.pages.find((p) => p.id === inline.id)?.state).toBe("archived");
            else
              expect(input.pages.find((p) => p.id === row.id)?.body).toContain(
                "A concurrent human note.",
              );
            return { pages: [] };
          },
        );
        onCleanup(() => wiki.close());
        for (const page of [row, inline]) {
          const initialRevisions = JSON.stringify([
            {
              id: page.revisionId,
              ordinal: 3,
              kind: "human",
              title: page.title,
              body: page.body,
              sourceCommitSha: "a".repeat(40),
              citations: [],
              generationId: null,
              createdBy: userID,
              createdAt: new Date().toISOString(),
            },
          ]);
          await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,version,source_commit_sha,revisions,created_by)
          VALUES(${page.id},${projectID},${page.slug},${page.title},${page.revisionId},${page.body},${page.generatedBody},${page.version},${"a".repeat(40)},${initialRevisions}::jsonb,${userID})`;
        }
        const now = new Date().toISOString();
        await db.client`UPDATE kabiro.project
          SET knowledge_state = jsonb_set(
            knowledge_state,
            '{generations}',
            COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([
              {
                id: generationID,
                projectId: projectID,
                state: "pending",
                sourceCommitSha: commit,
                pageCount: null,
                conflictCount: null,
                failure: null,
                createdBy: userID,
                modelId: "controlled-wiki",
                attemptId: null,
                modelConnectionId: null,
                modelConnectionVersion: null,
                progress: null,
                createdAt: now,
                updatedAt: now,
                completedAt: null,
              },
            ])}::jsonb
          )
          WHERE id=${projectID}`;
        await wiki.recover();
        await wiki.settle();
        expect(calls).toBe(2);
        expect((await wiki.generation(projectID))?.state).toBe("succeeded");
        expect(
          await db.client`SELECT rev->>'id' AS id FROM kabiro.knowledge_page, jsonb_array_elements(revisions) AS rev WHERE rev->>'kind'='generated'`,
        ).toHaveLength(1);
        expect(row.generatedBody).toBe("Current generated overview.");
        expect(row.body).toBe(
          `Current generated overview.\n\n${note}${drift === "state" ? "" : "\n\nA concurrent human note."}`,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );
  },
  30_000,
);

test.each(["README", "README.md"])(
  "extensionless README reaches the real checked Wiki bootstrap without inventing a source path: %s",
  async (path) => {
    await withWikiEnv(
      {
        prefix: "readme",
        defaultBranch: "master",
        repoUrl: "http://127.0.0.1:9/owned/wiki",
        env: controlledEnv,
      },
      async ({ db, userID, projectID, onCleanup }) => {
        const commit = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";
        const blob = "980a0d5f19a64b4b30a87d4206aade58726b60e3";
        const text = "Hello World!\n";
        const packets: Array<{
          paths: string[];
          sources: Array<{ path: string; content: string }>;
        }> = [];
        const plannerPackets: unknown[] = [];
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const input = (await request.json()) as {
              messages: Array<{ role: string; content: string }>;
            };
            const system = input.messages
              .filter((m) => m.role === "system")
              .map((m) => m.content)
              .join("\n");
            let output: unknown;
            if (system.includes("Research manifests and core flows")) {
              plannerPackets.push(input);
              output = {
                topics: [
                  {
                    slug: "overview",
                    title: "Hello World",
                    purpose: "Introduce the greeting documented by the repository.",
                    paths: [path],
                    pageIDs: [],
                    parentSlug: null,
                  },
                ],
              };
            } else if (system.includes("Review the whole proposed Wiki topic plan"))
              output = { findings: [] };
            else if (system.includes("Investigate the topic's seed files"))
              output = { pages: [{ body: "The repository says Hello World!", sources: [path] }] };
            else output = { issues: [], advisory: [] };
            return Response.json({
              id: "owned-readme-bootstrap",
              object: "chat.completion",
              created: 1,
              model: "controlled-wiki",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: JSON.stringify(output) },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            });
          },
        });
        onCleanup(() => server.stop(true));
        const wiki = createKnowledgeController(
          db,
          {
            getDefaultBranch: async () => ({ name: "master", headSha: commit }),
            listFiles: async () => [{ path, sha: blob, size: 13 }],
            getFileInfo: async (_repo, requestedPath, ref) => {
              expect(requestedPath).toBe(path);
              expect(ref).toBe(commit);
              return { sha: blob, content: text };
            },
          },
          async (input) => {
            packets.push({ paths: input.inventory.map((f) => f.path), sources: input.sources });
            return generateWiki({
              ...input,
              connection: {
                provider: "openai",
                baseURL: `http://127.0.0.1:${server.port}/v1`,
                apiKey: "owned-test-not-a-secret",
              },
            });
          },
        );
        onCleanup(() => wiki.settle());
        await wiki.generate(projectID, userID);
        await wiki.settle();
        expect(packets).toEqual([{ paths: [path], sources: [{ path, content: text }] }]);
        expect(plannerPackets).toHaveLength(1);
        expect((await wiki.generation(projectID))?.["state"]).toBe("succeeded");
        const [page] = await db.client<
          Array<{ body: string; citations: Array<{ path: string; commitSha: string }> }>
        >`
          SELECT current_body AS body,citations FROM kabiro.knowledge_page WHERE project_id=${projectID}`;
        expect(page).toEqual({
          body: "The repository says Hello World!",
          citations: [{ path, commitSha: commit }],
        });
      },
    );
  },
  30_000,
);

test.each([
  ".kabiro/actor-template.json",
  "ops/native/project-runtime.json",
  "ops/native/project-runtime",
])(
  "Wiki bootstrap retains the configured native contract within its initial source budget: %s",
  async (actorTemplatePath) => {
    await withWikiEnv(
      { prefix: "native-wiki", actorTemplatePath, blockNetwork: true, env: offlineEnv },
      async ({ db, userID, projectID, fetchSpy, onCleanup }) => {
        const commit = "a".repeat(40);
        const files = [
          { path: "README.md", content: "# Native Project\n" },
          { path: actorTemplatePath, content: '{"containers":[{"name":"work"}]}' },
          { path: ".kabiro/system.json", content: '{"apps":[]}' },
          ...Array.from({ length: 60 }, (_, i) => ({
            path: `packages/package-${i}/package.json`,
            content: JSON.stringify({ name: `package-${i}` }),
          })),
        ].map((f, i) => ({
          ...f,
          sha: (i + 1).toString(16).padStart(40, "0"),
          size: f.content.length,
        }));
        const packets: Array<{ sources: Array<{ path: string; content: string }> }> = [];
        const wiki = createKnowledgeController(
          db,
          {
            getDefaultBranch: async () => ({ name: "main", headSha: commit }),
            listFiles: async () => files,
            getFileInfo: async (_repo, path, revision) => {
              expect(revision).toBe(commit);
              const file = fixtureValue(
                files.find((c) => c.path === path),
                path,
              );
              return { sha: file.sha, content: file.content };
            },
          },
          async (input) => {
            packets.push(input);
            return { pages: [] };
          },
        );
        onCleanup(() => wiki.close());
        await wiki.generate(projectID, userID);
        await wiki.settle();
        expect(packets).toHaveLength(1);
        expect(packets[0]).toMatchObject({ actorTemplatePath });
        expect(packets[0]?.sources).toHaveLength(8);
        expect(packets[0]?.sources).toEqual(
          expect.arrayContaining(
            files
              .filter((f) => [actorTemplatePath, ".kabiro/system.json"].includes(f.path))
              .map(({ path, content }) => ({ path, content })),
          ),
        );
        expect((await wiki.generation(projectID))?.state).toBe("succeeded");
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );
  },
  30_000,
);

test.each([false, true])(
  "Wiki generation fences concurrent human revisions, preserves organization and deduplicates no-op updates, progressive=%s",
  async (progressive) => {
    await withWikiEnv(
      {
        prefix: "wiki-generation",
        role: "product-contributor",
        repoUrl: "http://127.0.0.1:9/owned/wiki.git",
        env: controlledEnv,
      },
      async ({ db, userID: user, projectID: project, onCleanup }) => {
        const page = uid();
        let commit = "a".repeat(40),
          calls = 0,
          noop = false,
          failure = false,
          interruptAfterPackage = false;
        let failureCause: Error = new Error("Provider failure including controlled-private-key");
        let inventoryReceived: string[] = [];
        let expectedCompleted: string[] | undefined;
        const allowedPaths = [
          "drizzle/0000_auth.sql",
          "src/web.css",
          "index.html",
          "tools/workspace.mjs",
          "tools/config.cjs",
        ];
        const blockedPaths = [
          ".env.sql",
          ".env.production.json",
          ".env.development.mjs",
          "src/credentials.sql",
          "src/credentials.cjs",
          ".kabiro/README",
          "nested/.kabiro/README",
          "node_modules/README",
          "secrets/README",
          "../README",
          "/README",
          "large/README",
        ];
        const wiki = createKnowledgeController(
          db,
          {
            getDefaultBranch: async () => ({ name: "main", headSha: commit }),
            listFiles: async () => [
              { path: "src/main.ts", sha: commit, size: 32 },
              { path: "package.json", sha: "b".repeat(40), size: 10 },
              ...allowedPaths.map((path) => ({ path, sha: commit, size: 32 })),
              ...blockedPaths.map((path) => ({
                path,
                sha: commit,
                size: path === "large/README" ? 512_001 : 32,
              })),
            ],
            getFileInfo: async (_repo: unknown, path: string) => ({
              sha: path === "package.json" ? "b".repeat(40) : commit,
              content:
                path === "package.json" ? '{"name":"app"}' : "export const behavior='current';",
            }),
          },
          async (input) => {
            calls++;
            if (expectedCompleted) expect(input.completedPageIDs).toEqual(expectedCompleted);
            if (failure) throw failureCause;
            const paths = input.inventory.map((e) => e.path);
            inventoryReceived = paths;
            for (const p of allowedPaths) expect(paths).toContain(p);
            for (const p of blockedPaths) expect(paths).not.toContain(p);
            await input.readFiles(allowedPaths);
            await expect(input.readFiles([".env.sql"])).rejects.toThrow(
              "Wiki source read is unavailable",
            );
            await input.readFiles(["src/main.ts"]);
            const current = input.pages.find((v) => v.id === page);
            if (!current) throw new Error("Missing current Wiki fixture");
            if (calls === 1) {
              const recorded = {
                phase: "writing",
                topicsTotal: 2,
                topicsDone: 1,
                currentTopic: "Guide",
              };
              await input.progress?.(recorded as never);
              const [row] = await db.client<Array<{ progress: unknown }>>`
                SELECT NULLIF(gen->'progress','null'::jsonb) AS progress
                FROM kabiro.project p,
                  jsonb_array_elements(COALESCE(p.knowledge_state->'generations','[]'::jsonb)) AS gen
                WHERE p.id=${project} AND gen->>'state'='running'`;
              expect(row?.progress).toEqual(recorded);
              await wiki.edit(
                page,
                {
                  expectedVersion: current.version,
                  title: current.title,
                  body: "Human business purpose added during analysis.",
                },
                user,
              );
            }
            const output = {
              pages: noop
                ? []
                : [
                    {
                      id: page,
                      slug: "guide",
                      title: current.title,
                      body: `${current.body}\n\nVerified current behavior.`,
                      parentSlug: null,
                      sources: [
                        "src/main.ts",
                        "drizzle/0000_auth.sql",
                        "src/web.css",
                        "index.html",
                      ],
                    },
                  ],
            };
            if (progressive) {
              await fixtureValue(input.publish, "input.publish")(output);
              if (interruptAfterPackage) throw new Error("Lost worker after checked publication");
              return { pages: [] };
            }
            return output;
          },
        );
        onCleanup(() => wiki.settle());
        const completed = () =>
          eventually(
            () => wiki.generation(project),
            (v) => v?.["state"] === "succeeded" || v?.["state"] === "failed",
            "Generation did not finish",
          );

        await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by,icon,sort_order)
          VALUES(${page},${project},'guide','Human guide','Original business purpose.','Original business purpose.',${commit},${user},'home',7)`;
        await Promise.all([wiki.generate(project, user), wiki.generate(project, user)]);
        const initial = await completed();
        expect(inventoryReceived).toContain("drizzle/0000_auth.sql");
        expect(initial?.["state"]).toBe("succeeded");
        expect(initial?.["progress"]).toEqual({
          phase: "done",
          topicsTotal: 2,
          topicsDone: 2,
          currentTopic: null,
        });
        expect(calls).toBe(2);
        const [saved] = await db.client<
          Array<{ body: string; icon: string; order: number; version: number }>
        >`
          SELECT current_body AS body,icon,sort_order AS "order",version::integer AS version FROM kabiro.knowledge_page WHERE id=${page}`;
        expect(saved).toMatchObject({
          body: "Human business purpose added during analysis.\n\nVerified current behavior.",
          icon: "home",
          order: 7,
        });
        const revisions = await wiki.history(page, user);
        expect(revisions).toHaveLength(2);
        expect(revisions[0]?.["kind"]).toBe("generated");

        noop = true;
        commit = "c".repeat(40);
        await wiki.reconcile(project);
        expect((await completed())?.["state"]).toBe("succeeded");
        expect(await wiki.history(page, user)).toHaveLength(2);
        if (progressive) {
          process.env["KABIRO_MODEL_API_KEY"] = "controlled";
          commit = "f".repeat(40);
          failure = false;
          noop = false;
          interruptAfterPackage = true;
          await wiki.generate(project, user);
          const interrupted = await completed();
          expect(interrupted?.["state"]).toBe("failed");
          expect(await wiki.history(page, user)).toHaveLength(3);
          await db.client`UPDATE kabiro.project
            SET knowledge_state = jsonb_set(
              knowledge_state,
              '{generations}',
              (
                SELECT jsonb_agg(
                  CASE
                    WHEN gen->>'id' = ${String(interrupted?.["id"])}
                    THEN gen || jsonb_build_object('state', 'running', 'attemptId', ${uid()}::text, 'completedAt', NULL)
                    ELSE gen
                  END
                )
                FROM jsonb_array_elements(COALESCE(knowledge_state->'generations', '[]'::jsonb)) AS gen
              )
            )
            WHERE id=${project}`;
          interruptAfterPackage = false;
          noop = true;
          expectedCompleted = [page];
          await wiki.recover();
          const recovered = await completed();
          expect(recovered?.["id"]).toBe(interrupted?.["id"]);
          expect(recovered?.["state"]).toBe("succeeded");
          expect(await wiki.history(page, user)).toHaveLength(3);
          expectedCompleted = undefined;
        }
        const priorCalls = calls;
        await wiki.reconcile(project);
        expect(calls).toBe(priorCalls);
        failure = true;
        commit = "d".repeat(40);
        await wiki.reconcile(project);
        expect((await completed())?.["state"]).toBe("failed");
        const failedGen = await wiki.generation(project);
        expect(failedGen?.["failure"]).not.toContain("controlled-private-key");
        const failedCalls = calls;
        await wiki.reconcile(project);
        await wiki.settle();
        expect((await wiki.generation(project))?.["id"]).toBe(failedGen?.["id"]);
        expect(calls).toBe(failedCalls);
        await wiki.generate(project, user);
        await wiki.settle();
        expect((await wiki.generation(project))?.["id"]).not.toBe(failedGen?.["id"]);
        expect(calls).toBe(failedCalls + 1);
        const [retained] = await db.client<
          Array<{ body: string }>
        >`SELECT current_body AS body FROM kabiro.knowledge_page WHERE id=${page}`;
        expect(retained?.body).toBe(
          progressive ? `${saved?.body}\n\nVerified current behavior.` : saved?.body,
        );

        for (const [index, cause, message] of [
          ["1", new WikiTopicPlanError("Unknown seed paths: controlled-private-key"), "topic plan"],
          [
            "2",
            new WikiTopicQualityError("private-topic", ["controlled-private-key"]),
            "source and quality checks",
          ],
          ["3", new ModelExecutionBoundError("requests"), "configured model execution bounds"],
          ["4", new WikiSourceEvidenceError(["controlled-private-key"]), "had not inspected"],
        ] as const) {
          failureCause = cause;
          commit = index.repeat(40);
          await wiki.generate(project, user);
          const outcome = await completed();
          expect(outcome?.["state"]).toBe("failed");
          expect(outcome?.["failure"]).toContain(message);
          expect(outcome?.["failure"]).not.toContain("controlled-private-key");
          expect(await wiki.history(page, user)).toHaveLength(progressive ? 3 : 2);
        }
        delete process.env["KABIRO_MODEL_API_KEY"];
        commit = "e".repeat(40);
        await wiki.generate(project, user);
        expect((await completed())?.["state"]).toBe("failed");
        expect(await wiki.history(page, user)).toHaveLength(progressive ? 3 : 2);
      },
    );
  },
  30_000,
);
