import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { DatabaseTransaction } from "#db/client";
import { canonicalRequirementContent } from "#requirement-domain/requirement";
import { runtimeBuildBrowserToken, runtimeModelToken } from "#runtime-domain/identity";
import { createBuildBrowserEndpoint } from "../../apps/kabiro/src/agent/browser-endpoint";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createAgentController } from "../../apps/kabiro/src/agent/controller";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import {
  RuntimeHub,
  RuntimeParentOperationError,
  type RuntimeSocketData,
} from "../../apps/kabiro/src/runtime/hub";
import { createBuildBrowserFixture as createBuildBrowserController } from "../fixtures/build-browser";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { factoryProcess } from "../fixtures/factory-process";
import { observe } from "../fixtures/pinned-opencode";

let installation: Awaited<ReturnType<typeof factoryProcess>>;
beforeAll(async () => {
  installation = await factoryProcess();
}, 30_000);
afterAll(async () => {
  await installation.dispose();
}, 30_000);

async function setup() {
  const owned = await fixture(undefined, undefined, installation.connect());
  const admission = createChangeAdmission(owned.database, buildModelID);
  const { turn } = await admission.admit(owned.changeID, owned.userID, {
    kind: "change-prompt",
    commandId: crypto.randomUUID(),
    text: "Inspect the declared App",
  });
  const turns = createAgentTurnStore(owned.database);
  const claimed = await turns.claimPending(turn.id);
  if (!claimed?.ownerToken) throw new Error("Owned browser test lease required");
  const ownerToken = claimed.ownerToken;
  await owned.database.client`UPDATE kabiro.change_agent_turn_intent
    SET runtime_attempt_id = ${owned.attemptID} WHERE turn_id = ${turn.id}`;
  await owned.database.client`UPDATE kabiro.change_agent_session
    SET state = 'starting', active_turn_id = ${turn.id} WHERE change_id = ${owned.changeID}`;
  expect(await turns.beginDispatch(turn.id, ownerToken)).not.toBeNull();
  const frames: Parameters<RuntimeHub["parentOperation"]>[1][] = [];
  owned.hub.parentOperation = async (_attempt, payload, beforeSend) => {
    let sent = !beforeSend;
    await beforeSend?.(() => {
      sent = true;
      frames.push(payload);
    });
    if (!beforeSend) frames.push(payload);
    if (!sent) throw new Error("Browser frame was not admitted");
    const data = JSON.parse(String(payload["data"])) as { sessionId: string; expiresAt: string };
    const [intent] = await owned.database.client<Array<{ state: string }>>`
      SELECT state FROM kabiro.build_browser_session WHERE id = ${data.sessionId}`;
    expect(intent).toBeDefined();
    if (payload.action === "browser-close") {
      expect(intent?.state).toBe("closing");
      return {};
    }
    expect(Date.parse(data.expiresAt) - Date.now()).toBeGreaterThan(1_000);
    expect(Date.parse(data.expiresAt) - Date.now()).toBeLessThanOrEqual(25_000);
    expect(payload["generation"]).toBe(1);
    expect(payload["runtimeAttemptId"]).toBe(owned.attemptID);
    return {
      data: JSON.stringify({
        content: [{ type: "text", text: "Declared App inspection" }],
        structuredContent: {
          sessionId: data.sessionId,
          turnId: turn.id,
          runtimeAttemptId: owned.attemptID,
          generation: 1,
          app: "app",
          headCommit: "a".repeat(40),
          workingTreeModified: false,
          observedAt: new Date().toISOString(),
        },
      }),
    };
  };
  const browser = createBuildBrowserController(
    owned.database,
    owned.hub,
    "owned-browser-fixture-secret",
  );
  const grant = await browser.prepare(turn.id, ownerToken);
  const authorization = `Bearer ${grant.bearer}`;
  const authorized = await browser.authorize(grant.sessionID, authorization);
  if (!authorized) throw new Error("Owned browser grant unavailable");
  return {
    owned,
    turn,
    ownerToken,
    browser,
    grant,
    authorization,
    authorized,
    frames,
    endpoint: createBuildBrowserEndpoint(browser),
    async dispose() {
      await browser.closeTurn(turn.id);
      await owned.dispose();
    },
  };
}

test("native browser MCP uses the bound Actor TLS origin, not the chart's private backchannel", async () => {
  const previous = process.env["KABIRO_INTERNAL_URL"];
  process.env["KABIRO_INTERNAL_URL"] = "http://factory-internal.release.svc:3000";
  let scope: Awaited<ReturnType<typeof setup>> | undefined;
  try {
    scope = await setup();
    expect(scope.grant.runtimeEndpoint).toBe(
      `https://owned-build.factory.invalid/internal/build-browser/${scope.owned.attemptID}/${scope.turn.id}`,
    );
    expect(scope.frames).toHaveLength(0);
  } finally {
    await scope?.dispose();
    if (previous === undefined) delete process.env["KABIRO_INTERNAL_URL"];
    else process.env["KABIRO_INTERNAL_URL"] = previous;
  }
});

test("browser create intent is immutable, deterministic and persisted before exact dispatch", async () => {
  const scope = await setup();
  try {
    const { browser, turn, ownerToken, owned, authorized } = scope;
    expect(await browser.prepare(turn.id, ownerToken)).toEqual(scope.grant);
    expect(scope.frames).toHaveLength(0);
    await expect(
      owned.database.client`UPDATE kabiro.build_browser_session SET owner_id = ${"f".repeat(64)}
      WHERE id = ${scope.grant.sessionID}`.execute(),
    ).rejects.toThrow("immutable");
    await expect(
      owned.database.client`UPDATE kabiro.build_browser_session SET generation = 2
      WHERE id = ${scope.grant.sessionID}`.execute(),
    ).rejects.toThrow("immutable");
    const result = await browser.call(
      authorized.session,
      ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      1,
    );
    expect(result.content[0]).toEqual({ type: "text", text: "Declared App inspection" });
    await browser.reconcileCleanup();
    expect(scope.frames).toHaveLength(1);
    const [state] = await owned.database.client<Array<{ state: string; confirmed: boolean }>>`
      SELECT state, create_confirmed_at IS NOT NULL AS confirmed
      FROM kabiro.build_browser_session WHERE id = ${scope.grant.sessionID}`;
    expect(state).toEqual({ state: "active", confirmed: true });
    await browser.closeTurn(turn.id);
    expect(await browser.authorize(scope.grant.sessionID, scope.authorization)).toBeNull();
    await expect(browser.prepare(turn.id, ownerToken)).rejects.toMatchObject({ code: "conflict" });
    await expect(
      owned.database.client`UPDATE kabiro.build_browser_session SET outcome_summary = 'changed'
      WHERE id = ${scope.grant.sessionID}`.execute(),
    ).rejects.toThrow("immutable");
  } finally {
    await scope.dispose();
  }
});

test("independent review browser intent rolls back and recording retains exact native timestamp and commit", async () => {
  const owned = await candidateReviewFixture(undefined, installation.connect());
  let browser: ReturnType<typeof createBuildBrowserController> | undefined;
  let turnID: string | undefined;
  const startedAt = "2026-11-20T12:34:56.123456Z";
  const effects: string[] = [];
  try {
    const turn = await owned.activeReview();
    turnID = turn.id;
    const database = {
      ...owned.database,
      client: new Proxy(owned.database.client, {
        get(target, property, receiver) {
          if (property === "begin")
            return (callback: (sql: DatabaseTransaction) => Promise<unknown>) =>
              target.begin(async (sql) => {
                await callback(sql);
                throw new Error("Owned browser admission rollback");
              });
          return Reflect.get(target, property, receiver);
        },
      }),
    };
    owned.hub.parentOperation = async (_attempt, payload, beforeSend) => {
      await beforeSend?.(() => {});
      effects.push(payload.action);
      if (payload.action === "browser-close") return {};
      const data = JSON.parse(String(payload["data"])) as { sessionId: string };
      if (payload.action === "browser-recording-start") {
        const [intent] = await owned.database.client<
          { state: string; commit: string; review: string }[]
        >`
          SELECT state,commit_sha AS commit,review_id AS review FROM kabiro.review_media WHERE id=${data.sessionId}`;
        expect(intent).toEqual({ state: "intended", commit: owned.commit, review: owned.reviewID });
        return { data: JSON.stringify({ startedAt }) };
      }
      return {
        data: JSON.stringify({
          content: [{ type: "text", text: "Owned independent review observation" }],
          structuredContent: {
            sessionId: data.sessionId,
            turnId: turn.id,
            runtimeAttemptId: owned.attemptID,
            generation: 1,
            app: "app",
            headCommit: owned.commit,
            workingTreeModified: false,
            observedAt: new Date().toISOString(),
          },
        }),
      };
    };
    await expect(
      createBuildBrowserController(database, owned.hub, "owned-recording").prepare(
        turn.id,
        turn.ownerToken,
      ),
    ).rejects.toThrow("Owned browser admission rollback");
    expect(
      await owned.database
        .client`SELECT id FROM kabiro.build_browser_session WHERE turn_id=${turn.id}`,
    ).toHaveLength(0);
    expect(effects).toHaveLength(0);
    browser = createBuildBrowserController(owned.database, owned.hub, "owned-recording");
    const grant = await browser.prepare(turn.id, turn.ownerToken);
    const authorized = await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
    if (!authorized) throw new Error("Owned review browser grant unavailable");
    await browser.call(
      authorized.session,
      turn.ownerToken,
      {
        name: "browser_open",
        arguments: { app: "app" },
      },
      1,
    );
    const read = () => owned.database.client<{ state: string; started: string }[]>`
      SELECT state,created_at::text AS started FROM kabiro.review_media WHERE id=${grant.sessionID}`;
    expect([...(await read())]).toEqual([
      { state: "recording", started: "2026-11-20 12:34:56.123456+00" },
    ]);
    await browser.call(
      authorized.session,
      turn.ownerToken,
      {
        name: "browser_open",
        arguments: { app: "app" },
      },
      2,
    );
    expect([...(await read())]).toEqual([
      { state: "recording", started: "2026-11-20 12:34:56.123456+00" },
    ]);
    expect(effects.filter((action) => action === "browser-recording-start")).toHaveLength(1);
  } finally {
    if (browser && turnID) await browser.closeTurn(turnID);
    await owned.dispose();
  }
});

test("runtime browser capability cannot use another turn, generation, Project or relay authority", async () => {
  const scope = await setup();
  const secret = "owned-browser-fixture-secret";
  const token = `Bearer ${runtimeBuildBrowserToken(secret, scope.owned.attemptID, 1)}`;
  try {
    for (const purpose of ["browser", "facade"] as const) {
      expect(
        await scope.browser.authorizeRuntime(scope.owned.attemptID, scope.turn.id, token, purpose),
      ).not.toBeNull();
      expect(
        await scope.browser.authorizeRuntime(
          scope.owned.attemptID,
          crypto.randomUUID(),
          token,
          purpose,
        ),
      ).toBeNull();
      expect(
        await scope.browser.authorizeRuntime(crypto.randomUUID(), scope.turn.id, token, purpose),
      ).toBeNull();
      expect(
        await scope.browser.authorizeRuntime(
          scope.owned.attemptID,
          scope.turn.id,
          `Bearer ${runtimeBuildBrowserToken(secret, scope.owned.attemptID, 2)}`,
          purpose,
        ),
      ).toBeNull();
      expect(
        await scope.browser.authorizeRuntime(
          scope.owned.attemptID,
          scope.turn.id,
          `Bearer ${runtimeModelToken(secret, scope.owned.attemptID, 1)}`,
          purpose,
        ),
      ).toBeNull();
    }
    await scope.owned.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id = ${scope.owned.projectID} AND user_id = ${scope.owned.userID}`;
    for (const purpose of ["browser", "facade"] as const)
      expect(
        await scope.browser.authorizeRuntime(scope.owned.attemptID, scope.turn.id, token, purpose),
      ).toBeNull();
    expect(scope.frames).toHaveLength(0);
  } finally {
    await scope.dispose();
  }
});

test("one browser_open waits for confirmed cold preparation without another model turn", async () => {
  const scope = await setup();
  const prepare = scope.browser.native.prepare;
  let preparations = 0;
  try {
    scope.browser.native.prepare = async (...args) => {
      preparations++;
      await Bun.sleep(50);
      expect(scope.frames).toHaveLength(0);
      await prepare(...args);
    };
    const result = await scope.browser.call(
      scope.authorized.session,
      scope.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      "cold-open",
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.turnId).toBe(scope.turn.id);
    expect(preparations).toBe(1);
    expect(scope.frames.map(({ action }) => action)).toEqual(["browser-call"]);
    expect(
      await scope.browser.authorize(scope.grant.sessionID, scope.authorization),
    ).not.toBeNull();
    const [state] = await scope.owned.database.client<Array<{ state: string }>>`
      SELECT state FROM kabiro.build_browser_session WHERE id=${scope.grant.sessionID}`;
    expect(state?.state).toBe("active");
  } finally {
    await scope.dispose();
  }
});

test.each(["stopped", "stopping", "cleanup-failed"] as const)(
  "Parent state never confirms independent browser cleanup: %s",
  async (state) => {
    const scope = await setup();
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    let cleanupRequests = 0;
    try {
      await scope.browser.call(
        scope.authorized.session,
        scope.ownerToken,
        { name: "browser_open", arguments: { app: "app" } },
        "first-open",
      );
      scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        if (payload.action === "browser-close") {
          cleanupRequests++;
          throw new Error("Owned browser cleanup acknowledgement unavailable");
        }
        return forward(attempt, payload, beforeSend);
      };
      await scope.browser.closeTurn(scope.turn.id);
      expect(cleanupRequests).toBe(1);
      await scope.owned.database.client`UPDATE kabiro.runtime_attempt
        SET state=${state}
        WHERE id=${scope.owned.attemptID}`;
      await scope.browser.reconcileCleanup();
      const [browser] = await scope.owned.database.client<
        { state: string; confirmed: boolean }[]
      >`SELECT state,cleanup_confirmed_at IS NOT NULL AS confirmed
        FROM kabiro.build_browser_session WHERE id=${scope.grant.sessionID}`;
      expect(browser).toEqual({ state: "closing", confirmed: false });
      expect(cleanupRequests).toBe(2);
      expect(scope.frames.filter((frame) => frame.action === "browser-call")).toHaveLength(1);
    } finally {
      scope.owned.hub.parentOperation = forward;
      await scope.dispose();
    }
  },
);

test.each([
  { lostCleanup: false, disconnected: false, timedOut: false },
  { lostCleanup: true, disconnected: false, timedOut: false },
  { lostCleanup: false, disconnected: true, timedOut: false },
  { lostCleanup: true, disconnected: true, timedOut: false },
  { lostCleanup: false, disconnected: false, timedOut: true },
  { lostCleanup: true, disconnected: false, timedOut: true },
])(
  "a still-authorized Build can explicitly reopen only after confirmed browser cleanup: %j",
  async ({ lostCleanup, disconnected, timedOut }) => {
    const scope = await setup();
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    try {
      await scope.browser.call(
        scope.authorized.session,
        scope.ownerToken,
        { name: "browser_open", arguments: { app: "app" } },
        "first-open",
      );
      scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        if ((disconnected || timedOut) && payload.action === "browser-call") {
          await forward(attempt, payload, beforeSend);
          if (timedOut)
            throw new RuntimeParentOperationError(
              "browser-call",
              "browser tool exceeded its execution authority or deadline",
            );
          throw new Error("Runtime channel disconnected");
        }
        if (payload.action === "browser-renew")
          throw new RuntimeParentOperationError(
            "browser-renew",
            "browser session is no longer active",
          );
        if (lostCleanup && payload.action === "browser-close")
          throw new Error("Cleanup acknowledgement unavailable");
        return forward(attempt, payload, beforeSend);
      };
      if (disconnected || timedOut)
        await expect(
          scope.browser.call(
            scope.authorized.session,
            scope.ownerToken,
            timedOut
              ? { name: "browser_screenshot", arguments: {} }
              : { name: "browser_click", arguments: { uid: "1_2" } },
            "lost-browser-call",
          ),
        ).rejects.toMatchObject({ code: "conflict" });
      else await scope.browser.renewTurn(scope.turn.id, scope.ownerToken);
      scope.owned.hub.parentOperation = forward;
      expect(
        await scope.browser.authorizeRuntime(
          scope.owned.attemptID,
          scope.turn.id,
          `Bearer ${runtimeBuildBrowserToken("owned-browser-fixture-secret", scope.owned.attemptID, 1)}`,
          "facade",
        ),
      ).not.toBeNull();
      const openFresh = () =>
        scope.endpoint(
          new Request("http://kabiro.test/internal/browser", {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtimeBuildBrowserToken("owned-browser-fixture-secret", scope.owned.attemptID, 1)}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: "explicit-reopen",
              method: "tools/call",
              params: { name: "browser_open", arguments: { app: "app" } },
            }),
          }),
          { attemptID: scope.owned.attemptID, turnID: scope.turn.id },
        );
      let response = await openFresh();
      if (lostCleanup) {
        expect(response.status).toBe(403);
        const calls = scope.frames.filter((frame) => frame.action === "browser-call").length;
        expect(calls).toBe(disconnected || timedOut ? 2 : 1);
        await Promise.all([scope.browser.reconcileCleanup(), scope.browser.reconcileCleanup()]);
        expect(scope.frames.filter((frame) => frame.action === "browser-call")).toHaveLength(calls);
        expect(scope.frames.filter((frame) => frame.action === "browser-close")).toHaveLength(1);
        response = await openFresh();
      }
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.result.isError).not.toBe(true);
      expect(result.result.structuredContent.sessionId).not.toBe(scope.grant.sessionID);
      expect(
        scope.frames.filter(
          (frame) =>
            frame.action === "browser-call" &&
            JSON.parse(String(frame["data"])).call.name === "browser_click",
        ),
      ).toHaveLength(disconnected ? 1 : 0);
      const ordinals = await scope.owned.database.client<Array<{ ordinal: number; state: string }>>`
        SELECT ordinal,state FROM kabiro.build_browser_session
        WHERE turn_id=${scope.turn.id} ORDER BY ordinal`;
      expect([...ordinals]).toEqual([
        { ordinal: 1, state: "closed" },
        { ordinal: 2, state: "active" },
      ]);
      await expect(
        scope.owned.database.client`
        UPDATE kabiro.build_browser_session SET ordinal=9
        WHERE id=${result.result.structuredContent.sessionId}`.execute(),
      ).rejects.toThrow("immutable");
      expect(await scope.browser.authorize(scope.grant.sessionID, scope.authorization)).toBeNull();
      const authorization = await scope.browser.authorizeRuntime(
        scope.owned.attemptID,
        scope.turn.id,
        `Bearer ${runtimeBuildBrowserToken("owned-browser-fixture-secret", scope.owned.attemptID, 1)}`,
      );
      if (!authorization) throw new Error("New inspection unavailable");
      await expect(
        scope.owned.database.client`
          UPDATE kabiro.build_browser_session SET reopen_allowed=true
          WHERE id=${authorization.session.id}`.execute(),
      ).rejects.toThrow("immutable");
      await expect(
        scope.browser.call(
          authorization.session,
          scope.ownerToken,
          { name: "browser_open", arguments: { app: "app" } },
          "first-open",
        ),
      ).rejects.toThrow("already dispatched");
      await expect(
        scope.browser.call(
          authorization.session,
          scope.ownerToken,
          { name: "browser_click", arguments: { uid: "1_2" } },
          "premature-click",
        ),
      ).rejects.toThrow("fresh browser_snapshot");
      await scope.browser.call(
        authorization.session,
        scope.ownerToken,
        { name: "browser_snapshot", arguments: {} },
        "fresh-snapshot",
      );
      await createChangeAgentStop(scope.owned.database, scope.owned.hub).persist(
        scope.owned.changeID,
      );
      expect(
        await scope.browser.authorizeRuntime(
          scope.owned.attemptID,
          scope.turn.id,
          `Bearer ${runtimeBuildBrowserToken("owned-browser-fixture-secret", scope.owned.attemptID, 1)}`,
        ),
      ).toBeNull();
    } finally {
      scope.owned.hub.parentOperation = forward;
      await scope.dispose();
    }
  },
);

test("Connector error text cannot impersonate confirmed control-channel loss", async () => {
  const scope = await setup();
  const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
  try {
    scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
      await forward(attempt, payload, beforeSend);
      if (payload.action === "browser-call")
        throw new RuntimeParentOperationError("browser-call", "Runtime channel disconnected");
      return {};
    };
    await expect(
      scope.browser.call(
        scope.authorized.session,
        scope.ownerToken,
        { name: "browser_open", arguments: { app: "app" } },
        "untrusted-disconnect-text",
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    const [session] = await scope.owned.database.client<
      Array<{ state: string; allowed: boolean }>
    >`SELECT state,reopen_allowed AS allowed FROM kabiro.build_browser_session WHERE id=${scope.grant.sessionID}`;
    expect(session).toEqual({ state: "closed", allowed: false });
  } finally {
    scope.owned.hub.parentOperation = forward;
    await scope.dispose();
  }
});

test("the 128-call bound spans explicitly reopened browser sessions", async () => {
  const scope = await setup();
  const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
  try {
    const turns = createAgentTurnStore(scope.owned.database);
    for (let index = 0; index < 126; index++) {
      if (index % 16 === 0) expect(await turns.renew(scope.turn.id, scope.ownerToken)).toBe(true);
      await scope.browser.call(
        scope.authorized.session,
        scope.ownerToken,
        {
          name: index === 0 ? "browser_open" : "browser_snapshot",
          arguments: index === 0 ? { app: "app" } : {},
        },
        `first-${index}`,
      );
    }
    scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
      if (payload.action === "browser-renew")
        throw new RuntimeParentOperationError(
          "browser-renew",
          "browser session is no longer active",
        );
      return forward(attempt, payload, beforeSend);
    };
    await scope.browser.renewTurn(scope.turn.id, scope.ownerToken);
    scope.owned.hub.parentOperation = forward;
    const current = await scope.browser.authorizeRuntime(
      scope.owned.attemptID,
      scope.turn.id,
      `Bearer ${runtimeBuildBrowserToken("owned-browser-fixture-secret", scope.owned.attemptID, 1)}`,
    );
    if (!current) throw new Error("Current native authority unavailable");
    await scope.browser.call(
      current.session,
      scope.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      "reopen-127",
    );
    const opened = await scope.browser.authorizeRuntime(
      scope.owned.attemptID,
      scope.turn.id,
      `Bearer ${runtimeBuildBrowserToken("owned-browser-fixture-secret", scope.owned.attemptID, 1)}`,
    );
    if (!opened) throw new Error("Fresh inspection unavailable");
    await scope.browser.call(
      opened.session,
      scope.ownerToken,
      { name: "browser_snapshot", arguments: {} },
      "snapshot-128",
    );
    await expect(
      scope.browser.call(
        opened.session,
        scope.ownerToken,
        { name: "browser_snapshot", arguments: {} },
        "over-limit",
      ),
    ).rejects.toThrow("128 browser-call limit");
    expect(scope.frames.filter((frame) => frame.action === "browser-call")).toHaveLength(128);
  } finally {
    scope.owned.hub.parentOperation = forward;
    await scope.dispose();
  }
}, 60_000);

test("the current Build renews intended browser authority before its first observation", async () => {
  const scope = await setup();
  try {
    await scope.browser.renewTurn(scope.turn.id, scope.ownerToken);
    expect(scope.frames.map(({ action }) => action)).toEqual(["browser-renew"]);
    const [state] = await scope.owned.database.client<Array<{ state: string; confirmed: boolean }>>`
      SELECT state, create_confirmed_at IS NOT NULL AS confirmed FROM kabiro.build_browser_session
      WHERE id = ${scope.grant.sessionID}`;
    expect(state).toEqual({ state: "intended", confirmed: false });
    expect(
      await scope.browser.authorize(scope.grant.sessionID, scope.authorization),
    ).not.toBeNull();
  } finally {
    await scope.dispose();
  }
});

test("a missing renewal acknowledgement cannot occupy the full browser lease", async () => {
  const hub = new RuntimeHub(async () => {});
  const attemptID = crypto.randomUUID();
  const renewID = crypto.randomUUID();
  const callID = crypto.randomUUID();
  const socket = {
    data: { kind: "connector", role: "parent", attemptID, generation: 1 },
    send: (raw: string) => raw.length,
    close: () => {},
  } as unknown as ServerWebSocket<RuntimeSocketData>;
  hub.open(socket);
  let callSettled = false;
  const renew = hub
    .parentOperation(attemptID, {
      operationId: renewID,
      action: "browser-renew",
    })
    .then(
      () => "acknowledged",
      (cause: Error) => cause.message,
    );
  const call = hub
    .parentOperation(attemptID, {
      operationId: callID,
      action: "browser-call",
    })
    .then(
      () => {
        callSettled = true;
      },
      () => {
        callSettled = true;
      },
    );
  try {
    const outcome = await Promise.race([
      renew,
      new Promise<string>((resolve) => setTimeout(() => resolve("renewal still waiting"), 6_500)),
    ]);
    expect(outcome).toBe("Runtime parent operation timed out");
    expect(callSettled).toBe(false);
  } finally {
    for (const [operationId, action] of [
      [renewID, "browser-renew"],
      [callID, "browser-call"],
    ])
      hub.message(socket, JSON.stringify({ type: "operation-response", operationId, action }));
    await Promise.all([renew, call]);
    hub.close(socket);
  }
}, 15_000);

test.each([
  "Runtime parent operation timed out",
  "Runtime parent is not ready",
  "Runtime parent connection changed before dispatch",
  "Runtime parent operation could not be sent",
  "Runtime channel disconnected",
])("a transient renewal loss retains only the current live scope: %s", async (failure) => {
  const scope = await setup();
  const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
  try {
    scope.owned.hub.parentOperation = async (_attempt, payload, beforeSend) => {
      if (payload.action === "browser-renew") {
        await beforeSend?.(() => scope.frames.push(payload));
        throw new Error(failure);
      }
      return forward(_attempt, payload, beforeSend);
    };
    await scope.browser.renewTurn(scope.turn.id, scope.ownerToken);
    expect(
      await scope.browser.authorize(scope.grant.sessionID, scope.authorization),
    ).not.toBeNull();
    expect(scope.frames.map(({ action }) => action)).not.toContain("browser-close");
    scope.owned.hub.parentOperation = forward;
    await scope.browser.renewTurn(scope.turn.id, scope.ownerToken);
    expect(scope.frames.map(({ action }) => action)).toEqual(["browser-renew", "browser-renew"]);
    await createChangeAgentStop(scope.owned.database, scope.owned.hub).persist(
      scope.owned.changeID,
    );
    await scope.browser.renewTurn(scope.turn.id, scope.ownerToken);
    expect(await scope.browser.authorize(scope.grant.sessionID, scope.authorization)).toBeNull();
  } finally {
    await scope.dispose();
  }
});

test.each([
  { failure: "browser execution authority ended", lostCleanup: false },
  { failure: "browser execution authority ended", lostCleanup: true },
  { failure: "browser session is no longer active", lostCleanup: true },
  { failure: "browser renewal does not own this execution", lostCleanup: false },
  { failure: "Runtime parent operation timed out", lostCleanup: false },
  { failure: "owned-secret-do-not-publish", lostCleanup: false },
])(
  "confirmed renewal failure closes without exposing unsafe details: %j",
  async ({ failure, lostCleanup }) => {
    const scope = await setup();
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    try {
      scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        if (payload.action === "browser-renew") {
          await beforeSend?.(() => scope.frames.push(payload));
          throw new RuntimeParentOperationError("browser-renew", failure);
        }
        if (lostCleanup && payload.action === "browser-close")
          throw new Error("owned-secret-do-not-publish");
        return forward(attempt, payload, beforeSend);
      };
      await scope.browser.renewTurn(scope.turn.id, scope.ownerToken);
      expect(await scope.browser.authorize(scope.grant.sessionID, scope.authorization)).toBeNull();
      const read = async () => {
        const [row] = await scope.owned.database.client<
          Array<{ state: string; summary: string | null; cleaned: boolean }>
        >`SELECT state,outcome_summary AS summary,cleanup_confirmed_at IS NOT NULL AS cleaned
          FROM kabiro.build_browser_session WHERE id=${scope.grant.sessionID}`;
        return row;
      };
      const safeSummary = [
        "browser execution authority ended",
        "browser session is no longer active",
        "browser renewal does not own this execution",
      ].includes(failure)
        ? `Inspection ended: ${failure}`
        : "Original native Browser Actor and template deletion confirmed";
      expect((await read())?.summary).toBe(safeSummary);
      const nativeRecovery = await scope.browser.authorizeRuntime(
        scope.owned.attemptID,
        scope.turn.id,
        `Bearer ${runtimeBuildBrowserToken("owned-browser-fixture-secret", scope.owned.attemptID, 1)}`,
      );
      expect(Boolean(nativeRecovery)).toBe(
        !lostCleanup &&
          ["browser execution authority ended", "browser session is no longer active"].includes(
            failure,
          ),
      );
      scope.owned.hub.parentOperation = forward;
      await scope.browser.closeTurn(scope.turn.id);
      expect(await read()).toEqual({
        state: "closed",
        summary: safeSummary,
        cleaned: true,
      });
    } finally {
      await scope.dispose();
    }
  },
);

test.each(["Stop", "caller disconnect", "lost response"] as const)(
  "native browser tools cannot replay after %s",
  async (boundary) => {
    const scope = await setup();
    const abort = new AbortController();
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    let calls = 0;
    try {
      scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        if (payload.action !== "browser-call") return forward(attempt, payload, beforeSend);
        await beforeSend?.(() => {
          calls++;
          scope.frames.push(payload);
        });
        if (boundary === "lost response") throw new Error("Owned response was lost");
        if (boundary === "caller disconnect") abort.abort();
        else {
          await createChangeAgentStop(scope.owned.database, scope.owned.hub).persist(
            scope.owned.changeID,
          );
        }
        throw new Error("Owned browser response unavailable");
      };
      await expect(
        scope.browser.call(
          scope.authorized.session,
          scope.ownerToken,
          { name: "browser_open", arguments: { app: "app" } },
          `cold-${boundary}`,
          abort.signal,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(calls).toBe(1);
      const [session] = await scope.owned.database.client<Array<{ state: string }>>`
        SELECT state FROM kabiro.build_browser_session WHERE id=${scope.grant.sessionID}`;
      expect(session?.state).toBe("closed");
    } finally {
      await scope.dispose();
    }
  },
);

test("a confirmed element interaction failure requires a fresh snapshot, not a new Build", async () => {
  const scope = await setup();
  const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
  const fill = { name: "browser_fill", arguments: { uid: "2_0", value: "Owned fixture" } };
  try {
    await scope.browser.call(
      scope.authorized.session,
      scope.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      "open",
    );
    const active = await scope.browser.authorize(scope.grant.sessionID, scope.authorization);
    if (!active) throw new Error("Active fixture browser missing");
    let failFill = true;
    scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
      const output = await forward(attempt, payload, beforeSend);
      if (failFill && payload.action === "browser-call") {
        failFill = false;
        return {
          data: JSON.stringify({
            isError: true,
            content: [{ type: "text", text: "Element did not become interactive." }],
          }),
        };
      }
      return output;
    };
    expect(
      (await scope.browser.call(active.session, scope.ownerToken, fill, "failed-fill")).isError,
    ).toBe(true);
    expect(
      await scope.browser.authorize(scope.grant.sessionID, scope.authorization),
    ).not.toBeNull();
    await expect(
      scope.browser.call(active.session, scope.ownerToken, fill, "blocked-repeat"),
    ).rejects.toThrow("fresh browser_snapshot");
    expect(scope.frames.map(({ action }) => action)).toEqual(["browser-call", "browser-call"]);
    await scope.browser.call(
      active.session,
      scope.ownerToken,
      { name: "browser_http_observations", arguments: {} },
      "read-response-attributes",
    );
    await expect(
      scope.browser.call(active.session, scope.ownerToken, fill, "still-blocked-repeat"),
    ).rejects.toThrow("fresh browser_snapshot");
    await scope.browser.call(
      active.session,
      scope.ownerToken,
      { name: "browser_snapshot", arguments: {} },
      "observe",
    );
    await scope.browser.call(active.session, scope.ownerToken, fill, "new-action");
    expect(scope.frames.map(({ action }) => action)).toEqual([
      "browser-call",
      "browser-call",
      "browser-call",
      "browser-call",
      "browser-call",
    ]);
  } finally {
    await scope.dispose();
  }
});

test.each(["missing", "session", "turn", "runtime", "generation", "commit"] as const)(
  "browser rejects %s observation provenance and closes the exact session",
  async (boundary) => {
    const scope = await setup();
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    try {
      scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        const output = await forward(attempt, payload, beforeSend);
        if (payload.action !== "browser-call") return output;
        const result = JSON.parse(output.data ?? "") as {
          structuredContent?: Record<string, unknown>;
        };
        if (boundary === "missing") delete result.structuredContent;
        else {
          const key = {
            session: "sessionId",
            turn: "turnId",
            runtime: "runtimeAttemptId",
            generation: "generation",
            commit: "headCommit",
          }[boundary];
          if (!result.structuredContent) throw new Error("Fixture provenance required");
          result.structuredContent[key] =
            boundary === "generation"
              ? 2
              : boundary === "commit"
                ? "not-a-commit"
                : crypto.randomUUID();
        }
        return { ...output, data: JSON.stringify(result) };
      };
      await expect(
        scope.browser.call(
          scope.authorized.session,
          scope.ownerToken,
          { name: "browser_open", arguments: { app: "app" } },
          1,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(scope.frames.map(({ action }) => action)).toEqual(["browser-call", "browser-close"]);
      const [session] = await scope.owned.database.client<
        Array<{
          state: string;
          context: unknown;
          confirmed: boolean;
        }>
      >`SELECT state, inspection_context AS context, create_confirmed_at IS NOT NULL AS confirmed
        FROM kabiro.build_browser_session WHERE id = ${scope.grant.sessionID}`;
      expect(session).toEqual({ state: "closed", context: null, confirmed: false });
    } finally {
      await scope.dispose();
    }
  },
);

test("compact exact checkout context survives cleanup; missing or foreign SQL context is rejected", async () => {
  const scope = await setup();
  try {
    const result = await scope.browser.call(
      scope.authorized.session,
      scope.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      1,
    );
    expect(result.structuredContent).toMatchObject({ changeId: scope.owned.changeID });
    for (const invalid of [{}, { ...result.structuredContent, turnId: crypto.randomUUID() }]) {
      await expect(
        scope.owned.database.client`UPDATE kabiro.build_browser_session
        SET inspection_context = ${JSON.stringify(invalid)}::jsonb
        WHERE id = ${scope.grant.sessionID}`.execute(),
      ).rejects.toThrow("check constraint");
    }
    await scope.browser.closeTurn(scope.turn.id);
    const [retained] = await scope.owned.database.client<
      Array<{ state: string; context: unknown; bytes: number }>
    >`
      SELECT state, inspection_context AS context, octet_length(inspection_context::text) AS bytes
      FROM kabiro.build_browser_session WHERE id = ${scope.grant.sessionID}`;
    expect(retained?.state).toBe("closed");
    expect(retained?.context).toEqual(result.structuredContent);
    expect(retained?.bytes).toBeLessThan(2048);
    expect(JSON.stringify(retained?.context)).not.toContain("Declared App inspection");
  } finally {
    await scope.dispose();
  }
});

test("a complete JSON prefix without body EOF cannot dispatch after the input deadline", async () => {
  const scope = await setup();
  try {
    const response = await scope.endpoint(
      new Request("http://kabiro.test/internal/browser", {
        method: "POST",
        headers: { authorization: scope.authorization, "content-type": "application/json" },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: "browser_snapshot", arguments: {} },
                }),
              ),
            );
          },
        }),
      }),
      scope.grant.sessionID,
    );
    expect(response.status).toBe(400);
    expect(scope.frames).toHaveLength(0);
  } finally {
    await scope.dispose();
  }
});

test.each(["Stop", "completion"] as const)(
  "Build lifecycle prepares before prompt and closes its browser on %s",
  async (outcome) => {
    const owned = await fixture(undefined, undefined, installation.connect());
    const browser = createBuildBrowserController(
      owned.database,
      owned.hub,
      "owned-browser-lifecycle-secret",
    );
    const frames: string[] = [];
    const nativeRequests: string[] = [];
    const originalRequest = owned.hub.request.bind(owned.hub);
    owned.hub.request = async (...args) => {
      nativeRequests.push(`${args[2].method} ${new URL(args[2].url).pathname}`);
      return originalRequest(...args);
    };
    const originalOperation = owned.hub.parentOperation.bind(owned.hub);
    owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
      if (payload.action !== "browser-close")
        return originalOperation(attempt, payload, beforeSend);
      const scope = JSON.parse(String(payload["data"])) as { turnId: string };
      const [session] = await owned.database.client<
        Array<{ state: string }>
      >`SELECT state FROM kabiro.build_browser_session WHERE turn_id = ${scope.turnId}`;
      expect(session?.state).toBe("closing");
      frames.push(payload.action);
      return {};
    };
    const controller = createAgentController(
      owned.database,
      owned.hub,
      { startPersisted: async () => null },
      browser,
      owned.writers,
    );
    owned.acceptResponse();
    try {
      const commandID = crypto.randomUUID();
      await controller.prompt(owned.changeID, "Use only the declared App", owned.userID, commandID);
      await owned.requested;
      const promptIndex = nativeRequests.findIndex((request) => request.endsWith("/prompt"));
      for (const server of ["factory_browser", "factory_sources"]) {
        const registration = nativeRequests.indexOf(`PUT /api/experimental/mcp/${server}`);
        expect(registration).toBeGreaterThanOrEqual(0);
        expect(registration).toBeLessThan(promptIndex);
      }
      const turn = await owned.turn(commandID);
      if (!turn) throw new Error("Owned lifecycle turn required");
      const [prepared] = await owned.database.client<
        Array<{ state: string }>
      >`SELECT state FROM kabiro.build_browser_session WHERE turn_id = ${turn.id}`;
      expect(prepared?.state).toBe("intended");
      const intent = await createChangeAdmission(owned.database, buildModelID).intent(turn.id);
      expect(intent.browserTransport).toBe("mcp");
      expect(intent.text).toContain(`Current Build turn: ${turn.id}`);
      expect(intent.text).not.toContain("browser-client");
      if (outcome === "Stop") await controller.stop(owned.changeID);
      else owned.finish();
      owned.release();
      await observe(
        async () =>
          (
            await owned.database.client<
              Array<{ state: string }>
            >`SELECT state FROM kabiro.build_browser_session WHERE turn_id = ${turn.id}`
          )[0]?.state,
        (state) => state === "closed",
      );
      expect(frames).toEqual(["browser-close"]);
      expect(
        await browser.authorizeRuntime(
          owned.attemptID,
          turn.id,
          `Bearer ${runtimeBuildBrowserToken("owned-browser-lifecycle-secret", owned.attemptID, 1)}`,
        ),
      ).toBeNull();
    } finally {
      owned.release();
      await controller.shutdown();
      await owned.dispose();
    }
  },
  15_000,
);

test("Build heartbeat renews browser authority while native history observation is stalled", async () => {
  const owned = await fixture(undefined, undefined, installation.connect());
  const browser = createBuildBrowserController(owned.database, owned.hub, "owned-stalled-history");
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let renewals = 0;
  const request = owned.hub.request.bind(owned.hub);
  const operation = owned.hub.parentOperation.bind(owned.hub);
  owned.hub.request = async (...args) => {
    if (new URL(args[2].url).pathname.endsWith("/log")) {
      const [turn] = await owned.database.client<Array<{ state: string }>>`
        SELECT state FROM kabiro.agent_turn WHERE change_id=${owned.changeID} ORDER BY created_at DESC LIMIT 1`;
      if (turn?.state === "running") {
        blocked.resolve();
        await release.promise;
      }
    }
    return request(...args);
  };
  owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
    if (payload.action === "browser-renew" || payload.action === "browser-close") {
      await beforeSend?.(() => {});
      if (payload.action === "browser-renew") renewals++;
      return {};
    }
    return operation(attempt, payload, beforeSend);
  };
  const controller = createAgentController(
    owned.database,
    owned.hub,
    { startPersisted: async () => null },
    browser,
    owned.writers,
  );
  owned.acceptResponse();
  try {
    await controller.prompt(
      owned.changeID,
      "Inspect the declared App",
      owned.userID,
      crypto.randomUUID(),
    );
    await owned.requested;
    owned.release();
    await blocked.promise;
    const before = renewals;
    await observe(
      () => Promise.resolve(renewals),
      (count) => count > before,
      "Browser authority was not renewed while native history was stalled",
      12_000,
    );
    expect(owned.requests()).toBe(1);
  } finally {
    release.resolve();
    owned.release();
    await controller.stop(owned.changeID);
    await controller.shutdown();
    await owned.dispose();
  }
}, 20_000);

test("browser facade denies human origins, arbitrary MCP, raw URLs, oversized chunks and duplicate mutations", async () => {
  const scope = await setup();
  try {
    const rpc = (method: string, params?: unknown, headers: Record<string, string> = {}, id = 1) =>
      scope.endpoint(
        new Request("http://kabiro.test/internal/browser/mcp", {
          method: "POST",
          headers: {
            authorization: scope.authorization,
            "content-type": "application/json",
            ...headers,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        }),
        scope.grant.sessionID,
      );
    expect((await rpc("tools/list", undefined, { origin: "http://kabiro.test" })).status).toBe(403);
    expect((await rpc("tools/list", undefined, { authorization: "Bearer invalid" })).status).toBe(
      403,
    );
    expect(
      await scope.browser.authorize(scope.grant.sessionID, `Bearer ${"é".repeat(64)}`),
    ).toBeNull();
    const catalogue = (await (await rpc("tools/list")).json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(catalogue.result.tools.map(({ name }) => name).sort()).toEqual(
      [
        "browser_open",
        "browser_snapshot",
        "browser_console",
        "browser_screenshot",
        "browser_http_observations",
        "browser_click",
        "browser_fill",
        "browser_wait",
        "browser_resize",
        "browser_press_key",
      ].sort(),
    );
    const registered = (await (await rpc("resources/list")).json()) as { error: { code: number } };
    expect(registered.error.code).toBe(-32601);
    const arbitrary = (await (
      await rpc("tools/call", {
        name: "browser_open",
        arguments: { url: "http://169.254.169.254" },
      })
    ).json()) as { error: { code: number } };
    expect(arbitrary.error.code).toBe(-32602);
    expect(scope.frames).toHaveLength(0);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(16_385)));
        controller.close();
      },
    });
    const oversized = await scope.endpoint(
      new Request("http://kabiro.test/internal/browser/mcp", {
        method: "POST",
        headers: { authorization: scope.authorization, "content-type": "application/json" },
        body,
      }),
      scope.grant.sessionID,
    );
    expect(oversized.status).toBe(400);
    await rpc("tools/call", { name: "browser_open", arguments: { app: "app" } });
    const repeated = (await (
      await rpc("tools/call", { name: "browser_open", arguments: { app: "app" } })
    ).json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(repeated.result.isError).toBe(true);
    expect(repeated.result.content[0]?.text).toContain("already dispatched");
    expect(scope.frames).toHaveLength(1);
  } finally {
    await scope.dispose();
  }
});

test.each(["Stop", "Requirements", "generation", "Session", "membership", "owner"] as const)(
  "browser calls reject changed %s authority at the exact frame send",
  async (boundary) => {
    const scope = await setup();
    try {
      const { owned } = scope;
      const forward = owned.hub.parentOperation.bind(owned.hub);
      owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        if (payload.action === "browser-call") {
          if (boundary === "Stop")
            await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);
          if (boundary === "Requirements") {
            const content = canonicalRequirementContent({
              summary: "Unapproved next revision",
              acceptanceCriteria: ["Needs a new exact approval"],
              nonGoals: [],
            });
            await owned.database
              .client`INSERT INTO kabiro.requirement_revision(id, ticket_id, ordinal,
              canonical_content, content_digest, created_by) VALUES (${crypto.randomUUID()}, ${owned.ticketID}, 2,
              ${content}, ${createHash("sha256").update(content).digest("hex")}, ${owned.userID})`;
          }
          if (boundary === "generation")
            await owned.database.client`UPDATE kabiro.change
            SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
          if (boundary === "Session")
            await owned.database.client`UPDATE kabiro.change_agent_session
            SET opencode_session_id = 'ses_replaced' WHERE change_id = ${owned.changeID}`;
          if (boundary === "membership")
            await owned.database.client`DELETE FROM kabiro.project_membership
            WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
          if (boundary === "owner")
            await owned.database.client`UPDATE kabiro.agent_turn
            SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${scope.turn.id}`;
        }
        return forward(attempt, payload, beforeSend);
      };
      await expect(
        scope.browser.call(
          scope.authorized.session,
          scope.ownerToken,
          { name: "browser_open", arguments: { app: "app" } },
          1,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(scope.frames.map((frame) => frame.action)).toEqual(["browser-close"]);
      expect(await scope.browser.authorize(scope.grant.sessionID, scope.authorization)).toBeNull();
    } finally {
      await scope.dispose();
    }
  },
);

test("lost browser response is not replayed and cleanup remains unconfirmed until exact recovery", async () => {
  const scope = await setup();
  try {
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
      await forward(attempt, payload, beforeSend);
      throw new Error("Injected lost browser outcome");
    };
    await expect(
      scope.browser.call(
        scope.authorized.session,
        scope.ownerToken,
        { name: "browser_open", arguments: { app: "app" } },
        1,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    const [closing] = await scope.owned.database.client<
      Array<{ state: string; confirmed: boolean }>
    >`
      SELECT state, cleanup_confirmed_at IS NOT NULL AS confirmed
      FROM kabiro.build_browser_session WHERE id = ${scope.grant.sessionID}`;
    expect(closing).toEqual({ state: "closing", confirmed: false });
    scope.owned.hub.parentOperation = forward;
    await scope.browser.recover(scope.owned.attemptID);
    expect(scope.frames.map(({ action }) => action)).toEqual([
      "browser-call",
      "browser-close",
      "browser-close",
    ]);
    const [closed] = await scope.owned.database.client<
      Array<{ state: string; confirmed: boolean }>
    >`
      SELECT state, cleanup_confirmed_at IS NOT NULL AS confirmed
      FROM kabiro.build_browser_session WHERE id = ${scope.grant.sessionID}`;
    expect(closed).toEqual({ state: "closed", confirmed: true });
  } finally {
    await scope.dispose();
  }
});

for (const failure of [
  "browser container did not retain its exact isolation boundary",
  "browser App proxy did not become ready within five seconds",
  "Unexpected registry credential: owned-secret-do-not-publish",
  "browser App is not declared in this Workspace",
]) {
  test(`browser failure is actionable without forwarding raw diagnostics: ${failure.split(":")[0]}`, async () => {
    const scope = await setup();
    try {
      const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
      scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        if (payload.action === "browser-call") throw new Error(failure);
        return forward(attempt, payload, beforeSend);
      };
      const response = await scope.endpoint(
        new Request("http://factory.invalid/browser", {
          method: "POST",
          headers: { authorization: scope.authorization, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "browser_open", arguments: { app: "app" } },
          }),
        }),
        scope.grant.sessionID,
      );
      const body = await response.text();
      expect(body).toContain("Do not replay a UI mutation");
      expect(body).not.toContain("owned-secret-do-not-publish");
      if (failure.startsWith("browser")) expect(body).toContain(failure);
      const [closed] = await scope.owned.database.client<
        Array<{ state: string; confirmed: boolean }>
      >`
        SELECT state, cleanup_confirmed_at IS NOT NULL AS confirmed FROM kabiro.build_browser_session WHERE id = ${scope.grant.sessionID}`;
      expect(closed).toEqual({ state: "closed", confirmed: true });
    } finally {
      await scope.dispose();
    }
  });
}

test("a confirmed first navigation failure permits only fresh observation before new actions", async () => {
  const scope = await setup();
  try {
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
      const result = await forward(attempt, payload, beforeSend);
      return payload.action === "browser-call"
        ? {
            data: JSON.stringify({
              isError: true,
              content: [{ type: "text", text: "Declared App navigation exceeded its deadline" }],
            }),
          }
        : result;
    };
    const result = await scope.browser.call(
      scope.authorized.session,
      scope.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      1,
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0]).toEqual({
      type: "text",
      text: "Declared App navigation exceeded its deadline",
    });
    const [retained] = await scope.owned.database.client<
      Array<{ state: string; context: unknown; created: boolean; cleaned: boolean }>
    >`
      SELECT state, inspection_context AS context, create_confirmed_at IS NOT NULL AS created, cleanup_confirmed_at IS NOT NULL AS cleaned
      FROM kabiro.build_browser_session WHERE id = ${scope.grant.sessionID}`;
    expect(retained).toEqual({ state: "intended", context: null, created: false, cleaned: false });
    expect(
      await scope.browser.authorize(scope.grant.sessionID, scope.authorization),
    ).not.toBeNull();
    await expect(
      scope.browser.call(
        scope.authorized.session,
        scope.ownerToken,
        { name: "browser_open", arguments: { app: "app" } },
        "do-not-repeat-navigation",
      ),
    ).rejects.toThrow("fresh browser_snapshot");
    expect(scope.frames.map(({ action }) => action)).toEqual(["browser-call"]);
    scope.owned.hub.parentOperation = forward;
    const observation = await scope.browser.call(
      scope.authorized.session,
      scope.ownerToken,
      { name: "browser_snapshot", arguments: {} },
      "inspect-existing-page",
    );
    expect(observation.isError).not.toBe(true);
    expect(observation.structuredContent?.app).toBe("app");
  } finally {
    await scope.dispose();
  }
});
