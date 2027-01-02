import { describe, expect, test } from "bun:test";
import {
  ClientError,
  type SessionMessageAssistant,
  type SessionMessageAssistantTool,
} from "@opencode/client";
import {
  changeAgentHandBackInput,
  changeAgentRewindInput,
  composeSteeringNotePrompt,
  humanControlLeaseInput,
} from "#domain/agent-execution";
import { runtimeBuildBrowserToken } from "#domain/runtime";
import { type ActiveRun, activeRuns } from "../active-runs";
import { createCandidateReviewController } from "./candidate-review";

test.each(["screenshot", "verdict"] as const)(
  "concurrent review %s updates retain cards, verdicts and media",
  async (first) => {
    let scenarios: Array<Record<string, unknown>> = [
      { id: "case", state: "active", observationKind: "app" },
    ];
    const tx = {
      select: (fields: Record<string, unknown>) => {
        const query = {
          from: () => query,
          innerJoin: () => query,
          where: () => query,
          limit: async () =>
            "p" in fields
              ? []
              : [{ result: null, criteria: 2, scenarios: structuredClone(scenarios) }],
        };
        return query;
      },
      update: () => ({
        set: (values: { reviewScenarios: typeof scenarios }) => ({
          where: async () => {
            await Promise.resolve();
            scenarios = values.reviewScenarios;
          },
        }),
      }),
    };
    const database = {
      db: { ...tx, transaction: async (work: (db: typeof tx) => Promise<unknown>) => work(tx) },
    };
    const capture = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const controller = createCandidateReviewController(database as never, {
      media: {
        saveScenarioStill: async () => {
          capture.resolve();
          await release.promise;
          return { id: "shot" } as never;
        },
      },
    });
    const run = {
      id: crypto.randomUUID(),
      changeId: "review-race-ticket",
      ticketId: "review-race-ticket",
      projectId: "review-race-project",
      kind: "review",
      reviewId: "review-race",
      attemptId: "workspace",
      commitSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      abort: new AbortController(),
    } as ActiveRun;
    expect(activeRuns.start(run)).toBe(true);
    try {
      const shot = controller.observeBrowser(
        run.id,
        { name: "browser_screenshot", arguments: {} },
        {
          content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
          structuredContent: { headCommit: run.commitSha, workingTreeModified: false } as never,
        },
      );
      await capture.promise;
      const verdict = () =>
        controller.call(run.id, {
          name: "review_scenario_result",
          arguments: { id: "case", status: "passed", observed: "Works" },
        });
      if (first === "screenshot") release.resolve();
      const result = verdict();
      const card = controller.call(run.id, {
        name: "review_scenario",
        arguments: {
          id: "other",
          title: "Other case",
          category: "boundary",
          observationKind: "source",
          criterion: 2,
          expected: "Preserved",
        },
      });
      release.resolve();
      await Promise.all([shot, result, card]);
      expect(scenarios).toHaveLength(2);
      expect(scenarios.find((scenario) => scenario["id"] === "case")).toMatchObject({
        status: "passed",
        observed: "Works",
        afterMediaId: "shot",
      });
    } finally {
      activeRuns.finish(run.id);
    }
  },
);

import { createBuildBrowserController } from "./browser-controller";
import {
  type AgentMessage,
  mergeIncrementalMessages,
  settledMessageCursor,
  sliceIncrementalMessages,
} from "./contracts";
import { createAgentFollower, firstChangedLine } from "./follow-agent";
import {
  activityNavigation,
  extractOpenCodeTodos,
  navigationMessages,
  projectOpenCodeSession,
  readableError,
} from "./message-projection";
import {
  admitOpenCodeInput,
  classifyOpenCodeInput,
  createOpenCodeClient,
  createOpenCodeSessions,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import { buildGoalInstructions } from "./prepare-run";
import { parseRetainedMessages } from "./session-archive";

test.each([undefined, "native:opaque+/=cursor"])(
  "Older native messages forward cursor %s without interpreting it",
  async (beforeCursor) => {
    const paths: string[] = [];
    const client = createOpenCodeClient(async (_request, path) => {
      paths.push(path);
      return Response.json({
        data: [{ id: "old", type: "user", text: "Earlier", time: { created: 1 } }],
        cursor: { next: "next-native-cursor" },
      });
    });
    const sessions = createOpenCodeSessions(() => client);
    try {
      const page = await sessions.messages("workspace", "session", beforeCursor);
      const query = new URL(paths[0] ?? "", "http://native").searchParams;
      expect(query.get("cursor")).toBe(beforeCursor ?? null);
      expect(query.get("order")).toBe(beforeCursor ? null : "desc");
      expect(query.get("limit")).toBe("100");
      expect(page.cursor.next).toBe("next-native-cursor");
      expect(projectOpenCodeSession(page).messages.map((message) => message.id)).toEqual(["old"]);
    } finally {
      await sessions.shutdown();
    }
  },
);

test.each(["active", "closing"])("browser close awaits %s sessions", async (state) => {
  const ended = Promise.withResolvers<void>();
  const recovering = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let closes = 0;
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    limit: async () => [
      {
        sessionID: "session",
        userID: "user",
        projectID: "project",
        spec: {
          systemContract: {
            version: 1,
            primaryApp: "web",
            apps: [
              {
                id: "web",
                label: "Web",
                command: ["bun", "run", "dev"],
                port: 3000,
                healthPath: "/",
              },
            ],
          },
        },
      },
    ],
  };
  const browser = createBuildBrowserController({ db: { select: () => query } } as never, "secret", {
    connectorURL: "http://kabiro.internal",
    prepare: async () => {},
    operation: async () => ({}),
    close: async () => {
      closes++;
      entered.resolve();
      await ended.promise;
    },
    recover: async () => {
      recovering.resolve();
      await recovered.promise;
    },
  });
  await browser.prepare("workspace");
  const token = `Bearer ${runtimeBuildBrowserToken("secret", "workspace", 1)}`;
  expect(await browser.authorizeRuntime("workspace", "workspace", token)).not.toBeNull();
  const prior = state === "closing" ? browser.closeTurn("workspace") : undefined;
  let settled = false;
  const shutdown = browser.close();
  expect(browser.close()).toBe(shutdown);
  void shutdown.then(() => {
    settled = true;
  });
  await entered.promise;
  expect(settled).toBe(false);
  ended.resolve();
  await recovering.promise;
  expect(settled).toBe(false);
  recovered.resolve();
  await Promise.all([prior, shutdown]);
  expect(closes).toBe(1);
  expect(await browser.authorizeRuntime("workspace", "workspace", token)).toBeNull();
});

const [sid, pid] = ["ses_owned", "msg_owned"];
const oc = createOpenCodeClient;
const toolPart = (
  name: string,
  state: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): SessionMessageAssistantTool => ({
  type: "tool",
  id: "0",
  name,
  state: {
    status: "completed",
    input: {},
    content: [{ type: "text", text: "" }],
    ...state,
    ...(typeof state["error"] === "string" && {
      error: { type: "ToolError", message: state["error"] },
    }),
  } as SessionMessageAssistantTool["state"],
  time: { created: 1 },
  ...extra,
});
const assistant = (
  id: string,
  content: SessionMessageAssistant["content"],
  created = 1,
): SessionMessageAssistant => ({
  id,
  type: "assistant",
  agent: "build",
  model: { providerID: "kabiro", id: "test" },
  time: { created },
  content,
});

describe("agent turn classification, projection, path/error invariants & pagination", () => {
  test.each(["claude-personal", "unlisted-personal"])(
    "native setup never substitutes installation model for %s",
    async (modelID) => {
      let selected: unknown;
      const client = oc(async (req, path) => {
        if (path === "/api/location")
          return Response.json({ directory: "/workspace", project: { directory: "/workspace" } });
        if (path === "/api/model")
          return Response.json({ data: [{ providerID: "kabiro", id: "installation-default" }] });
        if (path === `/api/session/${sid}` && req.method === "GET")
          return Response.json({ _tag: "SessionNotFoundError", sessionID: sid }, { status: 404 });
        if (path === "/api/session" && req.method === "POST") {
          selected = (await req.json()).model;
          return Response.json({ data: { id: sid } });
        }
        throw new Error(`Unexpected ${req.method} ${path}`);
      });
      const sessions = createOpenCodeSessions(() => client);
      try {
        await sessions.ensure("workspace", {
          sessionID: sid,
          title: "Personal",
          modelID,
          permissions: [],
        });
        expect(selected).toEqual({ providerID: "kabiro", id: modelID });
      } finally {
        await sessions.shutdown();
      }
    },
  );

  test.each(["aborted", "unavailable"] as const)(
    "shared admission survives %s without sending unsolicited inference",
    async (kind) => {
      const abort = new AbortController();
      let prompts = 0;
      let released = 0;
      const client = oc(async (_req, path) => {
        const pathname = new URL(`http://native${path}`).pathname;
        if (pathname.endsWith("/prompt")) prompts++;
        if (pathname.endsWith("/message")) return new Response("Unavailable", { status: 500 });
        if (pathname === "/api/event")
          return new Response("", { headers: { "content-type": "text/event-stream" } });
        return Response.json({
          data: pathname === "/api/session/active" ? { [sid]: { type: "running" } } : [],
          cursor: {},
        });
      });
      const sessions = createOpenCodeSessions(() => client);
      try {
        if (kind === "aborted") {
          abort.abort();
          await expect(
            sessions.execute("workspace", sid, pid, {
              signal: abort.signal,
              dispatch: (signal) =>
                sessions.prompt("workspace", { sessionID: sid, id: pid, text: "Build" }, signal),
              onNotify: () => {},
              onSettled: async () => {},
              onError: () => {},
              release: async () => {
                released++;
              },
            }),
          ).rejects.toBeDefined();
          expect(released).toBe(0);
        } else {
          await expect(
            sessions
              .execute("workspace", sid, pid, {
                signal: abort.signal,
                onNotify: () => {},
                onSettled: async () => {},
                release: async () => {
                  released++;
                },
              })
              .then((execution) => execution.done),
          ).rejects.toBeDefined();
          expect(released).toBe(0);
        }
        expect(prompts).toBe(0);
      } finally {
        abort.abort();
        await sessions.shutdown();
      }
    },
  );
  test.each(["existing", "new"] as const)(
    "native %s session setup owns title, permissions, model and agent",
    async (kind) => {
      const calls: { path: string; method: string; body: Record<string, unknown> }[] = [];
      const client = oc(async (req, path) => {
        const body = req.method === "GET" ? {} : await req.json();
        calls.push({ path, method: req.method, body });
        if (req.method === "GET") return Response.json({ data: { id: sid } });
        if (path === "/api/session") return Response.json({ data: body });
        return new Response(null, { status: 204 });
      });
      const sessions = createOpenCodeSessions(() => client);
      try {
        await sessions.ensure("workspace", {
          hasSession: kind === "existing",
          sessionID: sid,
          title: "Named thread",
          modelID: "chosen",
          location: { directory: "/workspace" },
          permissions: [{ action: "*", resource: "*", effect: "deny" }],
        });
        if (kind === "new") {
          expect(calls[0]?.body).toMatchObject({
            title: "Named thread",
            agent: "build",
            model: { providerID: "kabiro", id: "chosen" },
            permissions: [{ action: "*", resource: "*", effect: "deny" }],
          });
        } else {
          expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({
            title: "Named thread",
            permissions: [{ action: "*", resource: "*", effect: "deny" }],
          });
          expect(calls.find((c) => c.path.endsWith("/model"))?.body).toEqual({
            model: { providerID: "kabiro", id: "chosen" },
          });
          expect(calls.find((c) => c.path.endsWith("/agent"))?.body).toEqual({ agent: "build" });
        }
        expect(calls.some((c) => c.path === "/api/event" || c.path.endsWith("/prompt"))).toBe(
          false,
        );
      } finally {
        await sessions.shutdown();
      }
    },
  );

  test.each(["rename", "revert", "list", "reject", "remove", "compact", "queue", "steer"] as const)(
    "shared native %s command never invents a second lifecycle",
    async (command) => {
      const calls: { path: string; body: unknown }[] = [];
      const client = oc(async (req, url) => {
        const path = new URL(`http://native${url}`).pathname;
        calls.push({ path, body: req.body ? await req.json() : null });
        if (path.endsWith("/message"))
          return Response.json({ data: [{ id: pid, type: "user" }], cursor: {} });
        if (path === "/api/session")
          return Response.json({ data: [{ id: sid, title: "Native title" }], cursor: {} });
        if (path.endsWith("/stage")) return Response.json({ data: { messageID: pid } });
        if (path === `/api/session/${sid}` && req.method === "GET")
          return Response.json({
            data: { id: sid, model: { providerID: "kabiro", id: "old", variant: "high" } },
          });
        if (path === "/api/session/active") return Response.json({ data: {} });
        if (path.endsWith("/inbox") || path.includes("/job")) return Response.json({ data: [] });
        if (path.endsWith("/prompt") || path.endsWith("/compact"))
          return Response.json({ data: { id: pid } });
        if (path.endsWith("/interrupt")) return Response.json({ interrupted: true });
        return new Response(null, { status: 204 });
      });
      const sessions = createOpenCodeSessions(() => client);
      let released = 0;
      try {
        if (command === "rename") {
          await sessions.rename("workspace", sid, "Renamed");
          expect(calls[0]?.body).toEqual({ title: "Renamed" });
        }
        if (command === "revert") {
          await sessions.revert("workspace", sid);
          expect(calls.map((c) => c.path)).toEqual([
            `/api/session/${sid}/message`,
            `/api/session/${sid}/revert/stage`,
            `/api/session/${sid}/revert/commit`,
          ]);
        }
        if (command === "list")
          expect((await sessions.list("workspace"))[0]?.title).toBe("Native title");
        if (command === "reject") {
          await expect(
            sessions.execute("workspace", sid, pid, {
              signal: new AbortController().signal,
              dispatch: async () => {
                throw new Error("Rejected");
              },
              onNotify: () => {},
              onSettled: async () => {},
              release: async () => {
                released++;
              },
              onError: () => {},
            }),
          ).rejects.toThrow("Rejected");
          expect(released).toBe(1);
        }
        if (command === "remove") {
          await sessions.remove("workspace", sid);
          expect(calls.at(-1)?.path).toBe(`/api/session/${sid}`);
        }
        if (command === "compact") {
          await sessions.compact("workspace", sid, pid, "chosen");
          expect(calls.find((c) => c.path.endsWith("/model"))?.body).toEqual({
            model: { providerID: "kabiro", id: "chosen", variant: "high" },
          });
        }
        if (command === "queue" || command === "steer") {
          await sessions.prompt("workspace", {
            sessionID: sid,
            id: pid,
            text: "Build",
            delivery: command,
            resume: true,
          });
          expect(calls[0]?.body).toMatchObject({ delivery: command });
        }
        expect(calls.some((c) => c.path === "/api/event")).toBe(false);
        expect(calls.some((c) => c.path.endsWith("/prompt"))).toBe(
          command === "queue" || command === "steer",
        );
      } finally {
        await sessions.shutdown();
      }
    },
  );
  test.each([400, 401, 403, 404, 422, 408, 429, 502, 503, 504])(
    "native prompt acknowledgement classifies HTTP %s without re-prompting",
    async (status) => {
      let requests = 0;
      const admission = admitOpenCodeInput(async () => {
        requests++;
        throw new ClientError("UnexpectedStatus", { cause: { status }, detail: String(status) });
      });
      if ([408, 429, 502, 503, 504].includes(status)) await admission;
      else await expect(admission).rejects.toBeDefined();
      expect(requests).toBe(1);
    },
  );

  test.each([
    ["main", "transport"],
    ["recovery", "transport"],
    ["main", "502"],
    ["recovery", "502"],
    ["abort", "transport"],
  ] as const)("native observation survives wait failure in %s path (%s)", async (path, error) => {
    let finished = false;
    let waits = 0;
    let failRead = path === "recovery";
    const abort = new AbortController();
    const client = oc(async (request, url) => {
      const pathname = new URL(`http://native${url}`).pathname;
      const json = (data: unknown) => Response.json({ data, cursor: {} });
      if (pathname === "/api/event")
        return new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      if (pathname.endsWith("/wait")) {
        waits++;
        if (path === "abort") abort.abort();
        if (waits <= 2) {
          if (error === "502") return new Response("Unavailable", { status: 502 });
          throw new TypeError("Temporary fetch failure");
        }
        finished = true;
        return new Response(null, { status: 204 });
      }
      if (pathname.endsWith("/message")) {
        if (failRead) {
          failRead = false;
          return new Response("Unavailable", { status: 503 });
        }
        return json([
          ...(finished
            ? [{ id: "idle", type: "idle", outcome: "succeeded", time: { created: 2 } }]
            : []),
          { id: pid, type: "user", text: "Build", time: { created: 1 } },
        ]);
      }
      if (pathname === "/api/session/active")
        return json(finished ? {} : { [sid]: { type: "running" } });
      if (pathname === `/api/session/${sid}`)
        return json({ id: sid, location: { directory: "/workspace" } });
      return json([]);
    });
    const sessions = createOpenCodeSessions(() => client);
    try {
      expect(
        await sessions.waitForInput("workspace", sid, pid, {
          signal: abort.signal,
          onNotify: () => {},
        }),
      ).toMatchObject({ state: path === "abort" ? "stopped" : "succeeded" });
      expect(waits).toBe(path === "abort" ? 1 : 3);
    } finally {
      abort.abort();
      await sessions.shutdown();
    }
  });
  const activeUser = { id: "message-new", type: "user", created: 200 };
  const asstTurn = (created: number, finish = "stop", error?: unknown, id = "assistant-new") => ({
    id,
    type: "assistant",
    created,
    completed: created + 20,
    finish,
    ...(error ? { error } : {}),
  });
  const provErr = { message: "model rejected" };
  const idle = (outcome: string, error?: unknown, id = "idle-new") => ({
    id,
    type: "idle",
    outcome,
    ...(error ? { error } : {}),
  });

  test.each([
    [[activeUser, asstTurn(100, "stop", undefined, "old")], false, { state: "pending" }],
    [[asstTurn(210), activeUser], true, { state: "pending" }],
    [[asstTurn(210), activeUser], false, { state: "pending" }],
    [[asstTurn(210, "error", provErr), activeUser], false, { state: "pending" }],
    [[idle("succeeded"), asstTurn(210), activeUser], false, { state: "succeeded" }],
    [[idle("failed", provErr), activeUser], false, { state: "failed", error: provErr }],
    [
      [idle("failed", provErr), asstTurn(210), activeUser],
      false,
      { state: "failed", error: provErr },
    ],
    [[idle("interrupted"), activeUser], false, { state: "stopped" }],
    [
      [
        idle("failed", provErr),
        { id: "compact", type: "compaction", status: "failed" },
        asstTurn(210),
        activeUser,
      ],
      false,
      { state: "failed", error: provErr },
    ],
    [
      [
        idle("succeeded"),
        { id: "later-input", type: "user" },
        idle("failed", provErr, "idle-old"),
        asstTurn(210),
        activeUser,
      ],
      false,
      { state: "failed", error: provErr },
    ],
  ] as const)("classify native OpenCode input #%#", (msgs, busy, expected) => {
    expect(classifyOpenCodeInput([...msgs], activeUser.id, busy)).toEqual(expected);
  });
  test("native idle failures without assistant messages remain visible", () => {
    expect(
      projectOpenCodeSession(
        {
          data: [
            {
              id: "idle-new",
              type: "idle",
              outcome: "failed",
              error: { type: "ProviderError", message: "model rejected" },
              time: { created: 1 },
            },
          ],
        },
        { format: "timeline" },
      ).messages,
    ).toMatchObject([{ role: "assistant", text: "model rejected", activity: { status: "error" } }]);
  });

  test("native messages preserve text/tool order, reasoning, shell and admitted input boundaries", () => {
    const reply = assistant(
      "reply",
      [
        { type: "reasoning", text: "Inspect first", time: { created: 3 } },
        { type: "text", text: "Before" },
        toolPart("read", { status: "running", input: { path: "src/main.ts" } }),
        { type: "text", text: "After" },
      ],
      3,
    );
    reply.tokens = { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } };
    const page = {
      data: [
        reply,
        {
          id: "shell",
          type: "shell" as const,
          shellID: "sh",
          command: "bun test",
          status: "exited" as const,
          exit: 0,
          time: { created: 2 },
          output: { output: "Passed", cursor: 0, size: 6, truncated: false },
        },
        { id: "bootstrap", type: "user" as const, text: "Hidden context", time: { created: 1 } },
      ],
    };
    const projected = projectOpenCodeSession(page, {
      includeReasoning: true,
      admittedInputs: new Map([["bootstrap", null]]),
    });
    expect(projected.contextTokens).toBe(15);
    expect(projected.messages.map((m) => [m.role, m.text])).toEqual([
      ["tool", "bun test"],
      ["reasoning", "Inspect first"],
      ["assistant", "Before"],
      ["tool", "Read src/main.ts"],
      ["assistant", "After"],
    ]);
    expect(projected.messages[0]?.activity).toMatchObject({
      status: "completed",
      detail: "Passed",
    });
    expect(projected.messages[3]?.activity?.navigation).toBeUndefined();
  });

  test("projects tools/todos, gates paths/diffs, redacts errors, and tracks follower", () => {
    const asst = (id: string, content: SessionMessageAssistant["content"]) =>
      projectOpenCodeSession({ data: [assistant(id, content)] }, { format: "timeline" }).messages;
    const diffMsgs = asst("diff", [
      toolPart("edit", {
        status: "completed",
        input: { path: "src/app.ts" },
        metadata: { diff: "@@ -1,1 +7,2 @@\n+private-diff" },
      }),
    ]);
    expect([
      JSON.stringify(navigationMessages(diffMsgs, false)).includes("src/app.ts") &&
        Boolean(navigationMessages(diffMsgs, false)[0]?.activity?.navigation),
      navigationMessages(diffMsgs, true)[0]?.activity?.navigation,
      JSON.stringify(diffMsgs).includes("private-diff"),
    ]).toEqual([false, { path: "src/app.ts", hasDiff: true, line: 7 }, false]);
    const grouped = projectOpenCodeSession(
      {
        data: [
          {
            id: "a1",
            type: "assistant",
            agent: "build",
            model: { providerID: "kabiro", id: "test" },
            time: { created: 2 },
            tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [
              { type: "text", text: "Done" },
              toolPart("edit", {
                status: "completed",
                input: { path: "src/app.ts" },
                metadata: { diff: "+ok" },
              }),
            ],
          },
          {
            id: "u1",
            type: "user",
            text: "Context files:\n- @a.ts\n\nFix it",
            time: { created: 1 },
          },
        ],
      },
      {
        includeReasoning: true,
        stripUserPrefix: (raw) => raw.replace(/^Context files:[\s\S]*?\n\n/, ""),
      },
    );
    expect([grouped.contextTokens, grouped.messages.map((m) => [m.id, m.role, m.text])]).toEqual([
      120,
      [
        ["u1", "user", "Fix it"],
        ["a1:text:0", "assistant", "Done"],
        ["a1:tool:0", "tool", "Updated src/app.ts"],
      ],
    ]);
    expect(asst("prev", [{ type: "text", text: "a".repeat(8001) }])[0]).toMatchObject({
      truncated: true,
    });
    expect(
      asst("nat", [
        toolPart("kabiro_browser_browser_screenshot", { status: "completed" }, { id: "s" }),
      ])[0],
    ).toMatchObject({ id: "nat:tool:s", text: "screenshot", activity: { name: "browser" } });
    expect(
      asst("ab", [
        toolPart(
          "kabiro_browser_browser_open",
          { status: "error", error: "401 sk-private" },
          { id: "bo" },
        ),
      ])[0]?.activity?.detail,
    ).not.toContain("sk-private");

    expect(activityNavigation("read", { path: "/ws/src/app.ts" }, {}, "/ws")).toEqual({
      path: "src/app.ts",
    });
    for (const bad of ["/etc/passwd", "../secret", ".git/config", "https://evil.test"])
      expect(activityNavigation("read", { path: bad }, {})).toBeUndefined();
    expect([
      readableError(new Error("HTTP 429 Too Many Requests")).includes("limiting"),
      readableError(new Error("401 sk-private")).includes("sk-private"),
    ]).toEqual([true, false]);

    const todos = extractOpenCodeTodos({
      data: [
        {
          id: "a1",
          type: "assistant",
          agent: "build",
          model: { providerID: "kabiro", id: "test" },
          time: { created: 100 },
          content: [
            toolPart("todowrite", {
              status: "completed",
              input: {
                todos: [
                  { id: "s1", content: "Inspect", status: "done" },
                  { id: "s2", content: "Build", status: "in-progress" },
                  { id: "s3", content: "Skip", status: "skipped" },
                ],
              },
            }),
          ],
        },
      ],
    });
    expect(todos.map((t) => t.status)).toEqual(["completed", "in_progress", "cancelled"]);

    const follower = createAgentFollower();
    const edit = (
      id: string,
      path: string,
      status: "running" | "completed" = "completed",
      line?: number,
    ) => ({
      id,
      activity: { name: "edit", status, navigation: { path, ...(line ? { line } : {}) } },
    });
    expect([
      firstChangedLine("@@ -1,3 +1,4 @@\n a\n b\n+c"),
      follower.next("c1", [edit("1", "a.ts")]),
      follower.next("c1", [edit("1", "a.ts"), edit("2", "b.ts", "running")]),
      follower.next("c1", [edit("1", "a.ts"), edit("2", "b.ts", "completed", 5)]),
    ]).toEqual([3, undefined, { path: "b.ts" }, { path: "b.ts", line: 5 }]);
    expect(
      parseRetainedMessages(
        Array.from({ length: 120 }, (_, i) => ({
          id: `m-${i}`,
          role: "assistant" as const,
          text: `R${i}`,
          at: i,
        })),
      ).length,
    ).toBe(100);
  });

  test("validates OpenCode workspace paths, goal instructions, and deduplicated message pagination", async () => {
    expect(
      (
        await readOpenCodeWorkspace(
          oc(async () =>
            Response.json({ directory: "/code/app", project: { directory: "/code/app" } }),
          ),
        )
      ).checkoutDirectory,
    ).toBe("/code/app");
    for (const dir of ["/", "../project", "/code/project/"])
      await expect(
        readOpenCodeWorkspace(
          oc(async () => Response.json({ directory: dir, project: { directory: dir } })),
        ),
      ).rejects.toThrow("directory is invalid");
    expect(buildGoalInstructions(2)).toContain("You are Kabiro");
    expect(buildGoalInstructions(2)).toContain("satisfy 2 acceptance criteria");
    expect(() => buildGoalInstructions(0)).toThrow();

    const msg = (id: string) => ({ id, type: "synthetic", time: { created: 1 } });
    const paged = oc(async (_r, p) =>
      Response.json(
        new URL(`http://x${p}`).searchParams.has("cursor")
          ? { data: [msg("m_shared"), msg(pid), msg("m_older")], cursor: { next: "more" } }
          : { data: [msg("m_new"), msg("m_shared")], cursor: { next: "p2" } },
      ),
    );
    expect((await readOpenCodeInputMessages(paged, sid, pid)).data.map((m) => m.id)).toEqual([
      "m_new",
      "m_shared",
      pid,
      "m_older",
    ]);
  });

  test.each([
    "succeeded",
    "failed",
    "abort",
    "form",
    "child",
    "compact",
    "compact-failed",
  ] as const)("shared native Session wait: %s, cache and observer ownership", async (outcome) => {
    let finished = false;
    let messageReads = 0;
    let interrupts = 0;
    const waiting = Promise.withResolvers<void>();
    const completion = Promise.withResolvers<void>();
    const abort = new AbortController();
    let events: ReadableStreamDefaultController<Uint8Array> | undefined;
    const emit = (type: string) =>
      events?.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ id: "evt_test", type, data: { sessionID: sid } })}\n\n`,
        ),
      );
    const client = oc(async (request, path) => {
      const u = new URL(`http://native${path}`);
      const json = (data: unknown) => Response.json({ data, cursor: {} });
      if (u.pathname === "/api/event")
        return new Response(
          new ReadableStream({
            start(controller) {
              events = controller;
              request.signal.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      if (u.pathname === "/api/session/active")
        return json(
          finished || outcome === "form"
            ? {}
            : { [outcome === "child" ? "ses_child" : sid]: { type: "running" } },
        );
      if (u.pathname === "/api/experimental/job" && outcome === "child" && !finished) {
        waiting.resolve();
        return json([
          {
            kind: "subagent",
            id: "job_child",
            sessionID: sid,
            childSessionID: "ses_child",
            status: "running",
            time: { created: 1 },
            agent: "build",
            description: "Build",
          },
        ]);
      }
      if (u.pathname.endsWith("/form") && outcome === "form" && !finished) {
        waiting.resolve();
        return json([
          {
            id: "form_test",
            sessionID: sid,
            title: "Choose",
            fields: [{ key: "choice", type: "string" }],
          },
        ]);
      }
      if (u.pathname.endsWith("/wait")) {
        waiting.resolve();
        await Promise.race([
          completion.promise,
          new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve(), { once: true }),
          ),
        ]);
        return new Response(null, { status: 204 });
      }
      if (u.pathname.endsWith("/message")) {
        messageReads++;
        if (outcome === "compact" || outcome === "compact-failed")
          return json([
            ...(finished
              ? [
                  {
                    id: "idle-compact",
                    type: "idle",
                    outcome: outcome === "compact" ? "succeeded" : "failed",
                    time: { created: 3 },
                    ...(outcome === "compact-failed"
                      ? { error: { message: "Could not compact" } }
                      : {}),
                  },
                ]
              : []),
            {
              id: pid,
              type: "compaction",
              status: finished ? (outcome === "compact" ? "completed" : "failed") : "running",
              reason: "manual",
              summary: "Compressed context",
              time: { created: 1 },
              ...(outcome === "compact-failed" ? { error: { message: "Could not compact" } } : {}),
            },
          ]);
        return json([
          ...(finished
            ? [
                {
                  id: "idle-current",
                  type: "idle",
                  outcome: outcome === "failed" ? "failed" : "succeeded",
                  time: { created: 3 },
                  ...(outcome === "failed" ? { error: { message: "provider failed" } } : {}),
                },
              ]
            : []),
          ...(finished
            ? [
                {
                  id: "assistant",
                  type: "assistant",
                  time: { created: 2, completed: 3 },
                  finish: outcome === "failed" ? "error" : "stop",
                  ...(outcome === "failed" ? { error: { message: "provider failed" } } : {}),
                  content: [],
                },
              ]
            : []),
          { id: pid, type: "user", text: "Build", time: { created: 1 } },
        ]);
      }
      if (u.pathname === `/api/session/${sid}`)
        return json({ id: sid, location: { directory: "/workspace" } });
      if (u.pathname.endsWith("/interrupt")) interrupts++;
      return json([]);
    });
    const sessions = createOpenCodeSessions(() => client);
    try {
      await Promise.all([sessions.messages("workspace", sid), sessions.messages("workspace", sid)]);
      expect(messageReads).toBe(1);
      const done = sessions.waitForInput("workspace", sid, pid, {
        signal: abort.signal,
        onNotify: () => {},
      });
      await waiting.promise;
      expect(messageReads).toBe(1);
      if (outcome === "abort") abort.abort();
      else {
        finished = true;
        completion.resolve();
        if (outcome === "form") emit("form.replied");
        if (outcome === "child") emit("job.updated");
      }
      expect(await done).toMatchObject({
        state:
          outcome === "abort"
            ? "stopped"
            : outcome === "failed" || outcome === "compact-failed"
              ? "failed"
              : "succeeded",
      });
      expect(interrupts).toBe(0);
      if (outcome === "failed" || outcome === "compact-failed")
        expect((await sessions.read("workspace", sid)).state).toBe("failed");
      if (finished)
        expect((await sessions.read("workspace", sid, "msg_unknown_admission")).state).toBe(
          "unavailable",
        );
    } finally {
      abort.abort();
      completion.resolve();
      await sessions.shutdown();
    }
  });

  test.each([false, true])(
    "native Stop delegates subagent/shell ownership and refuses false confirmation (unconfirmed=%s)",
    async (unconfirmed) => {
      let running = true;
      let jobs = true;
      const cancelled: string[] = [];
      const interrupted: string[] = [];
      let inbox = true;
      const client = oc(async (request, path) => {
        const u = new URL(`http://native${path}`);
        const json = (data: unknown) => Response.json({ data, cursor: {} });
        if (u.pathname === "/api/session/active")
          return json(running ? { [sid]: { type: "running" } } : {});
        if (u.pathname === "/api/experimental/job")
          return json(
            jobs
              ? [
                  {
                    id: "job_child",
                    kind: "subagent",
                    sessionID: sid,
                    childSessionID: "ses_child",
                    status: "running",
                    time: { created: 1 },
                    agent: "build",
                    description: "Build",
                  },
                  {
                    id: "job_shell",
                    kind: "shell",
                    sessionID: sid,
                    shellID: "shell_test",
                    status: "running",
                    time: { created: 1 },
                    command: "build",
                  },
                ]
              : [],
          );
        if (u.pathname.includes("/experimental/job/") && u.pathname.endsWith("/cancel"))
          return new Response(null, { status: 204 });
        if (u.pathname.endsWith("/interrupt")) {
          interrupted.push(u.pathname.split("/").at(-2) ?? "");
          running = false;
          jobs = unconfirmed;
          return Response.json({ interrupted: true });
        }
        if (u.pathname.endsWith("/inbox")) return json(inbox ? [{ id: `queued_${sid}` }] : []);
        if (request.method === "DELETE" && u.pathname.includes("/inbox/")) {
          cancelled.push(u.pathname.split("/").at(-1) ?? "");
          inbox = false;
          return new Response(null, { status: 204 });
        }
        return json({ id: sid, location: { directory: "/workspace" } });
      });
      const sessions = createOpenCodeSessions(() => client);
      try {
        expect(await sessions.interrupt("workspace", sid)).toBe(
          unconfirmed ? "unconfirmed" : "interrupted",
        );
        expect(cancelled).toEqual([`queued_${sid}`]);
        expect(interrupted).toEqual([sid]);
      } finally {
        await sessions.shutdown();
      }
    },
  );

  test.each([
    [
      "Use runBounded instead of a custom worker pool",
      "Do NOT silently alter, relax, or expand the approved Ticket specification",
    ],
    ["Keep the helper inside src/shared", "Steering note from a teammate"],
  ] as const)(
    "steering note wraps spec guardrail while projecting clean user text (%s)",
    (note, guardrail) => {
      const wrapped = composeSteeringNotePrompt(note);
      expect(wrapped).toContain(guardrail);
      expect(wrapped).toContain(note);
      const projected = projectOpenCodeSession({
        data: [
          {
            id: "msg_steer_1",
            type: "user",
            text: wrapped,
            metadata: { kabiroUserText: note, kabiroSteeringNote: true },
            time: { created: 10 },
          },
        ],
      });
      expect(projected.messages).toEqual([{ id: "msg_steer_1", role: "user", text: note, at: 10 }]);
    },
  );

  test.each([
    [changeAgentRewindInput, {}, true],
    [changeAgentRewindInput, { messageId: "msg_turn_2" }, true],
    [changeAgentRewindInput, { messageId: "" }, false],
    [changeAgentHandBackInput, {}, true],
    [
      changeAgentHandBackInput,
      { text: "Finish tests", commitMessage: "Refactor auth interface" },
      true,
    ],
    [changeAgentHandBackInput, { extra: "nope" }, false],
    [
      humanControlLeaseInput,
      {
        userId: "11111111-1111-4111-8111-111111111111",
        userName: "Max",
        takenOverAt: "2026-12-30T10:00:00.000Z",
      },
      true,
    ],
    [humanControlLeaseInput, { userId: "not-a-uuid", userName: "Max", takenOverAt: "bad" }, false],
  ] as const)("handover and checkpoint schemas validate input #%#", (schema, input, ok) => {
    expect(schema.safeParse(input).success).toBe(ok);
  });

  test("incremental delta cursor slices >95% of wire payload and preserves object identity for untouched history", () => {
    const history: AgentMessage[] = Array.from({ length: 98 }, (_, i) => ({
      id: `m${i}:text:0`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Historical message ${i} ${"x".repeat(400)}`,
      at: i + 1,
    }));
    const streamingPrev: AgentMessage[] = [
      ...history,
      {
        id: "m98:tool:0",
        role: "tool",
        text: "Updated src/app.ts",
        at: 99,
        activity: { name: "edit", status: "running", detail: "working" },
      },
      { id: "m98:text:0", role: "assistant", text: "Streaming part 1", at: 100 },
    ];
    const cursor = settledMessageCursor(streamingPrev);
    expect(cursor).toBe("m97:text:0");

    const updatedFull: AgentMessage[] = [
      ...history.map((m) => ({ ...m })),
      {
        id: "m98:tool:0",
        role: "tool",
        text: "Updated src/app.ts",
        at: 99,
        activity: { name: "edit", status: "completed", detail: "done" },
      },
      { id: "m98:text:0", role: "assistant", text: "Streaming part 1 + part 2", at: 100 },
    ];
    const sliced = sliceIncrementalMessages(updatedFull, cursor);
    expect(sliced.incremental).toBe(true);
    expect(sliced.messages).toHaveLength(2);
    const fullBytes = JSON.stringify(updatedFull).length;
    const deltaBytes = JSON.stringify(sliced.messages).length;
    expect(deltaBytes / fullBytes).toBeLessThan(0.05);

    const merged = mergeIncrementalMessages(
      streamingPrev,
      sliced.messages,
      sliced.afterMessageId,
      sliced.incremental,
    );
    expect(merged).toHaveLength(100);
    // Untouched historical messages keep exact object identity for Solid 2 fine-grained updates.
    expect(merged[0]).toBe(streamingPrev[0]);
    expect(merged[97]).toBe(streamingPrev[97]);
    expect(merged[98]?.activity?.status).toBe("completed");
    expect(merged[99]?.text).toBe("Streaming part 1 + part 2");

    // On checkpoint rewind (cursor disappeared), server falls back to full list cleanly.
    const rewound = sliceIncrementalMessages(updatedFull.slice(0, 10), cursor);
    expect(rewound.incremental).toBeUndefined();
    expect(rewound.messages).toHaveLength(10);
  });
});
