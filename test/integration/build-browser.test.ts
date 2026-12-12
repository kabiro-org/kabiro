import { afterAll, beforeAll, expect, test } from "bun:test";
import { runtimeBuildBrowserToken, runtimeModelToken } from "#domain/runtime";
import { createBuildBrowserEndpoint } from "../../apps/kabiro/src/agents/agent/browser-endpoint";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import type { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import {
  candidateReviewFixture,
  createBuildBrowserFixture as createBuildBrowserController,
} from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { observe } from "../fixtures/pinned-opencode";

let installation: Awaited<ReturnType<typeof kabiroProcess>>;
beforeAll(async () => {
  installation = await kabiroProcess();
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
  await owned.database
    .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${turn.id}`;
  await owned.database
    .client`UPDATE kabiro.change SET session_state = 'starting', session_active_turn_id = ${turn.id} WHERE id = ${owned.changeID}`;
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
    if (payload.action === "browser-close") return {};
    const data = JSON.parse(String(payload["data"])) as { sessionId: string };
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

test("browser prepare, open, compact checkout context, and closeTurn lifecycle", async () => {
  const scope = await setup();
  try {
    expect(scope.grant.runtimeEndpoint).toBe(
      `https://owned-build.kabiro.invalid/internal/build-browser/${scope.owned.attemptID}/${scope.turn.id}`,
    );
    expect(await scope.browser.prepare(scope.turn.id, scope.ownerToken)).toEqual(scope.grant);
    expect(scope.frames).toHaveLength(0);

    const result = await scope.browser.call(
      scope.authorized.session,
      scope.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      1,
    );
    expect(result.content[0]).toEqual({ type: "text", text: "Declared App inspection" });
    expect(result.structuredContent).toMatchObject({ changeId: scope.owned.changeID });

    await scope.browser.closeTurn(scope.turn.id);
    expect(await scope.browser.authorize(scope.grant.sessionID, scope.authorization)).toBeNull();
    await expect(scope.browser.prepare(scope.turn.id, scope.ownerToken)).rejects.toMatchObject({
      code: "conflict",
    });

    const [retained] = await scope.owned.database.client<
      Array<{ state: string; context: unknown; bytes: number }>
    >`SELECT session->>'state' AS state, session->'meta'->'inspectionContext' AS context,
        octet_length((session->'meta'->'inspectionContext')::text) AS bytes
      FROM kabiro.runtime_attempt attempt
      CROSS JOIN LATERAL jsonb_array_elements(attempt.browser_sessions) AS session
      WHERE session->>'id' = ${scope.grant.sessionID}`;
    expect(retained?.state).toBe("closed");
    expect(retained?.context).toEqual(result.structuredContent);
    expect(retained?.bytes).toBeLessThan(2048);
  } finally {
    await scope.dispose();
  }
});

test("independent review browser recording starts once with native timestamp and commit", async () => {
  const owned = await candidateReviewFixture(undefined, installation.connect());
  let browser: ReturnType<typeof createBuildBrowserController> | undefined;
  let turnID: string | undefined;
  const startedAt = "2026-11-20T12:34:56.123456Z";
  const effects: string[] = [];
  try {
    const turn = await owned.activeReview();
    turnID = turn.id;
    owned.hub.parentOperation = async (_attempt, payload, beforeSend) => {
      await beforeSend?.(() => {});
      effects.push(payload.action);
      if (payload.action === "browser-close") return {};
      const data = JSON.parse(String(payload["data"])) as { sessionId: string };
      if (payload.action === "browser-recording-start")
        return { data: JSON.stringify({ startedAt }) };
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
    browser = createBuildBrowserController(owned.database, owned.hub, "owned-recording");
    const grant = await browser.prepare(turn.id, turn.ownerToken);
    const authorized = await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
    if (!authorized) throw new Error("Owned review browser grant unavailable");

    await browser.call(
      authorized.session,
      turn.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      1,
    );
    await browser.call(
      authorized.session,
      turn.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      2,
    );
    const rows = await owned.database.client<{ state: string; started: string }[]>`
      SELECT state, created_at::text AS started FROM kabiro.review_media WHERE id=${grant.sessionID}`;
    expect([...rows]).toEqual([{ state: "recording", started: "2026-11-20 12:34:56.123456+00" }]);
    expect(effects.filter((action) => action === "browser-recording-start")).toHaveLength(1);
  } finally {
    if (browser && turnID) await browser.closeTurn(turnID);
    await owned.dispose();
  }
});

test("runtime browser capability scopes strictly to turn, generation, and project membership", async () => {
  const scope = await setup();
  const secret = "owned-browser-fixture-secret";
  const token = `Bearer ${runtimeBuildBrowserToken(secret, scope.owned.attemptID, 1)}`;
  try {
    expect(
      await scope.browser.authorizeRuntime(scope.owned.attemptID, scope.turn.id, token, "browser"),
    ).not.toBeNull();
    expect(
      await scope.browser.authorizeRuntime(
        scope.owned.attemptID,
        crypto.randomUUID(),
        token,
        "browser",
      ),
    ).toBeNull();
    expect(
      await scope.browser.authorizeRuntime(
        scope.owned.attemptID,
        scope.turn.id,
        `Bearer ${runtimeBuildBrowserToken(secret, scope.owned.attemptID, 2)}`,
        "browser",
      ),
    ).toBeNull();
    expect(
      await scope.browser.authorizeRuntime(
        scope.owned.attemptID,
        scope.turn.id,
        `Bearer ${runtimeModelToken(secret, scope.owned.attemptID, 1)}`,
        "browser",
      ),
    ).toBeNull();
    await scope.owned.database
      .client`DELETE FROM kabiro.project_membership WHERE project_id = ${scope.owned.projectID} AND user_id = ${scope.owned.userID}`;
    expect(
      await scope.browser.authorizeRuntime(scope.owned.attemptID, scope.turn.id, token, "browser"),
    ).toBeNull();
  } finally {
    await scope.dispose();
  }
});

test("browser facade enforces auth, tool allowlist, SSRF URL rejection, size limit, and deduplication", async () => {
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
    expect(
      ((await (await rpc("resources/list")).json()) as { error: { code: number } }).error.code,
    ).toBe(-32601);
    const ssrf = (await (
      await rpc("tools/call", {
        name: "browser_open",
        arguments: { url: "http://169.254.169.254" },
      })
    ).json()) as { error: { code: number } };
    expect(ssrf.error.code).toBe(-32602);
    expect(scope.frames).toHaveLength(0);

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

test("element interaction failure requires a fresh browser_snapshot before retrying actions", async () => {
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
    await expect(
      scope.browser.call(active.session, scope.ownerToken, fill, "blocked-repeat"),
    ).rejects.toThrow("fresh browser_snapshot");
    await scope.browser.call(
      active.session,
      scope.ownerToken,
      { name: "browser_snapshot", arguments: {} },
      "observe",
    );
    await scope.browser.call(active.session, scope.ownerToken, fill, "new-action");
  } finally {
    await scope.dispose();
  }
});

test.each(["Stop", "membership", "owner"] as const)(
  "revoked %s authority rejects browser calls and closes the session",
  async (boundary) => {
    const scope = await setup();
    try {
      const { owned } = scope;
      const forward = owned.hub.parentOperation.bind(owned.hub);
      owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
        if (payload.action === "browser-call") {
          if (boundary === "Stop")
            await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);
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

test("browser failure hides raw internal secrets and closes the session", async () => {
  const scope = await setup();
  try {
    const forward = scope.owned.hub.parentOperation.bind(scope.owned.hub);
    scope.owned.hub.parentOperation = async (attempt, payload, beforeSend) => {
      if (payload.action === "browser-call")
        throw new Error("Unexpected registry credential: owned-secret-do-not-publish");
      return forward(attempt, payload, beforeSend);
    };
    const response = await scope.endpoint(
      new Request("http://kabiro.invalid/browser", {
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
  } finally {
    await scope.dispose();
  }
});

test.each(["Stop", "completion"] as const)(
  "Build lifecycle registers MCP servers before prompt and closes browser on %s",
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
      frames.push(payload.action);
      return {};
    };
    const controller = createAgentController(
      owned.database,
      owned.hub,
      { startPersisted: async () => null },
      browser,
    );
    owned.acceptResponse();
    try {
      const commandID = crypto.randomUUID();
      await controller.prompt(owned.changeID, "Use only the declared App", owned.userID, commandID);
      await owned.requested;
      const promptIndex = nativeRequests.findIndex((request) => request.endsWith("/prompt"));
      for (const server of ["kabiro_browser", "kabiro_sources"]) {
        const reg = nativeRequests.indexOf(`PUT /api/experimental/mcp/${server}`);
        expect(reg).toBeGreaterThanOrEqual(0);
        expect(reg).toBeLessThan(promptIndex);
      }
      const turn = await owned.turn(commandID);
      if (!turn) throw new Error("Owned lifecycle turn required");
      if (outcome === "Stop") await controller.stop(owned.changeID);
      else owned.finish();
      owned.release();
      await observe(
        async () =>
          (
            await owned.database.client<Array<{ state: string }>>`
              SELECT session->>'state' AS state
              FROM kabiro.runtime_attempt attempt
              CROSS JOIN LATERAL jsonb_array_elements(attempt.browser_sessions) AS session
              WHERE session->>'turnId' = ${turn.id}`
          )[0]?.state,
        (state) => state === "closed",
      );
      expect(frames).toEqual(["browser-close"]);
    } finally {
      owned.release();
      await controller.shutdown();
      await owned.dispose();
    }
  },
  15_000,
);
