import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { sql as expression } from "drizzle-orm";
import { createDatabase, type DatabaseTransaction } from "#db/client";
import { agentTurn, libraryItem } from "#db/schema";
import { canonicalRequirementContent } from "#domain/requirement";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import {
  createChangeAgentTransport,
  createStopTransport,
} from "../../apps/kabiro/src/agents/agent/transport";
import { readTurnObservation } from "../../apps/kabiro/src/agents/agent/turn-observation";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createModelConnections } from "../../apps/kabiro/src/agents/models/connections";
import type { StoredModelConnection } from "../../apps/kabiro/src/agents/models/secrets";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { lockChangeIn } from "../../apps/kabiro/src/platform/access/workspace";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { uid, withOwnedResource, withTestDb } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { ownedPostgresServer } from "../fixtures/postgres-server";

type OwnedFixture = Awaited<ReturnType<typeof fixture>>;
type HubRequest = OwnedFixture["hub"]["request"];
type AdmitInput = Parameters<ReturnType<typeof createChangeAdmission>["admit"]>[2];

const commitSteps = ["git-prepare-commit", "git-push"];

const withOwned = <T>(
  fn: (owned: OwnedFixture) => Promise<T>,
  canonical?: string,
  database?: ReturnType<typeof createDatabase>,
) => withOwnedResource(() => fixture(canonical, undefined, database), fn);

const clearChangeSession = (owned: OwnedFixture) =>
  owned.database
    .client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${owned.changeID}`;

function interceptHub(
  owned: OwnedFixture,
  handler: (
    url: URL,
    input: Parameters<HubRequest>[2],
    next: () => ReturnType<HubRequest>,
  ) => ReturnType<HubRequest>,
) {
  const request = owned.hub.request.bind(owned.hub);
  owned.hub.request = (attempt, channel, input, path) =>
    handler(new URL(input.url), input, () => request(attempt, channel, input, path));
}

const until = (check: () => Promise<boolean>, observations = 100) =>
  eventually(check, Boolean, "Owned Build assertion did not become true", observations * 50);
const waitTurn = (owned: OwnedFixture, cmd: string, state: string, n = 100) =>
  until(async () => (await owned.turn(cmd))?.state === state, n);
const waitCommitted = (owned: OwnedFixture, ctl = owned.controller(), n = 100, refresh?: boolean) =>
  until(async () => (await ctl.get(owned.changeID, undefined, refresh)).state === "committed", n);

async function buildConversation(owned: OwnedFixture) {
  const id = uid();
  await owned.database
    .client`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by) VALUES (${id}, ${owned.projectID}, ${owned.ticketID}, 'build', ${owned.userID})`;
  return id;
}

async function modeRoundTrip(owned: OwnedFixture, id: string) {
  const sql = owned.database.client;
  await sql`UPDATE kabiro.ticket_conversation SET mode = 'plan', version = version + 1 WHERE id = ${id}`;
  await sql`UPDATE kabiro.ticket_conversation SET mode = 'build', version = version + 1 WHERE id = ${id}`;
}

async function newerRequirements(sql: DatabaseTransaction, owned: OwnedFixture) {
  const canonical = canonicalRequirementContent({
    summary: "New unapproved Requirements",
    acceptanceCriteria: ["New behavior requires its own approval"],
    nonGoals: [],
  });
  await sql`INSERT INTO kabiro.ticket_revision(id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by)
    SELECT ${uid()}, ticket_id, 'requirement', ordinal + 1, ${canonical}, ${createHash("sha256").update(canonical).digest("hex")}, created_by
    FROM kabiro.ticket_revision WHERE id = ${owned.revisionID} AND kind = 'requirement'`;
}

async function withDbLock<T>(
  owned: OwnedFixture,
  lock: (sql: DatabaseTransaction) => Promise<number>,
  afterRelease: (sql: DatabaseTransaction) => Promise<T>,
  body: (pid: number, release: () => void, writer: Promise<T>) => Promise<void>,
) {
  const [locked, proceed] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
  const writer = owned.database.client
    .begin(async (sql) => {
      locked.resolve(await lock(sql));
      await proceed.promise;
      return afterRelease(sql);
    })
    .catch((cause: unknown) => {
      locked.reject(cause);
      throw cause;
    });
  try {
    await body(await locked.promise, () => proceed.resolve(), writer);
  } finally {
    proceed.resolve();
    await writer.catch(() => {});
  }
}

const waitForBlocker = (owned: OwnedFixture, pid: number, n = 100) =>
  until(
    async () =>
      (
        await owned.database
          .client`SELECT pid FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`
      ).length > 0,
    n,
  );

const admit = (owned: OwnedFixture, input: AdmitInput, model = buildModelID) =>
  createChangeAdmission(owned.database, model).admit(owned.changeID, owned.userID, input);

async function admitAndClaim(owned: OwnedFixture, input: AdmitInput, leaseMs?: number) {
  const { turn } = await admit(owned, input);
  const store = createAgentTurnStore(owned.database);
  const owner = await store.claimPending(turn.id, leaseMs);
  if (!owner?.ownerToken) throw new Error("Owned claim required");
  return { turn, store, owner, ownerToken: owner.ownerToken };
}

const sendPrompt = (owned: OwnedFixture, text: string, cmd = uid(), ctl = owned.controller()) =>
  ctl.prompt(owned.changeID, text, owned.userID, cmd);

async function promptAndRelease(owned: OwnedFixture, text: string, ctl = owned.controller()) {
  const cmd = uid();
  await sendPrompt(owned, text, cmd, ctl);
  await owned.requested;
  owned.release();
  return cmd;
}

async function promptToUncertain(owned: OwnedFixture, text: string) {
  const cmd = await promptAndRelease(owned, text);
  await waitTurn(owned, cmd, "uncertain");
  return cmd;
}

describe("change agent turns lifecycle and authority", () => {
  const ownedTest = (name: string, fn: (owned: OwnedFixture) => Promise<void>) =>
    test(name, () => withOwned(fn), 30_000);
  ownedTest(
    "retained turn projections keep exact context, pinned provider and Skill order without private inputs or inference",
    async (owned) => {
      const sql = owned.database.client;
      const conversationID = await buildConversation(owned);
      const [contextID, connectionID, otherConnectionID] = [uid(), uid(), uid()];
      const skills = [uid(), uid()] as const;
      const [originalID, currentID, researchID, ownerToken] = [uid(), uid(), uid(), uid()];
      const authority = {
        mode: "build" as const,
        modelId: buildModelID,
        requirementRevisionId: owned.revisionID,
        codingReasoning: "medium" as const,
        modelConnection: { connectionID, version: 1 },
        skillRevisionIds: [...skills].reverse(),
        requiredSkillRevisionIds: [],
      };
      const [manager] = await sql<
        { id: string }[]
      >`SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL LIMIT 1`;
      if (!manager) throw new Error("Owned model manager missing");
      const secrets = new Map<string, StoredModelConnection>();
      const models = createModelConnections(
        owned.database,
        {
          configured: true,
          read: async (k) => secrets.get(k),
          create: async (k, v) => void secrets.set(k, v),
        },
        "owned-projection-signing-key",
        [],
        async () => {
          throw new Error("Projection setup must not start inference");
        },
      );
      for (const [id, provider] of [
        [connectionID, "openai"],
        [otherConnectionID, "anthropic"],
      ] as const)
        await models.save(manager.id, {
          commandID: uid(),
          connectionID: id,
          version: 0,
          provider,
          endpoint: null,
          apiKey: `private-model-${provider}`,
        });
      await owned.database.db.insert(libraryItem).values(
        skills.map((id, i) => ({
          id: uid(),
          kind: "skill" as const,
          storageKey: `owned-projection-${i}-${id}`,
          scope: "personal" as const,
          ownerId: owned.userID,
          latestRevision: i + 1,
          revisions: [
            {
              id,
              revision: i + 1,
              content: { name: `Public Skill ${i}`, instructions: "private-skill-body" },
              contentDigest: "a".repeat(64),
              published: true,
              createdBy: owned.userID,
              createdAt: new Date().toISOString(),
            },
          ],
        })),
      );
      const turnSpecs = [
        { id: originalID, changeId: owned.changeID, kind: "change-prompt", authority },
        {
          id: currentID,
          contextId: contextID,
          changeId: owned.changeID,
          kind: "change-prompt",
          authority: {
            ...authority,
            modelConnection: { connectionID: otherConnectionID, version: 1 },
            skillRevisionIds: [],
          },
        },
        {
          id: researchID,
          changeId: null,
          kind: "project-message",
          authority: { mode: "plan", modelId: "owned-research", conversationVersion: 1 },
        },
      ];
      await owned.database.db.insert(agentTurn).values(
        turnSpecs.map(({ id, contextId, changeId, kind, authority: turnAuthority }) => {
          const commandId = uid();
          const isOrig = id === originalID;
          return {
            id,
            commandId,
            projectId: owned.projectID,
            ticketId: owned.ticketID,
            conversationId: conversationID,
            changeId,
            createdBy: owned.userID,
            state: isOrig ? ("running" as const) : ("completed" as const),
            ownerToken: isOrig ? ownerToken : null,
            ownerExpiresAt: isOrig ? expression`clock_timestamp()+interval '1 minute'` : null,
            input: {
              kind,
              commandId,
              text: "private-command-body",
              ...(contextId ? { contextId } : {}),
            },
            authority: turnAuthority,
            meta: {
              inputDigest: "b".repeat(64),
              loadedSkillRevisionIds: isOrig ? [skills[0]] : [],
            },
            outcomeSummary: "Public retained summary",
          };
        }),
      );
      expect(
        await createAgentTurnStore(owned.database).settle(
          originalID,
          ownerToken,
          "completed",
          "Public retained summary",
        ),
      ).toBe(true);
      const readObs = (opts: Parameters<typeof readTurnObservation>[1]) =>
        readTurnObservation(owned.database, opts);
      const original = await readObs({ changeID: owned.changeID });
      expect(original).toMatchObject({ id: originalID, codingReasoning: "medium" });
      expect(original?.skills.map(({ id, loaded }) => ({ id, loaded }))).toEqual([
        { id: skills[1], loaded: false },
        { id: skills[0], loaded: true },
      ]);
      await sql`UPDATE kabiro.ticket_conversation
          SET contexts = contexts || ${JSON.stringify([
            {
              id: contextID,
              commandId: uid(),
              kind: "coding",
              mode: "build",
              ordinal: 1,
              title: "Current",
              createdBy: owned.userID,
              createdAt: new Date().toISOString(),
              changeId: owned.changeID,
              nativeSessionId: null,
              previousContextId: null,
              original: false,
              transcript: [],
            },
          ])}::jsonb, active_coding_context_id = ${contextID} WHERE id = ${conversationID}`;
      const current = await readObs({ changeID: owned.changeID });
      expect(current).toMatchObject({ id: currentID, skills: [] });
      expect(current).not.toHaveProperty("codingReasoning");
      expect((await readObs({ changeID: owned.changeID, turnID: originalID }))?.id).toEqual(
        originalID,
      );
      expect((await readObs({ conversationID }))?.id).toEqual(researchID);
      expect(await readObs({ conversationID, contextID })).toBe(undefined);
      expect(await readObs({ changeID: uid(), turnID: originalID })).toBe(undefined);
      expect(JSON.stringify([original, current]).includes("private-")).toBe(false);
      expect(owned.requests()).toBe(0);
    },
  );

  ownedTest(
    "Build admission rolls back its typed dispatch intent on the caller's transaction",
    async (owned) => {
      const commandID = uid();
      const sql = owned.database.client;
      await expect(
        sql.begin(async (tx) => {
          const accepted = await createChangeAdmission(owned.database, buildModelID).admitIn(
            tx,
            owned.changeID,
            owned.userID,
            { kind: "change-start", commandId: commandID },
          );
          const [intent] =
            await tx`SELECT id AS turn_id,change_id,coding_session_id AS session_id,coding_prompt_id AS prompt_id,(meta->>'codingBootstrap')::boolean AS bootstrap
              FROM kabiro.agent_turn WHERE id=${accepted.turn.id} AND coding_prompt_id IS NOT NULL`;
          expect(intent).toMatchObject({
            turn_id: accepted.turn.id,
            change_id: owned.changeID,
            prompt_id: `msg_kabiro_${accepted.turn.id.replaceAll("-", "")}`,
            bootstrap: true,
          });
          expect(owned.requests()).toBe(0);
          throw new Error("Owned admission rollback");
        }),
      ).rejects.toThrow("Owned admission rollback");
      expect(await owned.turn(commandID)).toBe(undefined);
      expect(
        (
          await sql`SELECT id FROM kabiro.agent_turn WHERE change_id=${owned.changeID} AND coding_prompt_id IS NOT NULL`
        ).length,
      ).toBe(0);
      expect(owned.requests()).toBe(0);
    },
  );

  ownedTest(
    "Build waits for OpenCode after IDE readiness without repeating a prompt",
    async (owned) => {
      let healthReads = 0;
      interceptHub(owned, (url, _input, next) =>
        url.pathname === "/api/info" && ++healthReads <= 2
          ? Promise.resolve(Response.json({ error: "Starting" }, { status: 503 }))
          : next(),
      );
      await sendPrompt(owned, "Wait for Agent startup");
      await owned.requested;
      expect(healthReads).toBe(3);
      expect(owned.requests()).toBe(1);
      expect(
        (
          await owned.database
            .client`SELECT state FROM kabiro.runtime_attempt WHERE id = ${owned.attemptID}`
        )[0]?.["state"],
      ).toBe("ready");
    },
  );

  ownedTest("Stop during OpenCode readiness admits no Session or prompt", async (owned) => {
    const commandID = uid();
    const reached = Promise.withResolvers<void>();
    interceptHub(owned, (url, _input, next) => {
      if (url.pathname === "/api/info") {
        reached.resolve();
        return Promise.resolve(Response.json({ error: "Starting" }, { status: 503 }));
      }
      return next();
    });
    const ctl = owned.controller();
    await sendPrompt(owned, "Stop before Agent startup", commandID, ctl);
    await reached.promise;
    await ctl.stop(owned.changeID);
    await Bun.sleep(600);
    expect(owned.requests()).toBe(0);
    expect((await owned.turn(commandID))?.state).toBe("stopped");
    expect(owned.commitCalls.length).toBe(0);
  });

  ownedTest(
    "explicit Build retry recovers a failed pre-Session runtime without rewriting its old turn",
    async (owned) => {
      const sql = owned.database.client;
      await clearChangeSession(owned);
      const {
        turn: first,
        store: turns,
        ownerToken,
      } = await admitAndClaim(owned, { kind: "change-start", commandId: uid() });
      expect(await turns.failPending(first.id, ownerToken, "Canonical source deadline")).toBe(true);
      await sql`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${owned.attemptID}`;
      await sql`UPDATE kabiro.change SET state='failed',failure='Runtime preparation failed' WHERE id=${owned.changeID}`;
      const old = await turns.get(first.id);
      const retryCommand = { kind: "change-start" as const, commandId: uid() };
      const retry = await admit(owned, retryCommand);
      expect(retry.turn.id).not.toBe(first.id);
      expect(retry.turn.state).toBe("pending");
      expect((await admit(owned, retryCommand)).turn.id).toEqual(retry.turn.id);
      expect(await turns.get(first.id)).toEqual(old);
      const retryOwner = await turns.claimPending(retry.turn.id);
      if (!retryOwner?.ownerToken) throw new Error("Missing owned retry lease");
      expect(await turns.validateExecution(retry.turn.id, retryOwner.ownerToken)).toBe(true);
      expect(owned.requests()).toBe(0);
    },
  );

  ownedTest(
    "a reserved native Session is not presented as resumable before acknowledged creation",
    async (owned) => {
      const sql = owned.database.client;
      const firstCommand = uid();
      let [recovering, nativeCreates] = [false, 0];
      let nativeSession:
        | { id: string; location: { directory: string }; model: unknown }
        | undefined;
      interceptHub(owned, async (url, input, next) => {
        if (url.pathname === "/api/session" && input.method === "POST") {
          nativeCreates++;
          nativeSession = await input.json();
          return Response.json({ data: nativeSession });
        }
        if (nativeSession && url.pathname === `/api/session/${nativeSession.id}`) {
          if (input.method === "PATCH") {
            Object.assign(nativeSession, await input.json());
            return new Response(null, { status: 204 });
          }
          return Response.json({ data: nativeSession });
        }
        if (nativeSession && url.pathname.endsWith("/log"))
          return new Response(
            `data: ${JSON.stringify({ type: "log.synced", aggregateID: nativeSession.id, seq: 1 })}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        return next();
      });
      const ctl = owned.controller(async () => {
        if (recovering) {
          await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${owned.attemptID}`;
          await sql`UPDATE kabiro.change SET state='active' WHERE id=${owned.changeID}`;
        }
        return null;
      });
      await clearChangeSession(owned);
      await sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${owned.attemptID}`;
      await ctl.start(owned.changeID, owned.userID, firstCommand);
      await until(async () =>
        Boolean(
          (
            await sql`SELECT id FROM kabiro.change WHERE id=${owned.changeID} AND session_state IS NOT NULL`
          )[0],
        ),
      );
      expect((await ctl.get(owned.changeID, undefined, false)).sessionAvailable).toBe(false);
      expect(nativeCreates).toBe(0);
      await sql`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${owned.attemptID}`;
      await sql`UPDATE kabiro.change SET state='failed' WHERE id=${owned.changeID}`;
      await waitTurn(owned, firstCommand, "failed", 2000);
      const failed = await ctl.get(owned.changeID, undefined, false);
      expect([failed.sessionAvailable, owned.requests()]).toEqual([false, 0]);
      expect(failed.lastError).toContain("Workspace failed to start");
      const previous = await owned.turn(firstCommand);
      await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
      recovering = true;
      const retryCommand = uid();
      const retry = await ctl.start(owned.changeID, owned.userID, retryCommand);
      await until(
        async () =>
          owned.requests() > 0 ||
          ["failed", "stopped", "uncertain"].includes(
            (await owned.turn(retryCommand))?.state ?? "",
          ),
        2000,
      );
      expect(owned.requests(), JSON.stringify(await owned.turn(retryCommand))).toBe(1);
      expect(nativeCreates).toBe(1);
      expect((await ctl.get(owned.changeID, undefined, false)).sessionAvailable).toBe(true);
      expect(await owned.turn(firstCommand)).toEqual(previous);
      expect(retry.turn?.id).not.toBe(previous?.id);
    },
  );

  ownedTest(
    "Build admission rejects Requirements committed while waiting for the Ticket lock",
    async (owned) => {
      let admission: Promise<unknown> | undefined;
      try {
        await withDbLock(
          owned,
          async (sql) => {
            const [row] = await sql<
              Array<{ pid: number }>
            >`SELECT pg_backend_pid() AS pid FROM kabiro.ticket WHERE id = ${owned.ticketID} FOR UPDATE`;
            if (!row) throw new Error("Owned Ticket lock required");
            await newerRequirements(sql, owned);
            return row.pid;
          },
          async () => {},
          async (pid, release, writer) => {
            admission = admit(owned, {
              kind: "change-prompt",
              commandId: uid(),
              text: "Require the latest approval after waiting",
            });
            await waitForBlocker(owned, pid);
            release();
            await writer;
            await expect(admission).rejects.toMatchObject({ code: "conflict" });
            expect(
              await owned.database
                .client`SELECT id FROM kabiro.agent_turn WHERE project_id = ${owned.projectID}`,
            ).toHaveLength(0);
          },
        );
      } finally {
        await admission?.catch(() => {});
      }
    },
  );

  ownedTest(
    "running Build observation waits for native activity rather than polling history every second",
    async (owned) => {
      const ctl = owned.controller();
      let [reads, running] = [0, true];
      const connected = Promise.withResolvers<void>();
      interceptHub(owned, async (url, _input, next) => {
        if (url.pathname === "/api/event") {
          const res = await next();
          return new Response(
            res.body?.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                async transform(frame, stream) {
                  await connected.promise;
                  stream.enqueue(frame);
                },
              }),
            ),
            { headers: res.headers },
          );
        }
        if (url.pathname.endsWith("/active")) {
          reads++;
          return Response.json({
            data: running ? { [owned.sessionID]: { type: "running" } } : {},
          });
        }
        return next();
      });
      try {
        owned.acceptResponse();
        const cmd = await promptAndRelease(owned, "Observe native activity", ctl);
        await until(async () => reads > 0, 300);
        connected.resolve();
        await until(async () => reads === 2, 300);
        const initial = reads;
        await Bun.sleep(1_200);
        expect([reads, (await owned.turn(cmd))?.state]).toEqual([initial, "running"]);
        running = false;
        owned.finish();
        await waitCommitted(owned, ctl, 300);
        expect([owned.requests(), owned.commitCalls]).toEqual([1, commitSteps]);
      } finally {
        connected.resolve();
      }
    },
  );

  ownedTest(
    "terminal Build closes its owned background shell before submission without another prompt",
    async (owned) => {
      const ctl = owned.controller();
      const [removing, removed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let [running, shell, reads, removals] = [true, true, 0, 0];
      interceptHub(owned, async (url, input, next) => {
        if (url.pathname === "/api/session/active") {
          reads++;
          return Response.json({
            data: running ? { [owned.sessionID]: { type: "running" } } : {},
          });
        }
        if (url.pathname === "/api/shell")
          return Response.json({
            data: shell
              ? [
                  {
                    id: "sh_owned_completion",
                    status: "running",
                    metadata: { sessionID: owned.sessionID },
                  },
                ]
              : [],
          });
        if (url.pathname === "/api/shell/sh_owned_completion" && input.method === "DELETE") {
          removals++;
          removing.resolve();
          await removed.promise;
          shell = false;
          return new Response(null, { status: 204 });
        }
        return next();
      });
      try {
        owned.acceptResponse();
        const cmd = await promptAndRelease(owned, "Finish with an owned background server", ctl);
        owned.finish();
        await until(async () => reads > 0, 300);
        await Bun.sleep(200);
        expect([removals, (await owned.turn(cmd))?.state]).toEqual([0, "running"]);
        running = false;
        owned.publishActivity();
        await until(async () => {
          expect((await owned.turn(cmd))?.summary).toBeNull();
          return removals === 1;
        }, 300);
        await removing.promise;
        expect([(await owned.turn(cmd))?.state, owned.commitCalls.length]).toEqual(["running", 0]);
        removed.resolve();
        await waitCommitted(owned, ctl, 300);
        expect(owned.requests()).toBe(1);
        expect(removals).toBe(1);
        expect(shell).toBe(false);
        expect(owned.commitCalls).toEqual(commitSteps);
      } finally {
        removed.resolve();
        running = false;
        shell = false;
      }
    },
  );

  ownedTest(
    "ordinary monitoring settles an inactive promoted input without a terminal outcome as uncertain",
    async (owned) => {
      interceptHub(owned, (url, _input, next) => {
        if (!url.pathname.endsWith("/message")) return next();
        const prompt = owned.payloads[0] as { id: string; text: string } | undefined;
        return Promise.resolve(
          Response.json({
            data: prompt
              ? [{ id: prompt.id, type: "user", text: prompt.text, time: { created: 1 } }]
              : [],
          }),
        );
      });
      try {
        owned.acceptResponse();
        const cmd = await promptAndRelease(owned, "Observe lost execution");
        await waitTurn(owned, cmd, "uncertain", 300);
        expect(await owned.controller().get(owned.changeID)).toMatchObject({
          state: "failed",
          turn: { state: "uncertain" },
        });
        expect([owned.requests(), owned.commitCalls.length]).toEqual([1, 0]);
      } finally {
        await owned.controller().stop(owned.changeID);
      }
    },
  );

  ownedTest(
    "a cancelled read-only observation keeps monitoring the same Build without another prompt",
    async (owned) => {
      const ctl = owned.controller();
      let [reads, finished] = [0, false];
      interceptHub(owned, async (url, _input, next) => {
        if (url.pathname.endsWith("/active")) {
          reads++;
          if (reads === 1) throw new Error("Runtime request was cancelled");
          if (!finished) return Response.json({ data: { [owned.sessionID]: { type: "running" } } });
        }
        return next();
      });
      owned.acceptResponse();
      const cmd = await promptAndRelease(owned, "Keep observing this implementation", ctl);
      await until(async () => reads >= 1, 300);
      owned.publishActivity();
      await until(async () => reads >= 2, 300);
      expect([(await owned.turn(cmd))?.state, owned.requests()]).toEqual(["running", 1]);
      finished = true;
      owned.finish();
      await waitCommitted(owned, ctl, 500);
      expect([owned.requests(), owned.commitCalls]).toEqual([1, commitSteps]);
    },
  );

  ownedTest(
    "nonconsecutive inactive snapshots do not strand or prematurely settle running work",
    async (owned) => {
      let [activeReads, completed] = [0, false];
      interceptHub(owned, (url, _input, next) =>
        url.pathname.endsWith("/active")
          ? Promise.resolve(
              Response.json({
                data:
                  completed || ++activeReads === 1 || activeReads === 3
                    ? {}
                    : { [owned.sessionID]: { type: "running" } },
              }),
            )
          : next(),
      );
      try {
        owned.acceptResponse();
        const cmd = await promptAndRelease(owned, "Observe transient activity");
        for (let expected = 1; expected < 4; expected++) {
          await until(async () => activeReads >= expected, 300);
          owned.publishActivity();
        }
        await until(async () => activeReads >= 4, 500);
        expect((await owned.turn(cmd))?.state).toBe("running");
        completed = true;
        owned.finish();
        await waitCommitted(owned, owned.controller(), 300);
        expect((await owned.turn(cmd))?.state).toBe("completed");
        expect(owned.requests()).toBe(1);
        expect(owned.commitCalls).toEqual(commitSteps);
      } finally {
        await owned.controller().stop(owned.changeID);
      }
    },
  );

  ownedTest("a Build mode round trip cannot publish a late outcome or commit", async (owned) => {
    const cmd = uid();
    const conv = await buildConversation(owned);
    owned.finish();
    await sendPrompt(owned, "Fence the late result", cmd);
    await owned.requested;
    await modeRoundTrip(owned, conv);
    owned.release();
    await until(async () =>
      ["completed", "failed", "uncertain"].includes((await owned.turn(cmd))?.state ?? ""),
    );
    expect((await owned.turn(cmd))?.state).toBe("uncertain");
    expect(owned.commitCalls.length).toBe(0);
    expect(owned.interrupts()).toBe(0);
    await expect(sendPrompt(owned, "Do not overlap uncertain work")).rejects.toMatchObject({
      code: "conflict",
    });
  });

  ownedTest(
    "a Conversation created after null-context admission cannot grant old dispatch authority",
    async (owned) => {
      const store = createAgentTurnStore(owned.database);
      const { turn } = await store.admit(
        {
          kind: "change-prompt",
          commandId: uid(),
          projectId: owned.projectID,
          ticketId: owned.ticketID,
          changeId: owned.changeID,
          createdBy: owned.userID,
          conversationId: null,
          text: "Bind absent context too",
        },
        {
          mode: "build",
          modelId: buildModelID,
          requirementRevisionId: owned.revisionID,
          conversationVersion: null,
        },
      );
      const owner = await store.claimPending(turn.id);
      if (!owner?.ownerToken) throw new Error("Owned claim required");
      expect(owner.authority).toMatchObject({ conversationVersion: null });
      await buildConversation(owned);
      expect(await store.beginDispatch(turn.id, owner.ownerToken)).toBeNull();
    },
  );

  ownedTest(
    "controller shutdown joins held work without settling its lost outcome",
    async (owned) => {
      const ctl = owned.controller();
      const cmd = uid();
      let joined = false;
      let shutdown: Promise<void> | undefined;
      try {
        await sendPrompt(owned, "Join this held dispatch", cmd, ctl);
        await owned.requested;
        shutdown = ctl.shutdown().then(() => {
          joined = true;
        });
        await Promise.resolve();
        expect(joined).toBe(false);
        owned.release();
        await shutdown;
        expect(joined).toBe(true);
        expect((await owned.turn(cmd))?.state).toBe("dispatching");
        expect(owned.commitCalls).toEqual([]);
        await ctl.recover();
        expect(owned.requests()).toBe(1);
      } finally {
        owned.release();
        await shutdown;
      }
    },
  );

  ownedTest(
    "lease renewal shares the Change-before-turn lock order with execution validation",
    async (owned) => {
      const { turn, store, ownerToken } = await admitAndClaim(
        owned,
        {
          kind: "change-prompt",
          commandId: uid(),
          text: "Retain one lock order while preparing Coding",
        },
        60_000,
      );
      let renewal: Promise<boolean> | undefined;
      try {
        await withDbLock(
          owned,
          async (sql) => {
            await lockChangeIn(sql, owned.changeID);
            const [conn] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
            if (!conn) throw new Error("Owned writer connection required");
            return conn.pid;
          },
          (sql) => store.validateExecutionIn(sql, turn.id, ownerToken),
          async (pid, release, writer) => {
            renewal = store.renew(turn.id, ownerToken, 60_000);
            await waitForBlocker(owned, pid, 500);
            release();
            expect(await writer).toBe(true);
            expect(await renewal).toBe(true);
            expect(await store.validateExecution(turn.id, ownerToken)).toBe(true);
            expect(owned.requests()).toBe(0);
          },
        );
      } finally {
        await renewal?.catch(() => {});
      }
    },
  );

  ownedTest(
    "execution validation rejects a lease that expires during an authority lock wait",
    async (owned) => {
      const { turn } = await admit(owned, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Require live ownership after waiting",
      });
      const store = createAgentTurnStore(owned.database);
      let validation: Promise<boolean> | undefined;
      try {
        await withDbLock(
          owned,
          async (sql) => {
            const [row] = await sql<
              Array<{ pid: number }>
            >`SELECT pg_backend_pid() AS pid FROM kabiro.ticket WHERE id = ${owned.ticketID} FOR UPDATE`;
            if (!row) throw new Error("Owned Ticket lock required");
            return row.pid;
          },
          async () => {},
          async (pid, release, writer) => {
            const owner = await store.claimPending(turn.id, 300);
            if (!owner?.ownerToken) throw new Error("Owned claim required");
            validation = store.validateExecution(turn.id, owner.ownerToken);
            await waitForBlocker(owned, pid);
            await until(
              async () =>
                (
                  await owned.database.client<
                    Array<{ expired: boolean }>
                  >`SELECT owner_expires_at <= clock_timestamp() AS expired FROM kabiro.agent_turn WHERE id = ${turn.id}`
                )[0]?.expired === true,
            );
            release();
            await writer;
            expect(await validation).toBe(false);
          },
        );
      } finally {
        await validation?.catch(() => {});
      }
    },
  );

  ownedTest(
    "Build rechecks authority after Session lookup and before prompt submission",
    async (owned) => {
      const cmd = uid();
      const conv = await buildConversation(owned);
      interceptHub(owned, async (url, _input, next) => {
        const res = await next();
        if (url.pathname.endsWith(`/${owned.sessionID}`)) await modeRoundTrip(owned, conv);
        return res;
      });
      await sendPrompt(owned, "Do not submit stale authority", cmd);
      await waitTurn(owned, cmd, "uncertain");
      expect([owned.requests(), owned.commitCalls.length]).toEqual([0, 0]);
    },
  );

  ownedTest("a late old prompt response cannot interrupt a newer running Turn", async (owned) => {
    const [firstID, secondID] = [uid(), uid()];
    const [releaseFirst, firstReturned] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    let promptCalls = 0;
    interceptHub(owned, async (url, _input, next) => {
      const first = url.pathname.endsWith("/prompt") && ++promptCalls === 1;
      const res = await next();
      if (first) {
        await releaseFirst.promise;
        firstReturned.resolve();
      }
      return res;
    });
    try {
      owned.acceptResponse();
      await sendPrompt(owned, "Old work", firstID);
      await owned.requested;
      await owned.controller().stop(owned.changeID);
      const stoppedInterrupts = owned.interrupts();
      await sendPrompt(owned, "New work", secondID);
      await until(async () => owned.requests() === 2);
      owned.release();
      await waitTurn(owned, secondID, "running");
      releaseFirst.resolve();
      await firstReturned.promise;
      await Bun.sleep(30);
      expect((await owned.turn(firstID))?.state).toBe("stopped");
      expect((await owned.turn(secondID))?.state).toBe("running");
      expect(owned.interrupts()).toEqual(stoppedInterrupts);
      expect((await owned.controller().get(owned.changeID)).turn?.commandId).toEqual(secondID);
    } finally {
      releaseFirst.resolve();
      await owned.controller().stop(owned.changeID);
    }
  });

  ownedTest("lost accepted prompts are not blindly submitted again", async (owned) => {
    const cmd = uid();
    const first = sendPrompt(owned, "Same intended input", cmd);
    await owned.requested;
    owned.release();
    await first.catch(() => {});
    await sendPrompt(owned, "Same intended input", cmd).catch(() => {});
    expect(owned.requests()).toBe(1);
    await waitTurn(owned, cmd, "uncertain");
    const original = await owned.turn(cmd);
    expect(original).toMatchObject({
      input: { text: "Same intended input" },
      state: "uncertain",
    });
    await expect(sendPrompt(owned, "Different input", cmd)).rejects.toMatchObject({
      code: "conflict",
    });
    if (!original) throw new Error("Uncertain turn required");
    await expect(
      Promise.resolve(owned.database
        .client`INSERT INTO kabiro.agent_turn(id, command_id, project_id, ticket_id, conversation_id, change_id, created_by, input, authority, meta)
            SELECT ${uid()}, ${uid()}, project_id, ticket_id, conversation_id, change_id, created_by, input, authority, meta FROM kabiro.agent_turn WHERE id = ${original.id}`),
    ).rejects.toMatchObject({
      code: "23505",
      constraint_name: "agent_turn_unresolved_change_boundary_uidx",
    });
    await expect(sendPrompt(owned, "New command")).rejects.toMatchObject({ code: "conflict" });
  });

  ownedTest("successful outcome and exact-turn commit intent settle together", async (owned) => {
    owned.finish();
    const cmd = await promptAndRelease(owned, "Complete this implementation");
    await until(async () => {
      const view = await owned.controller().get(owned.changeID);
      if (view.state === "failed") throw new Error(`Owned completion failed: ${view.lastError}`);
      return view.state === "committed";
    });
    const turn = await owned.turn(cmd);
    expect(turn).toMatchObject({ state: "completed" });
    expect(owned.commitCalls).toEqual(commitSteps);
    if (!turn) throw new Error("Completed turn required");
    expect([
      ...(await owned.database.client<
        Array<{ head: string | null; sha: string | null }>
      >`SELECT c.head_sha AS head, t.meta->>'committedSha' AS sha FROM kabiro.change c JOIN kabiro.agent_turn t ON t.id = ${turn.id} WHERE c.id = ${owned.changeID}`),
    ]).toEqual([{ head: "d".repeat(40), sha: "d".repeat(40) }]);
    await sendPrompt(owned, "Complete this implementation", cmd);
    expect([owned.requests(), owned.commitCalls.length]).toEqual([1, 2]);
  });

  ownedTest(
    "a new goal submits ordinary native output for Verification without treating submission as Delivery",
    async (owned) => {
      owned.finish(
        "Changed the implementation and ran its checks. Review the remaining UI details.",
      );
      const cmd = await promptAndRelease(owned, "Work toward the approved goal");
      await waitCommitted(owned);
      expect(await owned.turn(cmd)).toMatchObject({
        state: "completed",
        summary: expect.stringContaining("Delivery still requires approval"),
      });
      expect(owned.commitCalls).toEqual(commitSteps);
      expect(
        (
          await owned.database
            .client`SELECT delivery_approval->>'id' AS id FROM kabiro.change WHERE id=${owned.changeID} AND delivery_approval IS NOT NULL`
        ).length,
      ).toBe(0);
      expect(owned.requests()).toBe(1);
    },
  );

  ownedTest(
    "Start admission precedes runtime startup and Stop fences a late startup response",
    async (owned) => {
      const cmd = uid();
      const [starting, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let starts = 0;
      const ctl = owned.controller(async () => {
        starts += 1;
        starting.resolve();
        await release.promise;
        return null;
      });
      try {
        await owned.database
          .client`UPDATE kabiro.runtime_attempt SET state = 'starting' WHERE id = ${owned.attemptID}`;
        await clearChangeSession(owned);
        const accepted = await ctl.start(owned.changeID, owned.userID, cmd);
        await starting.promise;
        expect(accepted).toMatchObject({ state: "starting", turn: { commandId: cmd } });
        expect(await owned.turn(cmd)).toMatchObject({ state: "pending" });
        expect(await ctl.start(owned.changeID, owned.userID, cmd)).toMatchObject({
          turn: { id: accepted.turn?.id },
        });
        expect(starts).toBe(1);
        expect(await ctl.stop(owned.changeID)).toMatchObject({ state: "stopped" });
        release.resolve();
        await Bun.sleep(30);
        expect(await owned.turn(cmd)).toMatchObject({ state: "stopped" });
        expect(owned.requests()).toBe(0);
      } finally {
        release.resolve();
      }
    },
  );

  ownedTest("automatic repair cannot resume a persisted Stop", async (owned) => {
    await owned.controller().stop(owned.changeID);
    await expect(
      owned.controller().prompt(owned.changeID, "Repair", owned.userID, uid(), true),
    ).rejects.toThrow("Automatic repair is paused");
    expect(owned.requests()).toBe(0);
    expect(
      (
        await owned.database
          .client`SELECT id FROM kabiro.agent_turn WHERE project_id = ${owned.projectID}`
      ).length,
    ).toBe(0);
  });

  ownedTest(
    "recorded pending input recovers through another controller without a duplicate prompt",
    async (owned) => {
      const cmd = uid();
      const admission = createChangeAdmission(owned.database, buildModelID);
      const admitted = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: cmd,
        text: "Persist this input before process loss",
      });
      await owned.controller().recover();
      await owned.requested;
      await owned.controller().recover();
      expect(owned.requests()).toBe(1);
      const retainedIntent = await admission.intent(admitted.turn.id);
      expect(owned.payloads[0]).toMatchObject({
        id: `msg_kabiro_${admitted.turn.id.replaceAll("-", "")}`,
        text: retainedIntent.text,
        delivery: "queue",
      });
      owned.release();
      await waitTurn(owned, cmd, "uncertain");
      const [intent] = await owned.database.client<
        Array<{ text: string }>
      >`SELECT meta->>'codingPromptText' AS text FROM kabiro.agent_turn WHERE id = ${admitted.turn.id} AND coding_prompt_id IS NOT NULL`;
      expect(intent?.text).toBe(retainedIntent.text);
      expect(retainedIntent.text).toStartWith("Persist this input before process loss\n\n");
      expect(retainedIntent.text).toContain("kabiro_browser_browser_open");
      expect(retainedIntent.text).not.toContain("browser-client");
    },
  );

  ownedTest("Stop fences a late accepted prompt and its running state", async (owned) => {
    const cmd = uid();
    owned.acceptResponse();
    await sendPrompt(owned, "Stop this admitted work", cmd);
    await owned.requested;
    await owned.controller().stop(owned.changeID);
    const confirmationReads = owned.statusReads();
    owned.release();
    await Bun.sleep(30);
    expect(await owned.turn(cmd)).toMatchObject({ state: "stopped" });
    expect(await owned.controller().get(owned.changeID)).toMatchObject({
      state: "stopped",
      turn: { state: "stopped" },
    });
    expect(owned.statusReads()).toBe(confirmationReads);
  });

  ownedTest("a running owner waits for Connector reconnect and retains Stop", async (owned) => {
    const cmd = uid();
    owned.acceptResponse();
    await sendPrompt(owned, "Observe reconnect", cmd);
    await owned.requested;
    owned.hub.connected = () => false;
    owned.release();
    await waitTurn(owned, cmd, "running");
    await Bun.sleep(1_050);
    expect(await owned.turn(cmd)).toMatchObject({ state: "running" });
    expect(owned.statusReads()).toBe(0);
    await owned.controller().stop(owned.changeID);
    owned.hub.connected = () => true;
    await Bun.sleep(1_050);
    expect(await owned.turn(cmd)).toMatchObject({ state: "stopped" });
  });

  ownedTest(
    "expired dispatch recovers as unresolved and never replays the bootstrap",
    async (owned) => {
      const { turn, store, ownerToken } = await admitAndClaim(owned, {
        kind: "change-start",
        commandId: uid(),
      });
      await store.beginDispatch(turn.id, ownerToken);
      await owned.database
        .client`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turn.id}`;
      await owned.controller().recover();
      await owned.controller().recover();
      await waitTurn(owned, turn.commandId, "uncertain");
      expect(await owned.turn(turn.commandId)).toMatchObject({ state: "uncertain" });
      expect(owned.requests()).toBe(0);
      await expect(
        owned.controller().start(owned.changeID, owned.userID, uid()),
      ).rejects.toMatchObject({ code: "conflict" });
    },
  );

  ownedTest(
    "recovery reattaches exact accepted work after response loss without another prompt",
    async (owned) => {
      const cmd = await promptToUncertain(owned, "Recover the exact accepted input");
      owned.finish();
      await Promise.all([owned.controller().recover(), owned.controller().recover()]);
      await waitTurn(owned, cmd, "completed");
      await waitCommitted(owned);
      expect(await owned.controller().get(owned.changeID)).toMatchObject({ state: "committed" });
      expect([owned.requests(), owned.commitCalls]).toEqual([1, commitSteps]);
      await owned.controller().recover();
      expect([owned.requests(), owned.commitCalls.length]).toEqual([1, 2]);
    },
  );

  ownedTest("Stop fences recovery while read-only reconnect is waiting", async (owned) => {
    const disconnected = Promise.withResolvers<void>();
    const cmd = await promptToUncertain(owned, "Stop this reconnecting input");
    owned.finish();
    interceptHub(owned, async (url, _input, next) => {
      if (url.pathname === `/api/session/${owned.sessionID}`) {
        disconnected.resolve();
        throw new Error("Owned status transport remains disconnected");
      }
      return next();
    });
    const ctl = owned.controller();
    await ctl.recover();
    await disconnected.promise;
    await ctl.stop(owned.changeID);
    await ctl.shutdown();
    expect((await owned.turn(cmd))?.state).toBe("stopped");
    expect(owned.requests()).toBe(1);
    expect(owned.commitCalls.length).toBe(0);
  });

  ownedTest(
    "competing controller commands persist only the accepted Build input",
    async (owned) => {
      const cmd = uid();
      const first = sendPrompt(owned, "Accepted Build input", cmd);
      await owned.requested;
      await expect(sendPrompt(owned, "Rejected Build input")).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await owned.turn(cmd)).toMatchObject({ input: { text: "Accepted Build input" } });
      expect(owned.requests()).toBe(1);
      owned.release();
      await first.catch(() => {});
      await waitTurn(owned, cmd, "uncertain");
    },
  );
});

test.each([
  {
    label: "a Build mode round trip cannot restore pending dispatch authority",
    text: "Fence this exact version",
    validate: false,
    withConv: true,
    mutate: async (owned: OwnedFixture, conv: string | null) => {
      if (conv) await modeRoundTrip(owned, conv);
    },
  },
  {
    label: "pending Build loses approval after a newer Requirement Revision",
    text: "Require current approval",
    validate: true,
    withConv: false,
    mutate: async (owned: OwnedFixture) => {
      await owned.database.client.begin((sql) => newerRequirements(sql, owned));
    },
  },
])("$label", ({ text, validate, withConv, mutate }) =>
  withOwned(async (owned) => {
    const conv = withConv ? await buildConversation(owned) : null;
    const { turn, store, ownerToken } = await admitAndClaim(owned, {
      kind: "change-prompt",
      commandId: uid(),
      text,
    });
    await mutate(owned, conv);
    if (validate) expect(await store.validateExecution(turn.id, ownerToken)).toBe(false);
    expect([await store.beginDispatch(turn.id, ownerToken), owned.requests()]).toEqual([null, 0]);
  }),
);

test.each([
  {
    label: "a Build mode round trip cannot restore uncertain external authority",
    text: "Fence the recovered result",
    withConv: true,
    mutate: async (owned: OwnedFixture, conv: string | null) => {
      if (conv) await modeRoundTrip(owned, conv);
    },
  },
  {
    label: "recovery refuses a replaced runtime generation without prompting or committing",
    text: "Retain the exact generation",
    withConv: false,
    mutate: async (owned: OwnedFixture) => {
      await owned.database
        .client`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
    },
  },
])("$label", ({ text, withConv, mutate }) =>
  withOwned(async (owned) => {
    const conv = withConv ? await buildConversation(owned) : null;
    const cmd = await promptToUncertain(owned, text);
    owned.finish();
    await mutate(owned, conv);
    await owned.controller().recover();
    await until(async () => {
      const view = await owned.controller().get(owned.changeID);
      return (
        view.turn?.state === "completed" ||
        !!view.turn?.summary?.includes("The work changed while this was running")
      );
    });
    expect((await owned.turn(cmd))?.state).toBe("uncertain");
    expect(owned.requests()).toBe(1);
    expect(owned.commitCalls.length).toBe(0);
  }),
);

test("owned fixture joins held work and cleans up even when Stop persistence throws", () =>
  withTestDb(async (checking, isolated) => {
    const owned = await fixture(undefined, undefined, isolated.connect());
    await sendPrompt(owned, "Held work during failed Stop teardown");
    await owned.requested;
    const begin = owned.database.client.begin.bind(owned.database.client);
    const end = owned.database.client.end.bind(owned.database.client);
    let [begins, ended] = [0, false];
    Object.defineProperty(owned.database.client, "begin", {
      value: (callback: (sql: DatabaseTransaction) => Promise<unknown>) =>
        ++begins === 1
          ? Promise.reject(new Error("Owned Stop persistence failure"))
          : begin(callback),
    });
    Object.defineProperty(owned.database.client, "end", {
      value: async () => {
        await end();
        ended = true;
      },
    });
    await expect(owned.dispose()).rejects.toThrow("Owned Stop persistence failure");
    expect(ended).toBe(true);
    expect(owned.requests()).toBe(1);
    expect(owned.commitCalls).toEqual([]);
    expect(
      (await checking.client`SELECT id FROM kabiro.project WHERE id = ${owned.projectID}`).length,
    ).toBe(0);
  }));

test("bootstrap intent retains the full valid Requirement content rather than truncating it", () => {
  const canonical = canonicalRequirementContent({
    summary: "s".repeat(10_000),
    acceptanceCriteria: Array.from({ length: 100 }, (_, i) => `${i}:${"\u0000".repeat(1_996)}`),
    nonGoals: Array.from({ length: 100 }, (_, i) => `${i}:${"\u0001".repeat(1_996)}`),
  });
  return withOwned(async (owned) => {
    const admitted = await admit(owned, { kind: "change-start", commandId: uid() }, "owned-model");
    const [record] = await owned.database.client<Array<{ text: string; bootstrap: boolean }>>`
      SELECT meta->>'codingPromptText' AS text, (meta->>'codingBootstrap')::boolean AS bootstrap FROM kabiro.agent_turn WHERE id = ${admitted.turn.id} AND coding_prompt_id IS NOT NULL`;
    expect(record?.text.length).toBeGreaterThan(2_000_000);
    expect(record?.text).toContain(canonical);
    expect([record?.bootstrap, owned.requests()]).toEqual([true, 0]);
  }, canonical);
});

describe("pending preparation authority", () => {
  let postgres: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
  beforeAll(async () => {
    postgres = await ownedPostgresServer();
  }, 60_000);
  afterAll(async () => {
    await postgres?.dispose();
  }, 60_000);

  async function withPrep<T>(fn: (owned: OwnedFixture) => Promise<T>) {
    if (!postgres) throw new Error("Owned preparation database is unavailable");
    const previousURL = process.env["DATABASE_URL"];
    let database: ReturnType<typeof createDatabase>;
    try {
      process.env["DATABASE_URL"] = postgres.identity.url;
      database = createDatabase(3);
    } finally {
      if (previousURL === undefined) delete process.env["DATABASE_URL"];
      else process.env["DATABASE_URL"] = previousURL;
    }
    return withOwned(fn, undefined, database);
  }

  test.each(["mode round trip", "new Requirements", "revoked Project membership"] as const)(
    "pending preparation rejects %s without runtime creation",
    (boundary) =>
      withPrep(async (owned) => {
        const sql = owned.database.client;
        let starts = 0;
        const conv = await buildConversation(owned);
        const { turn } = await admit(owned, { kind: "change-start", commandId: uid() });
        if (boundary === "mode round trip") await modeRoundTrip(owned, conv);
        else if (boundary === "new Requirements")
          await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
            SELECT ${uid()},ticket_id,'requirement',ordinal+1,canonical_content,content_digest,created_by FROM kabiro.ticket_revision WHERE id=${owned.revisionID} AND kind='requirement'`;
        else
          await sql`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
        await sql`UPDATE kabiro.change SET runtime_attempt_id=NULL WHERE id=${owned.changeID}`;
        await owned
          .controller(async () => {
            starts++;
            return null;
          })
          .recover();
        await waitTurn(owned, turn.commandId, "failed");
        expect(await createAgentTurnStore(owned.database).get(turn.id)).toMatchObject({
          state: "failed",
          outcomeSummary:
            "The work changed while this was running. Check its current status, then try again.",
          ownerToken: null,
          ownerExpiresAt: null,
        });
        expect([starts, owned.requests(), owned.commitCalls]).toEqual([0, 0, []]);
        expect<unknown>(
          await sql`SELECT coding_runtime_attempt_id AS runtime_attempt_id FROM kabiro.agent_turn WHERE id=${turn.id} AND coding_prompt_id IS NOT NULL`,
        ).toEqual([{ runtime_attempt_id: null }]);
      }),
  );

  test("a published Stop wins over revoked pending preparation", () =>
    withPrep(async (owned) => {
      const conv = await buildConversation(owned);
      const {
        turn,
        store: turns,
        owner,
      } = await admitAndClaim(owned, { kind: "change-start", commandId: uid() });
      await modeRoundTrip(owned, conv);
      await owned.database.client`UPDATE kabiro.change
        SET session_state='stopped',session_stop_pending=true,meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text, 'sessionStopTurnId', ${turn.id}::text) WHERE id=${owned.changeID}`;
      expect(await turns.get(turn.id)).toEqual(owner);
      await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);
      expect(await turns.get(turn.id)).toMatchObject({
        state: "stopped",
        outcomeSummary: "Execution stopped",
        ownerToken: null,
      });
      expect([owned.requests(), owned.commitCalls]).toEqual([0, []]);
    }));
});

test.each(["monitor", "recovery"] as const)(
  "%s settles the exact completed input beyond 100 native messages without replay",
  (phase) =>
    withOwned(async (owned) => {
      const ctl = owned.controller();
      let earlierReads = 0;
      if (phase === "monitor") owned.acceptResponse();
      const cmd = await promptAndRelease(owned, "Complete this long native turn", ctl);
      await waitTurn(owned, cmd, phase === "monitor" ? "running" : "uncertain");
      interceptHub(owned, async (url, _input, next) => {
        const res = await next();
        if (!url.pathname.endsWith("/message")) return res;
        const page = (await res.json()) as { data: Array<{ type: string }> };
        const prompt = page.data.find((m) => m.type === "user");
        if (!prompt) return Response.json(page);
        if (url.searchParams.get("cursor") === "owned-earlier-messages") {
          earlierReads++;
          return Response.json({ data: [prompt], cursor: {} });
        }
        return Response.json({
          data: [
            page.data[0],
            ...Array.from({ length: 99 }, (_, i) => ({
              id: `msg_owned_step_${i}`,
              type: "assistant",
              time: { created: 2, completed: 3 },
              finish: "tool-calls",
              content: [],
            })),
          ],
          cursor: { next: "owned-earlier-messages" },
        });
      });
      owned.finish();
      if (phase === "recovery") await owned.controller().recover();
      await waitCommitted(owned, ctl, 300, false);
      expect((await owned.turn(cmd))?.state).toBe("completed");
      expect(owned.requests()).toBe(1);
      expect(owned.commitCalls).toEqual(commitSteps);
      expect(earlierReads).toBeGreaterThan(0);
    }),
);

test.each(["session", "messages", "activity", "usage", "guidance"] as const)(
  "recovery survives a transient %s read failure without another prompt",
  (boundary) =>
    withOwned(async (owned) => {
      let failures = 0;
      const cmd = await promptToUncertain(owned, "Recover after a read disconnect");
      owned.finish();
      const target = {
        session: `/api/session/${owned.sessionID}`,
        messages: `/api/session/${owned.sessionID}/message`,
        activity: "/api/session/active",
        usage: `/api/experimental/session/${owned.sessionID}/log`,
        guidance: `/api/experimental/session/${owned.sessionID}/instructions/entries`,
      }[boundary];
      interceptHub(owned, async (url, input, next) => {
        if (input.method === "GET" && url.pathname === target && failures === 0) {
          failures++;
          throw new Error("Owned transient read disconnect");
        }
        return next();
      });
      const ctl = owned.controller();
      await ctl.recover();
      await waitCommitted(owned, ctl, 300, false);
      expect(failures).toBe(1);
      expect((await owned.turn(cmd))?.state).toBe("completed");
      expect(owned.requests()).toBe(1);
      expect(owned.commitCalls).toEqual(commitSteps);
    }),
);

test.each(["unchanged", "Stop", "mode version", "generation", "invalid admission"] as const)(
  "retained queued input before promotion: %s",
  (boundary) =>
    withOwned(async (owned) => {
      const sql = owned.database.client;
      const cmd = uid();
      let [observations, wakes] = [0, 0];
      const conv = boundary === "mode version" ? await buildConversation(owned) : null;
      const admission = createChangeAdmission(owned.database, buildModelID);
      const { turn, store, ownerToken } = await admitAndClaim(owned, {
        kind: "change-prompt",
        commandId: cmd,
        text: "Retain this queued input across response loss",
      });
      await store.beginDispatch(turn.id, ownerToken);
      await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${turn.id}`;
      await sql`UPDATE kabiro.change SET session_state = 'starting', session_active_turn_id = ${turn.id} WHERE id = ${owned.changeID}`;
      await sql`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turn.id}`;
      const intent = await admission.intent(turn.id);
      interceptHub(owned, async (url, input, next) => {
        if (url.pathname.endsWith("/inbox"))
          return Response.json({
            data:
              observations && !wakes
                ? [
                    {
                      id: intent.promptID,
                      sessionID: intent.sessionID,
                      type: "user",
                      payload: { text: intent.text },
                      delivery: "queue",
                      time: { created: 1 },
                    },
                  ]
                : [],
          });
        if (url.pathname.endsWith("/prompt")) {
          const body = (await input.json()) as { id: string; text: string; resume: boolean };
          expect([body.id, body.text]).toEqual([intent.promptID, intent.text]);
          if (body.resume) wakes += 1;
          else {
            observations += 1;
            if (boundary === "Stop") await owned.controller().stop(owned.changeID);
            if (conv) await modeRoundTrip(owned, conv);
            if (boundary === "generation")
              await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
          }
          return Response.json({
            data: {
              id: boundary === "invalid admission" ? "msg_wrong" : intent.promptID,
              sessionID: intent.sessionID,
              payload: { text: intent.text },
              type: "user",
              delivery: "queue",
              time: { created: 1 },
              ...(wakes ? { promotedSeq: 2 } : {}),
            },
          });
        }
        if (url.pathname.endsWith("/message"))
          return Response.json({
            data: wakes
              ? [
                  {
                    id: `${intent.promptID}_assistant`,
                    type: "assistant",
                    time: { created: 2, completed: 3 },
                    finish: "stop",
                    content: [{ type: "text", text: owned.completionText }],
                  },
                  { id: intent.promptID, type: "user", text: intent.text, time: { created: 1 } },
                ]
              : [
                  {
                    id: "msg_owned_boundary",
                    type: "agent-selected",
                    agent: "build",
                    time: { created: 0 },
                  },
                ],
          });
        return next();
      });
      await Promise.all([owned.controller().recover(), owned.controller().recover()]);
      await until(async () =>
        ["committed", "failed", "stopped"].includes(
          (await owned.controller().get(owned.changeID)).state,
        ),
      );
      expect(await owned.controller().get(owned.changeID)).toMatchObject({
        state: boundary === "unchanged" ? "committed" : boundary === "Stop" ? "stopped" : "failed",
      });
      let observedSettlement: string | undefined;
      await until(async () => {
        observedSettlement = (await owned.turn(cmd))?.state;
        return ["completed", "stopped", "uncertain"].includes(observedSettlement ?? "");
      }, 300);
      expect(observedSettlement).toEqual(
        boundary === "unchanged" ? "completed" : boundary === "Stop" ? "stopped" : "uncertain",
      );
      expect(wakes).toEqual(boundary === "unchanged" ? 1 : 0);
      expect(owned.commitCalls).toEqual(boundary === "unchanged" ? commitSteps : []);
      expect(observations).toBeGreaterThan(0);
    }),
);

describe("change agent transport forwarding", () => {
  const promptReq = (body: BodyInit = "{}") =>
    new Request("http://opencode.runtime/api/session/owned/prompt", { method: "POST", body });
  const interruptReq = () =>
    new Request("http://opencode.runtime/api/session/owned/interrupt", { method: "POST" });

  async function forwarding(databaseConnections?: number) {
    const owned = await fixture();
    const database = databaseConnections ? owned.connect(databaseConnections) : owned.database;
    const sql = database.client;
    const { turn } = await createChangeAdmission(database, buildModelID).admit(
      owned.changeID,
      owned.userID,
      { kind: "change-prompt", commandId: uid(), text: "Owned forwarding proof" },
    );
    const store = createAgentTurnStore(database);
    const claimed = await store.claimPending(turn.id);
    if (!claimed?.ownerToken) throw new Error("Owned forwarding claim required");
    await store.beginDispatch(turn.id, claimed.ownerToken);
    await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${turn.id}`;
    await sql`UPDATE kabiro.change SET session_state = 'starting', session_active_turn_id = ${turn.id} WHERE id = ${owned.changeID}`;
    const frames: Array<{ type: string; streamId: string; method: string }> = [];
    const hub = new RuntimeHub(async () => {});
    const send204 = (streamId: string) => {
      hub.message(child, JSON.stringify({ type: "http-response", streamId, status: 204 }));
      hub.message(child, JSON.stringify({ type: "stream-end", streamId }));
    };
    const child = {
      data: { kind: "connector", role: "child", attemptID: owned.attemptID, generation: 1 },
      close() {},
      send(raw: string) {
        const frame = JSON.parse(raw) as (typeof frames)[number];
        frames.push(frame);
        if (databaseConnections !== 1 && frame.type === "http-request")
          queueMicrotask(() => send204(frame.streamId));
        return 1;
      },
    } as unknown as ServerWebSocket<RuntimeSocketData>;
    hub.open(child);
    return {
      owned,
      database,
      sql,
      turn,
      ownerToken: claimed.ownerToken,
      hub,
      frames,
      transport: createChangeAgentTransport(
        database,
        hub,
        owned.attemptID,
        turn.id,
        claimed.ownerToken,
      ),
      respond() {
        const frame = frames.find((f) => f.type === "http-request");
        if (!frame) throw new Error("Owned HTTP frame required");
        send204(frame.streamId);
      },
      async waitFrame() {
        await until(async () => frames.length > 0, 50);
        expect(frames[0]?.type).toBe("http-request");
      },
      async dispose() {
        hub.revoke(owned.attemptID);
        if (database !== owned.database) await database.client.end();
        await owned.dispose();
      },
    };
  }

  type ForwardingScope = Awaited<ReturnType<typeof forwarding>>;

  async function stopTransport(scope: ForwardingScope) {
    await createChangeAgentStop(scope.database, scope.owned.hub).persist(scope.owned.changeID);
    const [current] = await scope.sql<Array<{ stopID: string }>>`
      UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopDispatched', true) WHERE id = ${scope.owned.changeID} RETURNING meta->>'sessionStopId' AS "stopID"`;
    if (!current) throw new Error("Owned dispatched Stop required");
    return createStopTransport(scope.database, scope.hub, {
      changeID: scope.owned.changeID,
      stopID: current.stopID,
      attemptID: scope.owned.attemptID,
      sessionID: scope.owned.sessionID,
    });
  }

  test("Stop rejects a prompt whose body finishes buffering after revocation", () =>
    withOwnedResource(
      () => forwarding(undefined),
      async (scope) => {
        const body = Promise.withResolvers<void>();
        const request = promptReq(
          new ReadableStream({
            async start(c) {
              await body.promise;
              c.enqueue(new TextEncoder().encode("{}"));
              c.close();
            },
          }),
        );
        const result = scope.transport(request, "/api/session/owned/prompt").then(
          () => "sent",
          () => "rejected",
        );
        try {
          await createChangeAgentStop(scope.database, scope.owned.hub).persist(
            scope.owned.changeID,
          );
          body.resolve();
          expect(await result).toBe("rejected");
          expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
          expect((await scope.owned.turn(scope.turn.commandId))?.state).toBe("stopped");
        } finally {
          body.resolve();
          await result;
        }
      },
    ));

  test("a forwarded prompt releases the only SQL connection before upstream admission responds", () =>
    withOwnedResource(
      () => forwarding(1),
      async (scope) => {
        const response = scope.transport(promptReq(), "/api/session/owned/prompt");
        try {
          await scope.waitFrame();
          const stopping = createChangeAgentStop(scope.database, scope.owned.hub).persist(
            scope.owned.changeID,
          );
          expect(
            await Promise.race([
              stopping.then(() => "persisted"),
              Bun.sleep(500).then(() => "hung"),
            ]),
          ).toBe("persisted");
          scope.respond();
          expect((await response).status).toBe(204);
          await stopping;
        } finally {
          scope.respond();
          await response.catch(() => undefined);
        }
      },
    ));

  test("a forwarded Stop releases the only SQL connection before its response", () =>
    withOwnedResource(
      () => forwarding(1),
      async (scope) => {
        let response: Promise<Response> | undefined;
        try {
          const transport = await stopTransport(scope);
          response = transport(interruptReq(), "/api/session/owned/interrupt");
          await scope.waitFrame();
          expect(
            await Promise.race([
              scope.sql`SELECT 1`.then(() => "released"),
              Bun.sleep(500).then(() => "hung"),
            ]),
          ).toBe("released");
          scope.respond();
          expect((await response).status).toBe(204);
        } finally {
          if (scope.frames.length) scope.respond();
          await response?.catch(() => undefined);
        }
      },
    ));

  test("a lease expiring before the final runtime query cannot forward a frame", () =>
    withOwnedResource(
      () => forwarding(undefined),
      async (scope) => {
        const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const database = {
          ...scope.database,
          client: new Proxy(scope.sql, {
            get(target, property, receiver) {
              if (property !== "begin") return Reflect.get(target, property, receiver);
              return (callback: (sql: DatabaseTransaction) => Promise<unknown>) =>
                target.begin((tx) =>
                  callback(
                    new Proxy(tx, {
                      apply(fn, self, args) {
                        if (
                          !(args[0] as TemplateStringsArray)
                            .join("")
                            .includes("SELECT turn.id AS id")
                        )
                          return Reflect.apply(fn, self, args);
                        return (async () => {
                          entered.resolve();
                          await release.promise;
                          return Reflect.apply(fn, self, args);
                        })();
                      },
                    }),
                  ),
                );
            },
          }),
        };
        let result: Promise<string> | undefined;
        try {
          await scope.sql`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() + interval '500 milliseconds' WHERE id = ${scope.turn.id}`;
          result = createChangeAgentTransport(
            database,
            scope.hub,
            scope.owned.attemptID,
            scope.turn.id,
            scope.ownerToken,
          )(promptReq(), "/api/session/owned/prompt").then(
            () => "sent",
            () => "rejected",
          );
          await entered.promise;
          await until(
            async () =>
              (
                await scope.sql<
                  Array<{ expired: boolean }>
                >`SELECT owner_expires_at <= clock_timestamp() AS expired FROM kabiro.agent_turn WHERE id = ${scope.turn.id}`
              )[0]?.expired === true,
            200,
          );
          release.resolve();
          expect(await result).toBe("rejected");
          expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
        } finally {
          release.resolve();
          await result;
        }
      },
    ));

  test.each([
    "Stop identity",
    "confirmation",
    "Session",
    "current runtime",
    "runtime state",
  ] as const)("Stop frame dispatch rejects changed %s", (boundary) =>
    withOwnedResource(forwarding, async (scope) => {
      const transport = await stopTransport(scope);
      const { sql, owned } = scope;
      if (boundary === "Stop identity")
        await sql`UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopId', ${uid()}::text) WHERE id = ${owned.changeID}`;
      if (boundary === "confirmation")
        await sql`UPDATE kabiro.change SET session_stop_pending = false, meta = meta || jsonb_build_object('sessionStopDispatched', false) WHERE id = ${owned.changeID}`;
      if (boundary === "Session")
        await sql`UPDATE kabiro.change SET opencode_session_id = 'ses_other' WHERE id = ${owned.changeID}`;
      if (boundary === "current runtime")
        await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
      if (boundary === "runtime state")
        await sql`UPDATE kabiro.runtime_attempt SET state = 'starting' WHERE id = ${owned.attemptID}`;
      await expect(transport(interruptReq(), "/api/session/owned/interrupt")).rejects.toThrow(
        "Stop authority changed before dispatch",
      );
      expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
    }),
  );

  test.each(["lease", "runtime", "turn"] as const)(
    "rejects stale %s at the frame-send boundary",
    (boundary) =>
      withOwnedResource(forwarding, async (scope) => {
        const { sql, owned, turn } = scope;
        if (boundary === "lease")
          await sql`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turn.id}`;
        if (boundary === "runtime")
          await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
        if (boundary === "turn")
          await sql`UPDATE kabiro.change SET session_active_turn_id = NULL WHERE id = ${owned.changeID}`;
        await expect(scope.transport(promptReq(), "/api/session/owned/prompt")).rejects.toThrow(
          "authority changed",
        );
        expect(scope.frames.some((f) => f.type === "http-request")).toBe(false);
      }),
  );
});
