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
import { kabiroProcess } from "../fixtures/kabiro-process";
import { observe, pinnedOpenCode } from "../fixtures/pinned-opencode";

// No fixture may inherit the retained installation's forge token or artifacts.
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
  for (const [key, value] of previousRuntimeConfiguration) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("recorded usage keeps native microsecond operation ordering, inclusive cursor boundaries and unknown attribution", async () => {
  const owned = await candidateReviewFixture();
  let observing = false;
  const client = createOpenCodeClient(async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    expect(request.method).toBe("GET");
    if (path === "/api/info") return Response.json({ version: upstream.openCode.version });
    if (path === "/api/session") return Response.json({ data: [], cursor: {} });
    expect(path).toEndWith("/log");
    const sessionID = path.split("/").at(-2);
    const after = Number(url.searchParams.get("after") ?? 0);
    const entries =
      observing && sessionID === owned.sessionID
        ? [6, 10, 11]
            .filter((sequence) => sequence > after)
            .map((sequence) => ({
              id: `owned-consumption-${sequence}`,
              created: Date.parse("2026-11-20T12:34:56Z"),
              type: "session.usage.recorded",
              durable: { aggregateID: sessionID, seq: sequence, version: 1 },
              data: {
                sessionID,
                source: "title",
                tokens: {
                  input: 7,
                  output: 3,
                  reasoning: 0,
                  cache: { read: 0, write: 0 },
                },
              },
            }))
        : [];
    return new Response(
      [
        ...entries,
        {
          type: "log.synced",
          aggregateID: sessionID,
          seq: observing ? 11 : 5,
        },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(""),
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  });
  try {
    const recorder = createRecordedOpenCodeUsage(owned.database);
    await owned.database.client`UPDATE kabiro.agent_turn
      SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${owned.initial.id}`;
    const review = await owned.activeReview();
    const initialID = `turn:${owned.initial.id}`;
    const nextID = `turn:${review.id}`;
    // Pin precision at the original INSERT. Attribution/timestamp snapshots
    // cannot be rewritten after admission, even in an owned fixture.
    await owned.database.client`INSERT INTO kabiro.usage_operation(
      id,project_id,user_id,purpose,engine,provider,model,created_at,replay_cursors)
      SELECT 'turn:'||id,project_id,created_by,'coding','opencode','openai',authority->>'modelId',
        CASE WHEN id=${owned.initial.id} THEN '2026-11-20T12:34:56.123456Z'::timestamptz
          ELSE '2026-11-20T12:34:56.123457Z'::timestamptz END,
        CASE WHEN id=${owned.initial.id} THEN ${JSON.stringify({ [owned.sessionID]: { sequence: 5, startSequence: 5 } })}::jsonb
          ELSE ${JSON.stringify({ [owned.sessionID]: { sequence: 10, startSequence: 10 } })}::jsonb END
      FROM kabiro.agent_turn WHERE id IN (${owned.initial.id},${review.id})`;
    await recorder.prepare(owned.initial.id, client, owned.sessionID);
    await recorder.prepare(review.id, client, review.sessionID);
    observing = true;
    await recorder.drain(owned.initial.id, client, owned.sessionID, [owned.sessionID]);
    const journal = createUsageJournal(owned.database);
    expect(await journal.cursor(initialID, owned.sessionID)).toBe(10);
    const read = async (opID = initialID) => {
      const [row] = await owned.database.client<
        Array<{
          steps: number;
          input_tokens: string;
          output_tokens: string;
          has_unknown: boolean;
          active_event_ids: Record<string, string>;
        }>
      >`
        SELECT steps,input_tokens::text,output_tokens::text,has_unknown,active_event_ids
        FROM kabiro.usage_operation WHERE id=${opID}`;
      return row;
    };
    expect(await read()).toMatchObject({
      steps: 2,
      input_tokens: "14",
      output_tokens: "6",
    });
    await recorder.drain(owned.initial.id, client, owned.sessionID, [owned.sessionID]);
    expect(await read()).toMatchObject({
      steps: 2,
      input_tokens: "14",
      output_tokens: "6",
    });
    await recorder.drainAttempt(owned.attemptID, client);
    expect(await read()).toMatchObject({
      steps: 2,
      input_tokens: "14",
      output_tokens: "6",
    });
    await recorder.settle(owned.initial.id, "interrupted");
    await recorder.markUnavailable(owned.attemptID);
    const initialAfter = await read(initialID);
    const nextAfter = await read(nextID);
    expect(initialAfter).toEqual({
      steps: 2,
      input_tokens: "14",
      output_tokens: "6",
      has_unknown: true,
      active_event_ids: {},
    });
    expect(nextAfter).toEqual({
      steps: 0,
      input_tokens: "0",
      output_tokens: "0",
      has_unknown: true,
      active_event_ids: {},
    });
    await recorder.markUnavailable(owned.attemptID);
    expect(await read(initialID)).toEqual(initialAfter);
    expect(await read(nextID)).toEqual(nextAfter);
    expect(owned.requests()).toBe(0);
  } finally {
    await owned.dispose();
  }
});

test("pinned native OpenCode durable log exposes fresh per-step consumption and replay", async () => {
  const fixture = await pinnedOpenCode(
    undefined,
    process.env["KABIRO_OPENCODE_SERVER_TEST_BINARY"],
  );
  const owned = await kabiroProcess();
  const database = owned.connect();
  const journal = createUsageJournal(database);
  try {
    await fixture.control("/usage", "POST");
    const id = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
    const promptID = `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`;
    await fixture.client.session.create({
      id,
      location: { directory: "/workspace/project" },
      model: { providerID: "kabiro", id: buildModelID },
    });
    await ensureOpenCodeMessageBoundary(fixture.client, id);
    const operationID = `owned:${crypto.randomUUID()}`;
    await journal.begin({
      id: operationID,
      projectID: null,
      userID: null,
      purpose: "coding",
      engine: "opencode",
      provider: "openai",
      model: buildModelID,
      rate: {
        provider: "openai",
        model: buildModelID,
        source: "contract",
        fetchedAt: new Date().toISOString(),
        tiers: [{ above: 0, input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 }],
      },
    });
    await fixture.client.session.prompt({
      sessionID: id,
      id: promptID,
      text: "Return only a short answer",
      delivery: "queue",
      resume: true,
    });
    await observe(
      () => fixture.control(),
      (value) => value.heldRequests > 0,
    );
    await fixture.control("/release", "POST");
    await observe(
      () => fixture.client.message.list({ sessionID: id, limit: 100 }),
      (value) =>
        value.data.some(
          (message) => message.type === "assistant" && message.time.completed !== undefined,
        ),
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
    const step = events.find((event) => event.type === "session.step.ended");
    expect(step?.data.tokens.cache.read).toBe(30);
    const drain = async (after: number) =>
      drainOpenCodeUsage({
        sessionID: id,
        after,
        log: (cursor) =>
          fixture.client.session.log(
            { sessionID: id, after: cursor, follow: false },
            { signal: AbortSignal.timeout(5000) },
          ),
        record: (entry, sequence) =>
          journal.record(operationID, entry, { sessionID: id, sequence }),
        advance: (sequence) => journal.advance(operationID, id, sequence),
      });
    await drain(0);
    const read = async () => {
      const [row] = await database.client<
        Array<{
          steps: number;
          input_tokens: string;
          output_tokens: string;
          cache_read_tokens: string;
          known_nano_usd: string;
          has_unknown: boolean;
        }>
      >`
        SELECT steps,input_tokens::text,output_tokens::text,cache_read_tokens::text,known_nano_usd::text,has_unknown
        FROM kabiro.usage_operation WHERE id=${operationID}`;
      return row;
    };
    const before = await observe(read, (row) => row?.steps === events.length);
    expect(before).toEqual({
      steps: events.length,
      input_tokens: String(events.length * 70),
      output_tokens: String(events.length * 20),
      cache_read_tokens: String(events.length * 30),
      known_nano_usd: String(events.length * 125000),
      has_unknown: false,
    });
    // Interrupted observer restarts from zero; the same native event must not charge twice.
    await drain(0);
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
    await drain(0);
    await drain(await journal.cursor(operationID, id));
    expect(await read()).toEqual(before);
    expect((await fixture.control()).providerRequests).toBe(events.length);
    // Fresh operations share one native Session but inherit only its watermark.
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
        rate: {
          provider: "openai",
          model: buildModelID,
          source: "contract",
          fetchedAt: new Date().toISOString(),
          tiers: [{ above: 0, input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 }],
        },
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
    const secondDrain = () =>
      drainOpenCodeUsage({
        sessionID: id,
        after: baseline,
        log: (after) =>
          fixture.client.session.log(
            { sessionID: id, after, follow: false },
            { signal: AbortSignal.timeout(5000) },
          ),
        record: (entry, sequence) => journal.record(secondID, entry, { sessionID: id, sequence }),
        advance: (sequence) => journal.advance(secondID, id, sequence),
      });
    await secondDrain();
    await secondDrain();
    expect(await read()).toEqual(before);
    const [second] = await database.client<
      Array<{ steps: number; input_tokens: string }>
    >`SELECT steps,input_tokens::text FROM kabiro.usage_operation WHERE id=${secondID}`;
    expect(second?.steps).toBe((await fixture.control()).providerRequests - calls);
    const fork = await fixture.client.session.fork({
      sessionID: id,
    });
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
    const stepsBeforeCompaction = second?.steps ?? 0;
    await fixture.client.session.compact({ sessionID: id });
    await observe(
      () => fixture.control(),
      (v) => v.providerRequests > beforeCompaction,
    );
    await observe(
      () => fixture.client.session.active(),
      (v) => !Object.hasOwn(v, id),
    );
    await secondDrain();
    const [afterCompaction] = await database.client<
      Array<{ steps: number }>
    >`SELECT steps FROM kabiro.usage_operation WHERE id=${secondID}`;
    expect(afterCompaction?.steps).toBeGreaterThan(stepsBeforeCompaction);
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
    const childSession = child.data[0];
    if (!childSession) throw new Error("Owned native child missing");
    const childID = childSession.id;
    await observe(
      () => fixture.client.session.get({ sessionID: childID }),
      (info) => info.outcome === "succeeded",
    );
    await observe(
      () => fixture.client.session.active(),
      (active) => !Object.hasOwn(active, id),
    );
    const childDrain = () =>
      drainOpenCodeUsage({
        sessionID: childID,
        after: 0,
        log: (after) =>
          fixture.client.session.log(
            { sessionID: childID, after, follow: false },
            { signal: AbortSignal.timeout(5000) },
          ),
        record: (entry, sequence) =>
          journal.record(secondID, entry, { sessionID: childID, sequence }),
        advance: (sequence) => journal.advance(secondID, childID, sequence),
      });
    const readSecond = async () => {
      const [row] = await database.client<
        Array<{ steps: number; input_tokens: string }>
      >`SELECT steps,input_tokens::text FROM kabiro.usage_operation WHERE id=${secondID}`;
      return row;
    };
    const observed = await observe(
      async () => {
        await secondDrain();
        await childDrain();
        return {
          usage: await readSecond(),
          requests: (await fixture.control()).providerRequests,
        };
      },
      // Native compaction aggregates its retry counters into one consumption event.
      (value) => Number(value.usage?.input_tokens ?? 0) === (value.requests - calls) * 70,
      "Native child consumption did not reconcile with actual provider calls",
    );
    const combined = observed.usage;
    expect(Number(combined?.input_tokens ?? 0)).toBe((observed.requests - calls) * 70);
    expect((await fixture.control()).providerRequests - beforeChild).toBeGreaterThanOrEqual(3);
    await childDrain();
    expect(await readSecond()).toEqual(combined);
  } finally {
    await fixture.dispose();
    await database.client.end();
    await owned.dispose();
  }
}, 120_000);

test("native failed steps distinguish local allowance denial from unknown provider usage", async () => {
  const fixture = await pinnedOpenCode();
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  try {
    for (const failure of ["deny", "fail"] as const) {
      await fixture.control(`/${failure}`, "POST");
      const id = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      await fixture.client.session.create({
        id,
        title: "Owned failure proof",
        location: { directory: "/workspace/project" },
        model: { providerID: "kabiro", id: buildModelID },
      });
      await ensureOpenCodeMessageBoundary(fixture.client, id);
      await fixture.client.session.prompt({
        sessionID: id,
        id: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "One short answer",
        delivery: "queue",
        resume: true,
      });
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
      const failureEvent = failed[0];
      if (!failureEvent) throw new Error("Owned native failed step missing");
      const entry = openCodeUsageEntry(failureEvent, id);
      if (failure === "deny") expect(entry).toBeNull();
      else
        expect(entry).toMatchObject({ outcome: "failed", counters: { input: null, output: null } });
    }
    await fixture.control("/clear", "POST");
    await fixture.control("/hold", "POST");
    const id = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
    await fixture.client.session.create({
      id,
      title: "Owned interrupted proof",
      location: { directory: "/workspace/project" },
      model: { providerID: "kabiro", id: buildModelID },
    });
    await ensureOpenCodeMessageBoundary(fixture.client, id);
    await fixture.client.session.prompt({
      sessionID: id,
      id: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
      text: "One short answer",
      delivery: "queue",
      resume: true,
    });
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
    expect(
      entries.every((entry) => Object.values(entry.counters).every((value) => value === null)),
    ).toBe(true);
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
    const read = async () => {
      const [row] = await database.client<
        Array<{
          outcome: string;
          steps: number;
          input_tokens: string;
          has_unknown: boolean;
          active_event_ids: Record<string, string>;
        }>
      >`
        SELECT outcome,steps,input_tokens::text,has_unknown,active_event_ids
        FROM kabiro.usage_operation WHERE id=${`turn:${turnID}`}`;
      return row;
    };
    const interrupted = await read();
    expect(interrupted).toMatchObject({
      outcome: "interrupted",
      input_tokens: "0",
      has_unknown: true,
      active_event_ids: {},
    });
    await createRecordedOpenCodeUsage(database).settle(turnID, "interrupted");
    expect(await read()).toEqual(interrupted);
  } finally {
    await database.client.end({ timeout: 2 });
    await processFixture.dispose();
    await fixture.dispose();
  }
}, 120_000);

test("native Coding journals one retained Session across turns and auxiliary compaction without replay", async () => {
  const native = await pinnedOpenCode();
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  let controller: ReturnType<Awaited<ReturnType<typeof changeFixture>>["controller"]> | undefined;
  try {
    const owned = await changeFixture(undefined, undefined, database);
    // This owned usage fixture has no native package installer. Initialize its
    // own empty guidance just like the default Change fixture; package loading
    // is proved separately by the native Skill cases.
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
      (value) => value.heldCodingRequests === 1,
    );
    const turn = await owned.turn(commandID);
    if (!turn) throw new Error("Owned native turn missing");
    await database.client`INSERT INTO kabiro.installation_setting(key,state,payload,updated_by)
      VALUES('execution_policy','ready',${JSON.stringify({ version: 1, policy: { ...defaultExecutionPolicy(), codingUSD: 0 }, timezone: "UTC", updatedBy: owned.userID, updatedAt: new Date().toISOString() })}::jsonb,${owned.userID})`;
    await native.control("/deny", "POST");
    await native.control("/release", "POST");
    await observe(
      () => owned.turn(commandID),
      (value) => value?.state === "failed",
    );
    const read = async (id = `turn:${turn.id}`) => {
      const [row] = await database.client<
        Array<{
          steps: number;
          input_tokens: string;
          output_tokens: string;
          has_unknown: boolean;
          active_event_ids: Record<string, string>;
        }>
      >`SELECT steps,input_tokens::text,output_tokens::text,has_unknown,active_event_ids FROM kabiro.usage_operation WHERE id=${id}`;
      return row;
    };
    await observe(
      async () =>
        database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`turn:${turn.id}`}`,
      (operations) => Boolean(operations[0]?.["settled_at"]),
      "Controller did not finish settling its native step",
    );
    const before = await read();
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
      (value) => value.heldRequests === 1,
    );
    expect((await native.control()).providerRequests).toBe(calls + 1);
    await native.control("/release", "POST");
    await observe(
      () => owned.turn(followUpID),
      (value) => value?.state === "completed",
    );
    expect(await read()).toEqual(before);
    expect(
      await database.client`SELECT id FROM kabiro.agent_turn WHERE change_id=${owned.changeID}`,
    ).toHaveLength(2);
    const followUp = await owned.turn(followUpID);
    await observe(
      async () =>
        database.client`SELECT settled_at FROM kabiro.usage_operation WHERE id=${`turn:${followUp?.id}`}`,
      (operations) => Boolean(operations[0]?.["settled_at"]),
      "Follow-up native usage did not finish settlement",
    );
    const followUpUsage = await observe(
      () => read(`turn:${followUp?.id}`),
      (row) => (row?.steps ?? 0) > 0,
      "Follow-up native usage did not settle",
    );
    expect(followUpUsage?.steps).toBe(1);
    expect(followUpUsage?.active_event_ids).toEqual({});
    // Native auxiliary consumption can arrive after the turn's terminal outcome.
    const afterResume = (await native.control()).providerRequests;
    await native.client.session.compact({ sessionID: owned.sessionID });
    await observe(
      () => native.control(),
      (value) => value.providerRequests > afterResume,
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
      >`SELECT id,steps,input_tokens::text,has_unknown,active_event_ids FROM kabiro.usage_operation
        WHERE project_id=${owned.projectID} ORDER BY created_at,id`),
    ];
    const beforeDrainSteps = (await consumption()).reduce((sum, row) => sum + row.steps, 0);
    // The pinned engine proves actual replay, auxiliary events and attribution.
    // usage-cleanup.test.ts separately proves this recorder is called before
    // original-UID native Delete through the real Runtime controller.
    await createRecordedOpenCodeUsage(database).drainAttempt(owned.attemptID, native.client);
    const drained = await consumption();
    expect(drained.reduce((sum, row) => sum + row.steps, 0)).toBeGreaterThan(beforeDrainSteps);
    // One exact local 403 denied inference before reaching a paid provider.
    expect(drained.reduce((sum, row) => sum + Number(row.input_tokens), 0)).toBe(
      (nativeCalls - 1) * 70,
    );
    await createRecordedOpenCodeUsage(database).drainAttempt(owned.attemptID, native.client);
    expect(await consumption()).toEqual(drained);
    expect(await read()).toEqual(before);

    // Lost storage must expose incomplete coverage even for a previously settled turn.
    const recorded = createRecordedOpenCodeUsage(database);
    await recorded.markUnavailable(owned.attemptID);
    const unavailable = await consumption();
    expect(unavailable).toHaveLength(2);
    expect(
      unavailable.every((row) => row.has_unknown && Object.keys(row.active_event_ids).length === 0),
    ).toBe(true);
    expect(
      unavailable.map((row) => ({ id: row.id, steps: row.steps, input_tokens: row.input_tokens })),
    ).toEqual(
      drained.map((row) => ({ id: row.id, steps: row.steps, input_tokens: row.input_tokens })),
    );
    await recorded.markUnavailable(owned.attemptID);
    expect(await consumption()).toEqual(unavailable);
  } finally {
    await controller?.shutdown();
    await database.client.end();
    await processFixture.dispose();
    await native.dispose();
  }
}, 120_000);
