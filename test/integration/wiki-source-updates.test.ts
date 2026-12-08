import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  createWikiSourceUpdates,
  wikiHookSecret,
} from "../../apps/kabiro/src/planning/knowledge/source-updates";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();
const signingKey = "owned-wiki-hook-key-not-a-real-secret";
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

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
        await database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,created_by,completed_at,payload)
          VALUES(${genID},'knowledge.generation','project',${projectID},${`knowledge.generation:${genID}`},NULL,'succeeded',${userID},now(),
            ${JSON.stringify({ id: genID, projectId: projectID, sourceCommitSha: sha, pageCount: null, conflictCount: null, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::jsonb)`;
      },
      readVersions: async () =>
        (
          await database.client<{ event: string; handled: string }[]>`
            SELECT payload->>'eventVersion' AS event, payload->>'handledVersion' AS handled
            FROM kabiro.operation WHERE kind='knowledge.source_update' AND scope_type='project' AND scope_id=${projectID}`
        )[0],
    });
  } finally {
    await database.client.end();
    await owned.dispose();
  }
}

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
              await database.client`SELECT scope_id FROM kabiro.operation WHERE kind='knowledge.source_update' AND scope_type='project' AND scope_id=${projectID}`,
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
        database.client`UPDATE kabiro.operation SET payload=payload || jsonb_build_object('nextAttemptAt', now()-interval '1 second')
        WHERE kind='knowledge.source_update' AND scope_type='project' AND scope_id=${projectID}`;
      try {
        await controller.ensure(projectID);
        await controller.ensure(projectID);
        expect(creates).toBe(1);
        const [ready] =
          await database.client`SELECT state AS hook_state, (payload->>'hookId')::bigint AS hook_id
        FROM kabiro.operation WHERE kind='knowledge.source_update' AND scope_type='project' AND scope_id=${projectID}`;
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
          (await controller.receive(pushRequest(projectID, { ref: "refs/heads/topic" }), projectID))
            .status,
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
        await database.client`UPDATE kabiro.operation
        SET payload=payload || jsonb_build_object('eventVersion', '9007199254740993', 'handledVersion', '9007199254740992', 'nextAttemptAt', now()-interval '1 second')
        WHERE kind='knowledge.source_update' AND scope_type='project' AND scope_id=${projectID}`;
        const first = controller.drain();
        await Promise.race([
          entered.promise,
          first.then(() => {
            throw new Error("The pending source event was not claimed");
          }),
        ]);
        try {
          expect(
            (await controller.receive(pushRequest(projectID, { after: commit }), projectID)).status,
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
