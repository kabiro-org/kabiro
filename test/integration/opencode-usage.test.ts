import { afterAll, beforeAll, expect, test } from "bun:test";
import { defaultExecutionPolicy } from "#domain/usage";
import {
  createOpenCodeClient,
  ensureOpenCodeMessageBoundary,
} from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import {
  createUsageJournal,
  drainOpenCodeUsage,
  openCodeUsageEntry,
  type UsageEntry,
} from "../../apps/kabiro/src/platform/usage/journal";
import { createRecordedOpenCodeUsage } from "../../apps/kabiro/src/platform/usage/record-opencode";
import upstream from "../../upstream.json";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import {
  buildModelID,
  fixture as changeFixture,
  disableStarterSkillsIn,
} from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { observe, pinnedOpenCode } from "../fixtures/pinned-opencode";

const runtimeConfiguration = {
  KABIRO_BROWSER_TOOLS_IMAGE: `example.invalid/owned-browser@sha256:${"d".repeat(64)}`,
  KABIRO_FORGEJO_API_URL: "http://127.0.0.1:1/api/v1",
  KABIRO_FORGEJO_TOKEN: "owned-mocked-forge-token",
  KABIRO_FORGEJO_OWNER: "owned-runtime-fixture",
};
const previousRuntimeConfiguration = new Map<string, string | undefined>();
beforeAll(() => {
  for (const [key, value] of Object.entries(runtimeConfiguration)) {
    previousRuntimeConfiguration.set(key, process.env[key]);
    process.env[key] = value;
  }
});
afterAll(() => {
  for (const [key, value] of previousRuntimeConfiguration)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

type Pinned = Awaited<ReturnType<typeof pinnedOpenCode>>;
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function withPinnedDb<T>(
  fn: (ctx: { fixture: Pinned; database: Db }) => Promise<T>,
  binary?: string,
) {
  return withOwnedResource(
    () => pinnedOpenCode(undefined, binary),
    (fixture) =>
      withOwnedResource(kabiroProcess, async (proc) => {
        const database = proc.connect();
        try {
          return await fn({ fixture, database });
        } finally {
          await database.client.end({ timeout: 2 });
        }
      }),
  );
}

const contractRate = () => ({
  provider: "openai",
  model: buildModelID,
  source: "contract" as const,
  fetchedAt: new Date().toISOString(),
  tiers: [{ above: 0, input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 }],
});

async function createAndPrompt(client: Pinned["client"], id: string, text: string, title?: string) {
  await client.session.create({
    id,
    ...(title ? { title } : {}),
    location: { directory: "/workspace/project" },
    model: { providerID: "kabiro", id: buildModelID },
  });
  await ensureOpenCodeMessageBoundary(client, id);
  await client.session.prompt({
    sessionID: id,
    id: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
    text,
    delivery: "queue",
    resume: true,
  });
}

const drainToJournal = (
  client: Pinned["client"],
  journal: ReturnType<typeof createUsageJournal>,
  operationID: string,
  sessionID: string,
  after: number,
) =>
  drainOpenCodeUsage({
    sessionID,
    after,
    log: (cursor) =>
      client.session.log(
        { sessionID, after: cursor, follow: false },
        { signal: AbortSignal.timeout(5000) },
      ),
    record: (entry, sequence) => journal.record(operationID, entry, { sessionID, sequence }),
    advance: (sequence) => journal.advance(operationID, sessionID, sequence),
  });

const readOp = async (db: Db, id: string) =>
  (
    await db.client<
      Array<{
        outcome: string;
        steps: number;
        input_tokens: string;
        output_tokens: string;
        cache_read_tokens: string;
        known_nano_usd: string;
        has_unknown: boolean;
        active_event_ids: Record<string, string>;
      }>
    >`SELECT outcome,steps,input_tokens::text,output_tokens::text,cache_read_tokens::text,known_nano_usd::text,has_unknown,active_event_ids
      FROM kabiro.usage_operation WHERE id=${id}`
  )[0];

test("recorded usage keeps native microsecond operation ordering, inclusive cursor boundaries and unknown attribution", () =>
  withOwnedResource(candidateReviewFixture, async (owned) => {
    let observing = false;
    const client = createOpenCodeClient(async (request) => {
      const url = new URL(request.url);
      expect(request.method).toBe("GET");
      if (url.pathname === "/api/info")
        return Response.json({ version: upstream.openCode.version });
      if (url.pathname === "/api/session") return Response.json({ data: [], cursor: {} });
      expect(url.pathname).toEndWith("/log");
      const sessionID = url.pathname.split("/").at(-2);
      const after = Number(url.searchParams.get("after") ?? 0);
      const entries =
        observing && sessionID === owned.sessionID
          ? [6, 10, 11]
              .filter((seq) => seq > after)
              .map((seq) => ({
                id: `owned-consumption-${seq}`,
                created: Date.parse("2026-11-20T12:34:56Z"),
                type: "session.usage.recorded",
                durable: { aggregateID: sessionID, seq, version: 1 },
                data: {
                  sessionID,
                  source: "title",
                  tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                },
              }))
          : [];
      return new Response(
        [...entries, { type: "log.synced", aggregateID: sessionID, seq: observing ? 11 : 5 }]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const recorder = createRecordedOpenCodeUsage(owned.database);
    await owned.database
      .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${owned.initial.id}`;
    const review = await owned.activeReview();
    const [initialID, nextID] = [`turn:${owned.initial.id}`, `turn:${review.id}`];
    await owned.database.client`INSERT INTO kabiro.usage_operation(
      id,project_id,user_id,purpose,engine,provider,model,created_at,replay_cursors)
      SELECT 'turn:'||id,project_id,created_by,'coding','opencode','openai',authority->>'modelId',
        CASE WHEN id=${owned.initial.id} THEN '2026-11-20T12:34:56.123456Z'::timestamptz ELSE '2026-11-20T12:34:56.123457Z'::timestamptz END,
        CASE WHEN id=${owned.initial.id} THEN ${JSON.stringify({ [owned.sessionID]: { sequence: 5, startSequence: 5 } })}::jsonb
          ELSE ${JSON.stringify({ [owned.sessionID]: { sequence: 10, startSequence: 10 } })}::jsonb END
      FROM kabiro.agent_turn WHERE id IN (${owned.initial.id},${review.id})`;
    await recorder.prepare(owned.initial.id, client, owned.sessionID);
    await recorder.prepare(review.id, client, review.sessionID);
    observing = true;
    await recorder.drain(owned.initial.id, client, owned.sessionID, [owned.sessionID]);
    expect(await createUsageJournal(owned.database).cursor(initialID, owned.sessionID)).toBe(10);
    const expected = { steps: 2, input_tokens: "14", output_tokens: "6" };
    expect(await readOp(owned.database, initialID)).toMatchObject(expected);
    await recorder.drain(owned.initial.id, client, owned.sessionID, [owned.sessionID]);
    expect(await readOp(owned.database, initialID)).toMatchObject(expected);
    await recorder.drainAttempt(owned.attemptID, client);
    expect(await readOp(owned.database, initialID)).toMatchObject(expected);
    await recorder.settle(owned.initial.id, "interrupted");
    await recorder.markUnavailable(owned.attemptID);
    const initialAfter = await readOp(owned.database, initialID);
    const nextAfter = await readOp(owned.database, nextID);
    expect(initialAfter).toMatchObject({ ...expected, has_unknown: true, active_event_ids: {} });
    expect(nextAfter).toMatchObject({
      steps: 0,
      input_tokens: "0",
      output_tokens: "0",
      has_unknown: true,
      active_event_ids: {},
    });
    await recorder.markUnavailable(owned.attemptID);
    expect(await readOp(owned.database, initialID)).toEqual(initialAfter);
    expect(await readOp(owned.database, nextID)).toEqual(nextAfter);
    expect(owned.requests()).toBe(0);
  }));

test(
  "pinned native OpenCode durable log exposes fresh per-step consumption and replay",
  () =>
    withPinnedDb(async ({ fixture, database }) => {
      const journal = createUsageJournal(database);
      await fixture.control("/usage", "POST");
      const id = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      const operationID = `owned:${crypto.randomUUID()}`;
      await journal.begin({
        id: operationID,
        projectID: null,
        userID: null,
        purpose: "coding",
        engine: "opencode",
        provider: "openai",
        model: buildModelID,
        rate: contractRate(),
      });
      await createAndPrompt(fixture.client, id, "Return only a short answer");
      await observe(
        () => fixture.control(),
        (v) => v.heldRequests > 0,
      );
      await fixture.control("/release", "POST");
      await observe(
        () => fixture.client.message.list({ sessionID: id, limit: 100 }),
        (v) => v.data.some((m) => m.type === "assistant" && m.time.completed !== undefined),
      );
      const events = [];
      for await (const event of fixture.client.session.log(
        { sessionID: id, after: 0, follow: false },
        { signal: AbortSignal.timeout(5000) },
      )) {
        if (event.type === "log.synced") break;
        if (event.type === "session.step.ended" || event.type === "session.usage.recorded")
          events.push(event);
      }
      expect(events.length).toBeGreaterThan(0);
      expect(events.find((e) => e.type === "session.step.ended")?.data.tokens.cache.read).toBe(30);
      await drainToJournal(fixture.client, journal, operationID, id, 0);
      const before = await observe(
        () => readOp(database, operationID),
        (row) => row?.steps === events.length,
      );
      expect(before).toMatchObject({
        steps: events.length,
        input_tokens: String(events.length * 70),
        output_tokens: String(events.length * 20),
        cache_read_tokens: String(events.length * 30),
        known_nano_usd: String(events.length * 125000),
        has_unknown: false,
      });

      await drainToJournal(fixture.client, journal, operationID, id, 0);
      await fixture.control("/kill", "POST");
      await fixture.control("/restart", "POST");
      await observe(
        async () => {
          try {
            return (await fixture.client.server.info()).version;
          } catch {
            return undefined;
          }
        },
        (version) => version === upstream.openCode.version,
        "Owned native restart did not become ready",
        45_000,
      );
      await drainToJournal(fixture.client, journal, operationID, id, 0);
      await drainToJournal(
        fixture.client,
        journal,
        operationID,
        id,
        await journal.cursor(operationID, id),
      );
      expect(await readOp(database, operationID)).toEqual(before);
      expect((await fixture.control()).providerRequests).toBe(events.length);

      const secondID = `owned:${crypto.randomUUID()}`;
      const baseline = await journal.cursor(operationID, id);
      await journal.begin(
        {
          id: secondID,
          projectID: null,
          userID: null,
          purpose: "coding",
          engine: "opencode",
          provider: "openai",
          model: buildModelID,
          rate: contractRate(),
        },
        [{ sessionID: id, sequence: baseline }],
      );
      const calls = (await fixture.control()).providerRequests;
      await fixture.client.session.prompt({
        sessionID: id,
        id: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "One more short answer. No tools.",
        delivery: "queue",
        resume: true,
      });
      await observe(
        () => fixture.control(),
        (v) => v.providerRequests > calls,
      );
      await observe(
        () => fixture.client.session.active(),
        (v) => !Object.hasOwn(v, id),
      );
      await drainToJournal(fixture.client, journal, secondID, id, baseline);
      await drainToJournal(fixture.client, journal, secondID, id, baseline);
      expect(await readOp(database, operationID)).toEqual(before);
      const second = await readOp(database, secondID);
      expect(second?.steps).toBe((await fixture.control()).providerRequests - calls);

      const fork = await fixture.client.session.fork({ sessionID: id });
      let inherited = 0;
      await drainOpenCodeUsage({
        sessionID: fork.id,
        after: 0,
        log: (after) =>
          fixture.client.session.log(
            { sessionID: fork.id, after, follow: false },
            { signal: AbortSignal.timeout(5000) },
          ),
        record: async () => {
          inherited++;
        },
        advance: async () => {},
      });
      expect(inherited).toBe(0);

      const beforeCompaction = (await fixture.control()).providerRequests;
      await fixture.client.session.compact({ sessionID: id });
      await observe(
        () => fixture.control(),
        (v) => v.providerRequests > beforeCompaction,
      );
      await observe(
        () => fixture.client.session.active(),
        (v) => !Object.hasOwn(v, id),
      );
      await drainToJournal(fixture.client, journal, secondID, id, baseline);
      expect((await readOp(database, secondID))?.steps).toBeGreaterThan(second?.steps ?? 0);

      await fixture.control("/child", "POST");
      const beforeChild = (await fixture.control()).providerRequests;
      await fixture.client.session.prompt({
        sessionID: id,
        id: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "Run the requested child",
        delivery: "queue",
        resume: true,
      });
      const child = await observe(
        () => fixture.client.session.list({ parentID: id, limit: 100 }),
        (page) => page.data.length > 0,
      );
      const childID = child.data[0]?.id;
      if (!childID) throw new Error("Owned native child missing");
      await observe(
        () => fixture.client.session.get({ sessionID: childID }),
        (info) => info.outcome === "succeeded",
      );
      await observe(
        () => fixture.client.session.active(),
        (active) => !Object.hasOwn(active, id),
      );
      const observed = await observe(
        async () => {
          await drainToJournal(fixture.client, journal, secondID, id, baseline);
          await drainToJournal(fixture.client, journal, secondID, childID, 0);
          return {
            usage: await readOp(database, secondID),
            requests: (await fixture.control()).providerRequests,
          };
        },
        (v) => Number(v.usage?.input_tokens ?? 0) === (v.requests - calls) * 70,
        "Native child consumption did not reconcile with actual provider calls",
      );
      expect(Number(observed.usage?.input_tokens ?? 0)).toBe((observed.requests - calls) * 70);
      expect((await fixture.control()).providerRequests - beforeChild).toBeGreaterThanOrEqual(3);
      await drainToJournal(fixture.client, journal, secondID, childID, 0);
      expect(await readOp(database, secondID)).toEqual(observed.usage);
    }, process.env["KABIRO_OPENCODE_SERVER_TEST_BINARY"]),
  120_000,
);

test(
  "native failed steps distinguish local allowance denial from unknown provider usage",
  () =>
    withPinnedDb(async ({ fixture, database }) => {
      for (const failure of ["deny", "fail"] as const) {
        await fixture.control(`/${failure}`, "POST");
        const id = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
        await createAndPrompt(fixture.client, id, "One short answer", "Owned failure proof");
        await observe(
          () => fixture.client.session.get({ sessionID: id }),
          (s) => s.outcome === "failed",
        );
        const failed = [];
        for await (const event of fixture.client.session.log(
          { sessionID: id, after: 0, follow: false },
          { signal: AbortSignal.timeout(5000) },
        )) {
          if (event.type === "log.synced") break;
          if (event.type === "session.step.failed") failed.push(event);
        }
        expect(failed).toHaveLength(1);
        if (!failed[0]) throw new Error("Owned native failed step missing");
        const entry = openCodeUsageEntry(failed[0], id);
        if (failure === "deny") expect(entry).toBeNull();
        else
          expect(entry).toMatchObject({
            outcome: "failed",
            counters: { input: null, output: null },
          });
      }

      await fixture.control("/clear", "POST");
      await fixture.control("/hold", "POST");
      const id = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      await createAndPrompt(fixture.client, id, "One short answer", "Owned interrupted proof");
      await observe(
        () => fixture.control(),
        (s) => s.heldRequests > 0,
      );
      await fixture.client.session.interrupt({ sessionID: id });
      await observe(
        () => fixture.client.session.get({ sessionID: id }),
        (s) => s.outcome === "interrupted",
      );
      const entries: UsageEntry[] = [];
      await drainOpenCodeUsage({
        sessionID: id,
        after: 0,
        log: (after) =>
          fixture.client.session.log(
            { sessionID: id, after, follow: false },
            { signal: AbortSignal.timeout(5000) },
          ),
        record: async (entry) => {
          entries.push(entry);
        },
        advance: async () => {},
      });
      expect(entries.every((e) => Object.values(e.counters).every((v) => v === null))).toBe(true);
      const turnID = crypto.randomUUID();
      const journal = createUsageJournal(database);
      await journal.begin({
        id: `turn:${turnID}`,
        projectID: null,
        userID: null,
        purpose: "coding",
        engine: "opencode",
        provider: "openai",
        model: buildModelID,
        rate: null,
      });
      for (const entry of entries) await journal.record(`turn:${turnID}`, entry);
      await createRecordedOpenCodeUsage(database).settle(turnID, "interrupted");
      const interrupted = await readOp(database, `turn:${turnID}`);
      expect(interrupted).toMatchObject({
        outcome: "interrupted",
        input_tokens: "0",
        has_unknown: true,
        active_event_ids: {},
      });
      await createRecordedOpenCodeUsage(database).settle(turnID, "interrupted");
      expect(await readOp(database, `turn:${turnID}`)).toEqual(interrupted);
    }),
  120_000,
);

test(
  "native Coding journals one retained Session across turns and auxiliary compaction without replay",
  () =>
    withPinnedDb(async ({ fixture: native, database }) => {
      let controller:
        | ReturnType<Awaited<ReturnType<typeof changeFixture>>["controller"]>
        | undefined;
      try {
        const owned = await changeFixture(undefined, undefined, database);
        await database.client.begin((sql) =>
          disableStarterSkillsIn(sql, owned.userID, owned.projectID, database),
        );
        owned.hub.request = (_attempt, _channel, request, path) =>
          native.transport(request, path ?? new URL(request.url).pathname);
        await native.control("/usage", "POST");
        await native.control("/tool", "POST");
        await native.client.session.create({
          id: owned.sessionID,
          title: "Owned retained Coding",
          location: { directory: "/workspace/project" },
          model: { providerID: "kabiro", id: buildModelID },
        });
        await ensureOpenCodeMessageBoundary(native.client, owned.sessionID);
        controller = owned.controller();
        const commandID = crypto.randomUUID();
        await controller.prompt(
          owned.changeID,
          "Run the controlled tool and answer",
          owned.userID,
          commandID,
        );
        await observe(
          async () => {
            if (!controller) throw new Error("Owned Coding controller unavailable");
            const view = await controller.get(owned.changeID, undefined, false);
            if (view.turn && ["failed", "uncertain", "stopped"].includes(view.turn.state))
              throw new Error(
                view.turn.summary ?? view.lastError ?? "Owned Coding failed before inference",
              );
            return native.control("/release-aux", "POST");
          },
          (v) => v.heldCodingRequests === 1,
        );
        const turn = await owned.turn(commandID);
        if (!turn) throw new Error("Owned native turn missing");
        await database.client`INSERT INTO kabiro.installation_setting(key,state,payload,updated_by)
        VALUES('execution_policy','ready',${JSON.stringify({ version: 1, policy: { ...defaultExecutionPolicy(), spendingUSD: 0 }, timezone: "UTC", updatedBy: owned.userID, updatedAt: new Date().toISOString() })}::jsonb,${owned.userID})`;
        await native.control("/deny", "POST");
        await native.control("/release", "POST");
        await observe(
          () => owned.turn(commandID),
          (v) => v?.state === "failed",
        );
        await observe(
          async () =>
            database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`turn:${turn.id}`}`,
          (ops) => Boolean(ops[0]?.["settled_at"]),
          "Controller did not finish settling its native step",
        );
        const before = await readOp(database, `turn:${turn.id}`);
        expect(before?.steps).toBeGreaterThan(0);
        expect(Number(before?.input_tokens ?? 0)).toBeGreaterThanOrEqual(70);
        expect(Number(before?.output_tokens ?? 0)).toBeGreaterThanOrEqual(20);
        expect(before?.active_event_ids).toEqual({});
        const calls = (await native.control()).providerRequests;
        await expect(
          controller.prompt(owned.changeID, "Continue work", owned.userID, crypto.randomUUID()),
        ).rejects.toMatchObject({ code: "conflict" });
        await database.client`UPDATE kabiro.installation_setting SET payload=jsonb_set(payload,'{policy}',${JSON.stringify(defaultExecutionPolicy())}::jsonb) WHERE key='execution_policy'`;
        await native.control("/clear", "POST");
        await native.control("/hold", "POST");
        expect((await native.control()).providerRequests).toBe(calls);

        const followUpID = crypto.randomUUID();
        await Promise.all([
          controller.prompt(owned.changeID, "Continue retained work", owned.userID, followUpID),
          controller.prompt(owned.changeID, "Continue retained work", owned.userID, followUpID),
        ]);
        await observe(
          () => native.control(),
          (v) => v.heldRequests === 1,
        );
        expect((await native.control()).providerRequests).toBe(calls + 1);
        await native.control("/release", "POST");
        await observe(
          () => owned.turn(followUpID),
          (v) => v?.state === "completed",
        );
        expect(await readOp(database, `turn:${turn.id}`)).toEqual(before);
        expect(
          await database.client`SELECT id FROM kabiro.agent_turn WHERE change_id=${owned.changeID}`,
        ).toHaveLength(2);
        const followUp = await owned.turn(followUpID);
        await observe(
          async () =>
            database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`turn:${followUp?.id}`}`,
          (ops) => Boolean(ops[0]?.["settled_at"]),
          "Follow-up native usage did not finish settlement",
        );
        const followUpUsage = await observe(
          () => readOp(database, `turn:${followUp?.id}`),
          (row) => (row?.steps ?? 0) > 0,
          "Follow-up native usage did not settle",
        );
        expect(followUpUsage?.steps).toBe(1);
        expect(followUpUsage?.active_event_ids).toEqual({});

        const afterResume = (await native.control()).providerRequests;
        await native.client.session.compact({ sessionID: owned.sessionID });
        await observe(
          () => native.control(),
          (v) => v.providerRequests > afterResume,
        );
        await observe(
          async () => {
            const entries: UsageEntry[] = [];
            await drainOpenCodeUsage({
              sessionID: owned.sessionID,
              after: 0,
              log: (after) =>
                native.client.session.log(
                  { sessionID: owned.sessionID, after, follow: false },
                  { signal: AbortSignal.timeout(5000) },
                ),
              record: async (entry) => {
                entries.push(entry);
              },
              advance: async () => {},
            });
            return entries;
          },
          (entries) => entries.some((entry) => entry.source === "compaction"),
        );
        const nativeCalls = (await native.control()).providerRequests;
        const consumption = async () => [
          ...(await database.client<
            Array<{
              id: string;
              steps: number;
              input_tokens: string;
              has_unknown: boolean;
              active_event_ids: Record<string, string>;
            }>
          >`SELECT id,steps,input_tokens::text,has_unknown,active_event_ids FROM kabiro.usage_operation WHERE project_id=${owned.projectID} ORDER BY created_at,id`),
        ];
        const beforeDrainSteps = (await consumption()).reduce((s, r) => s + r.steps, 0);
        const recorded = createRecordedOpenCodeUsage(database);
        await recorded.drainAttempt(owned.attemptID, native.client);
        const drained = await consumption();
        expect(drained.reduce((s, r) => s + r.steps, 0)).toBeGreaterThan(beforeDrainSteps);
        expect(drained.reduce((s, r) => s + Number(r.input_tokens), 0)).toBe(
          (nativeCalls - 1) * 70,
        );
        await recorded.drainAttempt(owned.attemptID, native.client);
        expect(await consumption()).toEqual(drained);
        expect(await readOp(database, `turn:${turn.id}`)).toEqual(before);

        await recorded.markUnavailable(owned.attemptID);
        const unavailable = await consumption();
        expect(unavailable).toHaveLength(2);
        expect(
          unavailable.every((r) => r.has_unknown && Object.keys(r.active_event_ids).length === 0),
        ).toBe(true);
        expect(
          unavailable.map((r) => ({ id: r.id, steps: r.steps, input_tokens: r.input_tokens })),
        ).toEqual(drained.map((r) => ({ id: r.id, steps: r.steps, input_tokens: r.input_tokens })));
        await recorded.markUnavailable(owned.attemptID);
        expect(await consumption()).toEqual(unavailable);
      } finally {
        await controller?.shutdown();
      }
    }),
  120_000,
);
