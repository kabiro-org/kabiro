import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { ModelExecutionBoundError } from "../../apps/kabiro/src/agents/models/execution-policy";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import {
  createWikiSourceUpdates,
  wikiHookSecret,
} from "../../apps/kabiro/src/planning/knowledge/source-updates";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const wikiEnv = {
  KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
  KABIRO_FORGEJO_TOKEN: "controlled",
  KABIRO_FORGEJO_OWNER: "owned",
  KABIRO_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
  KABIRO_MODEL_API_KEY: "controlled",
  KABIRO_PROJECT_AGENT_MODEL: "controlled-wiki",
};

const signingKey = "owned-wiki-hook-key-not-a-real-secret";

async function withResumeWiki<T>(
  opts: {
    prefix: string;
    role: string;
    getCommit: () => string;
    analyze: Parameters<typeof createKnowledgeController>[2];
  },
  run: (ctx: {
    database: Db;
    wiki: ReturnType<typeof createKnowledgeController>;
    userID: string;
    projectID: string;
    pageID: string;
  }) => Promise<T>,
) {
  const owned = await kabiroProcess();
  const database = owned.connect();
  const userID = uid(),
    projectID = uid(),
    pageID = uid();
  const previous = Object.fromEntries(Object.keys(wikiEnv).map((k) => [k, process.env[k]]));
  Object.assign(process.env, wikiEnv);
  const wiki = createKnowledgeController(
    database,
    {
      getDefaultBranch: async () => ({ name: "main", headSha: opts.getCommit() }),
      listFiles: async () => [{ path: "src/main.ts", sha: opts.getCommit(), size: 64 }],
      getFileInfo: async () => ({ sha: opts.getCommit(), content: "export const current = true;" }),
    },
    opts.analyze,
  );
  try {
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${userID},'Wiki owner',${`${userID}@kabiro.invalid`})`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`${opts.prefix}-${projectID}`},'Resume Wiki fixture','http://127.0.0.1:9/owned/wiki.git','main','.kabiro/actor-template.json',${userID})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${userID},${opts.role},${userID})`;
    return await run({ database, wiki, userID, projectID, pageID });
  } finally {
    await wiki.close();
    await database.client.end();
    await owned.dispose();
    for (const [k, v] of Object.entries(previous))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

function pushRequest(projectID: string, overrides: object = {}, signature = true) {
  const body = JSON.stringify({
    ref: "refs/heads/main",
    after: "b".repeat(40),
    repository: { full_name: "kabiro/app", default_branch: "main" },
    ...overrides,
  });
  return new Request("https://kabiro.example", {
    method: "POST",
    body,
    headers: {
      "x-forgejo-event": "push",
      "x-forgejo-signature": signature
        ? createHmac("sha256", wikiHookSecret(signingKey, projectID)).update(body).digest("hex")
        : "0".repeat(64),
    },
  });
}

async function withSourceUpdates<T>(
  slugPrefix: string,
  run: (ctx: {
    database: Db;
    projectID: string;
    userID: string;
    insertSucceededGen: (sha: string) => Promise<void>;
    readVersions: () => Promise<{ event: string; handled: string } | undefined>;
  }) => Promise<T>,
) {
  const owned = await kabiroProcess();
  const database = owned.connect();
  const projectID = uid(),
    userID = uid();
  try {
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${userID},'Owned source author',${`${userID}@kabiro.local`},true)`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`${slugPrefix}-${projectID}`},'Hook fixture','https://forge.example/kabiro/app.git','main','.kabiro/actor-template.json',${userID})`;
    return await run({
      database,
      projectID,
      userID,
      insertSucceededGen: async (sha) => {
        const genID = uid();
        const now = new Date().toISOString();
        await database.client`UPDATE kabiro.project
          SET knowledge_state = jsonb_set(
            knowledge_state,
            '{generations}',
            COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([
              {
                id: genID,
                projectId: projectID,
                state: "succeeded",
                sourceCommitSha: sha,
                pageCount: null,
                conflictCount: null,
                failure: null,
                createdBy: userID,
                modelId: null,
                attemptId: null,
                modelConnectionId: null,
                modelConnectionVersion: null,
                progress: null,
                createdAt: now,
                updatedAt: now,
                completedAt: now,
              },
            ])}::jsonb
          )
          WHERE id=${projectID}`;
      },
      readVersions: async () =>
        (
          await database.client<{ event: string; handled: string }[]>`
            SELECT su->>'eventVersion' AS event, su->>'handledVersion' AS handled
            FROM kabiro.project p,
              jsonb_array_elements(COALESCE(p.knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su
            WHERE p.id=${projectID}`
        ).at(-1),
    });
  } finally {
    await database.client.end();
    await owned.dispose();
  }
}

describe("Wiki retry and shutdown lifecycle", () => {
  test.each([false, true])(
    "an explicit Wiki retry reuses only checked partial publication at the same commit: partial=%j",
    async (partial) => {
      let commit = "a".repeat(40),
        calls = 0;
      let targetPageID = "";
      await withResumeWiki(
        {
          prefix: "resume-wiki",
          role: "developer",
          getCommit: () => commit,
          analyze: async (input) => {
            calls++;
            await input.readFiles(["src/main.ts"]);
            expect(input.completedPageIDs).toEqual(calls === 2 && partial ? [targetPageID] : []);
            if (calls === 2 && partial) return { pages: [] };
            const output = {
              pages: [
                {
                  id: targetPageID,
                  slug: "guide",
                  title: "Guide",
                  body: `Checked source ${commit}.`,
                  parentSlug: null,
                  sources: ["src/main.ts"],
                },
              ],
            };
            if (calls === 1) {
              if (partial) await fixtureValue(input.publish, "input.publish")(output);
              throw new ModelExecutionBoundError("requests");
            }
            return output;
          },
        },
        async ({ database, wiki, userID, projectID, pageID }) => {
          targetPageID = pageID;
          const initialGenerationID = uid(),
            initialRevisionID = uid();
          const now = new Date().toISOString();
          await database.client`UPDATE kabiro.project
            SET knowledge_state = jsonb_set(
              knowledge_state,
              '{generations}',
              COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([
                {
                  id: initialGenerationID,
                  projectId: projectID,
                  state: "succeeded",
                  sourceCommitSha: commit,
                  pageCount: 1,
                  conflictCount: null,
                  failure: null,
                  createdBy: userID,
                  modelId: null,
                  attemptId: null,
                  modelConnectionId: null,
                  modelConnectionVersion: null,
                  progress: null,
                  createdAt: now,
                  updatedAt: now,
                  completedAt: now,
                },
              ])}::jsonb
            )
            WHERE id=${projectID}`;
          const initialRevisions = JSON.stringify([
            {
              id: initialRevisionID,
              ordinal: 1,
              kind: "generated",
              title: "Guide",
              body: "Previous accepted guide.",
              sourceCommitSha: commit,
              citations: [],
              generationId: null,
              createdBy: userID,
              createdAt: new Date().toISOString(),
            },
          ]);
          await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
            VALUES(${pageID},${projectID},'guide','Guide',${initialRevisionID},'Previous accepted guide.','Previous accepted guide.',${commit},${initialRevisions}::jsonb,${userID})`;

          await wiki.generate(projectID, userID);
          await wiki.settle();
          const failed = await wiki.generation(projectID);
          expect(failed?.["state"]).toBe("failed");
          await wiki.generate(projectID, userID);
          await wiki.settle();
          const retried = await wiki.generation(projectID);
          expect(retried?.["id"]).not.toBe(failed?.["id"]);
          expect(retried?.["state"]).toBe("succeeded");
          expect(calls).toBe(2);
          expect(await wiki.history(pageID, userID)).toHaveLength(2);

          commit = "b".repeat(40);
          await wiki.generate(projectID, userID);
          await wiki.settle();
          expect((await wiki.generation(projectID))?.["state"]).toBe("succeeded");
          expect(calls).toBe(3);
          expect(await wiki.history(pageID, userID)).toHaveLength(3);
        },
      );
    },
    30_000,
  );

  test("Wiki shutdown aborts admitted analysis without publishing or changing a manual revision", async () => {
    const commit = "a".repeat(40);
    const entered = Promise.withResolvers<void>();
    await withResumeWiki(
      {
        prefix: "shutdown",
        role: "product-contributor",
        getCommit: () => commit,
        analyze: async (input) => {
          const signal = fixtureValue(input.signal, "Wiki lifetime signal");
          entered.resolve();
          return new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            if (signal.aborted) reject(signal.reason);
          });
        },
      },
      async ({ database, wiki, userID, projectID, pageID }) => {
        const revisionID = uid();
        const revisions = JSON.stringify([
          {
            id: revisionID,
            ordinal: 1,
            kind: "human",
            title: "Guide",
            body: "Manual product framing.",
            sourceCommitSha: commit,
            citations: [],
            generationId: null,
            createdBy: userID,
            createdAt: new Date().toISOString(),
          },
        ]);
        await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
          VALUES(${pageID},${projectID},'guide','Guide',${revisionID},'Manual product framing.','Previous base.',${commit},${revisions}::jsonb,${userID})`;
        const admitted = await wiki.generate(projectID, userID);
        await entered.promise;
        await wiki.close();
        const stopped = await wiki.generation(projectID);
        expect(stopped?.id).toBe(admitted?.id);
        expect(stopped?.state).toBe("failed");
        const [page] =
          await database.client`SELECT current_body AS body,current_revision_id AS revision,version::integer AS version FROM kabiro.knowledge_page WHERE id=${pageID}`;
        expect(page).toEqual({ body: "Manual product framing.", revision: revisionID, version: 1 });
        expect(await wiki.history(pageID, userID)).toHaveLength(1);
        await expect(wiki.generate(projectID, userID)).rejects.toThrow("shutting down");
      },
    );
  }, 30_000);
});

describe("Wiki source-update webhooks", () => {
  test("Wiki webhook intent recovers ambiguous creates, coalesces signed pushes and fences stale heads", async () => {
    await withSourceUpdates(
      "hook",
      async ({ database, projectID, insertSucceededGen, readVersions }) => {
        let hooks: Array<{
          id: number;
          active: boolean;
          events: string[];
          targetURL: string;
          branchFilter: string;
        }> = [];
        let creates = 0,
          head = "a".repeat(40),
          reconciles = 0,
          imagePreparations = 0;
        const retiredProducer = {
          prepareProject: async () => {
            imagePreparations++;
            throw new Error("Kabiro has no image producer");
          },
        };
        const controller = createWikiSourceUpdates({
          database,
          apiURL: "https://forge.example/api/v1",
          owner: "kabiro",
          receiverURL: "https://kabiro.example",
          signingKey,
          ...retiredProducer,
          forge: {
            listPushHooks: async () => hooks,
            createPushHook: async (_repo, targetURL) => {
              expect(
                await database.client`SELECT su->>'projectId' AS project_id
                  FROM kabiro.project p,
                    jsonb_array_elements(COALESCE(p.knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su
                  WHERE p.id=${projectID}`,
              ).toHaveLength(1);
              creates++;
              hooks = [{ id: 7, targetURL, active: true, events: ["push"], branchFilter: "main" }];
              throw new Error("Ambiguous transport after creation");
            },
            configurePushHook: async (_repo, id) => id,
            getDefaultBranch: async () => ({ name: "main", headSha: head }),
          },
          reconcile: async () => {
            reconciles++;
            await insertSucceededGen("a".repeat(40));
          },
        });
        const dueNow = () =>
          database.client`UPDATE kabiro.project
            SET knowledge_state = jsonb_set(
              knowledge_state,
              '{sourceUpdates}',
              (
                SELECT jsonb_agg(su || jsonb_build_object('nextAttemptAt', (now()-interval '1 second')::text))
                FROM jsonb_array_elements(COALESCE(knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su
              )
            )
            WHERE id=${projectID}`;
        try {
          await controller.ensure(projectID);
          await controller.ensure(projectID);
          expect(creates).toBe(1);
          const [ready] =
            await database.client`SELECT su->>'state' AS hook_state, (su->>'hookId')::bigint AS hook_id
              FROM kabiro.project p,
                jsonb_array_elements(COALESCE(p.knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su
              WHERE p.id=${projectID}`;
          expect(ready?.["hook_state"]).toBe("ready");
          expect(Number(ready?.["hook_id"])).toBe(7);

          expect(
            (await controller.receive(pushRequest(projectID, {}, false), projectID)).status,
          ).toBe(403);
          expect(
            (
              await controller.receive(
                pushRequest(projectID, {
                  repository: { full_name: "kabiro/other", default_branch: "main" },
                }),
                projectID,
              )
            ).status,
          ).toBe(403);
          expect(
            (
              await controller.receive(
                pushRequest(projectID, { ref: "refs/heads/topic" }),
                projectID,
              )
            ).status,
          ).toBe(204);
          expect((await controller.receive(pushRequest(projectID), projectID)).status).toBe(202);
          expect((await controller.receive(pushRequest(projectID), projectID)).status).toBe(202);
          await controller.drain();
          await dueNow();
          await controller.drain();
          expect(reconciles).toBe(1);
          expect(await readVersions()).toEqual({ event: "2", handled: "2" });

          head = "c".repeat(40);
          await controller.receive(pushRequest(projectID), projectID);
          await controller.drain();
          await dueNow();
          await controller.drain();
          expect(await readVersions()).toEqual({ event: "3", handled: "2" });
          await controller.repair();
          expect(imagePreparations).toBe(0);
        } finally {
          await controller.drain();
        }
      },
    );
  }, 60_000);

  test("Wiki drain retains a newer signed event while acknowledging its captured bigint version", async () => {
    await withSourceUpdates(
      "counter",
      async ({ database, projectID, insertSucceededGen, readVersions }) => {
        const commit = "a".repeat(40);
        const entered = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        let calls = 0;
        const controller = createWikiSourceUpdates({
          database,
          apiURL: "https://forge.example/api/v1",
          owner: "kabiro",
          receiverURL: "https://kabiro.example",
          signingKey,
          forge: {
            listPushHooks: async () => [],
            createPushHook: async () => 7,
            configurePushHook: async (_repo, id) => id,
            getDefaultBranch: async () => ({ name: "main", headSha: commit }),
          },
          reconcile: async () => {
            if (++calls === 1) {
              entered.resolve();
              await release.promise;
            }
          },
        });
        try {
          await controller.ensure(projectID);
          await insertSucceededGen(commit);
          await database.client`UPDATE kabiro.project
            SET knowledge_state = jsonb_set(
              knowledge_state,
              '{sourceUpdates}',
              (
                SELECT jsonb_agg(
                  su || jsonb_build_object(
                    'eventVersion', '9007199254740993',
                    'handledVersion', '9007199254740992',
                    'nextAttemptAt', (now()-interval '1 second')::text
                  )
                )
                FROM jsonb_array_elements(COALESCE(knowledge_state->'sourceUpdates', '[]'::jsonb)) AS su
              )
            )
            WHERE id=${projectID}`;
          const first = controller.drain();
          await Promise.race([
            entered.promise,
            first.then(() => {
              throw new Error("The pending source event was not claimed");
            }),
          ]);
          try {
            expect(
              (await controller.receive(pushRequest(projectID, { after: commit }), projectID))
                .status,
            ).toBe(202);
          } finally {
            release.resolve();
          }
          await first;
          expect(await readVersions()).toEqual({
            event: "9007199254740994",
            handled: "9007199254740993",
          });
          await controller.drain();
          expect(await readVersions()).toEqual({
            event: "9007199254740994",
            handled: "9007199254740994",
          });
          expect(calls).toBe(2);
        } finally {
          release.resolve();
          await controller.drain();
        }
      },
    );
  }, 60_000);
});
