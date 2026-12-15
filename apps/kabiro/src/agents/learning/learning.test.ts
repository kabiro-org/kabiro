import { describe, expect, test } from "bun:test";
import { LearningResultRejected, validateLearningResult } from "#domain/learning";
import { runtimeLearningMcpToken } from "#domain/runtime";
import { sampleWorkCases, sampleWorkResult } from "../../../../../test/fixtures/learning";
import { fixtureValue } from "../../../../../test/fixtures/value";
import {
  buildRepoAuditPrompt,
  buildWorkReviewPrompt,
  createLearningMcpEndpoint,
  createOpenCodeLearningRunner,
} from "./runner";
import { learningRejectionReason } from "./support";

const must = <T>(v: T | undefined) => fixtureValue(v, "fixture");

function mcpPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("OpenCode learning runner & MCP endpoint", () => {
  test("authenticates learning_report MCP, returns actionable error on invalid payload, and resolves on valid report", async () => {
    const secret = "test-learning-mcp-secret";
    const attemptID = "10000000-0000-4000-8000-000000000099";
    const generation = 1;
    const token = runtimeLearningMcpToken(secret, attemptID, generation);
    const endpoint = createLearningMcpEndpoint(secret);
    const cases = sampleWorkCases();
    const reportPromise = endpoint.register(attemptID, generation, "work", cases);
    const url = `https://kabiro.internal/internal/learning/${attemptID}`;

    // Rejects browser Origin and bad/missing token
    expect(
      (await endpoint.handle(mcpPost(url, {}, { origin: "https://evil.example" }), attemptID))
        .status,
    ).toBe(403);
    expect(
      (await endpoint.handle(mcpPost(url, {}, { authorization: "Bearer wrong" }), attemptID))
        .status,
    ).toBe(401);

    // Invalid evidence returns isError: true so OpenCode can fix and retry in-session
    const badResult = sampleWorkResult(cases);
    must(badResult.cases[0]).evidenceIds = ["invented:id"];
    const badResp = await endpoint.handle(
      mcpPost(
        url,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "learning_report", arguments: badResult },
        },
        { authorization: `Bearer ${token}` },
      ),
      attemptID,
    );
    expect(badResp.status).toBe(200);
    const badJson = (await badResp.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(badJson.result?.isError).toBe(true);
    expect(badJson.result?.content?.[0]?.text).toContain("unobserved evidence");
    expect(endpoint.getResult(attemptID)).toBeNull();

    // Valid report resolves reportPromise and stores result
    const validResult = sampleWorkResult(cases);
    const okResp = await endpoint.handle(
      mcpPost(
        url,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "learning_report", arguments: validResult },
        },
        { authorization: `Bearer ${token}` },
      ),
      attemptID,
    );
    expect(okResp.status).toBe(200);
    expect(await reportPromise).toEqual(validResult);
    expect(endpoint.getResult(attemptID)).toEqual(validResult);
    endpoint.unregister(attemptID);
    expect(endpoint.getResult(attemptID)).toBeNull();
  });

  test("prompt builders include polyglot enforcement ladder, git delta anchor, and dedup ledger", () => {
    const cases = sampleWorkCases();
    const prior = [
      { title: "Already dismissed rule", target: "guardrail", state: "dismissed", decidedAt: null },
    ];
    const workPrompt = buildWorkReviewPrompt(cases, prior, "abc1234567890");
    expect(workPrompt).toContain('Target "guardrail"');
    expect(workPrompt).toContain("Already dismissed rule");
    expect(workPrompt).toContain("kabiro_learning_learning_report");

    const auditPrompt = buildRepoAuditPrompt("def9876543210", {
      lastAuditCommitSha: "aaa1111111111",
      lastAuditAt: "2026-12-10T00:00:00.000Z",
      mergedSinceLastAudit: 11,
      signals: [
        {
          kind: "candidate-review",
          id: "review:1",
          commitSha: "def9876543210",
          summary: "Missing CancellationToken forwarding",
        },
      ],
      priorProposals: prior,
    });
    expect(auditPrompt).toContain("git log aaa1111111111..HEAD --stat");
    expect(auditPrompt).toContain("Missing CancellationToken forwarding");
    expect(auditPrompt).toContain("Already dismissed rule");
  });

  test("learning runner cleans up AbortSignal listeners per tick and fails fast on crashed sessions", async () => {
    const secret = "test-learning-runner-secret";
    const attemptID = "10000000-0000-4000-8000-000000000077";
    const reviewId = "10000000-0000-4000-8000-000000000088";
    const projectId = "10000000-0000-4000-8000-000000000001";
    const validResult = { cases: [], findings: [], proposals: [] };
    const jsonResp = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    const runScenario = (onActive: () => Promise<Response> | Response) => {
      const mcp = createLearningMcpEndpoint(secret);
      const fakeDatabase = {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [{ state: "ready", failure: null }],
            }),
          }),
        },
      } as unknown as Parameters<typeof createOpenCodeLearningRunner>[0]["database"];
      const runner = createOpenCodeLearningRunner({
        database: fakeDatabase,
        runtime: {
          startLearning: async () => ({ id: attemptID, generation: 1, state: "ready" }),
          stop: async () => {},
        },
        hub: {
          connected: () => true,
          waitForUpdate: async () => {},
          request: async (_id, _channel, req, path) => {
            const pathname = new URL(`http://opencode.runtime${path ?? ""}`).pathname;
            if (pathname === "/api/model") return jsonResp({ data: [{ id: "m1" }] });
            if (pathname === "/api/location")
              return jsonResp({ directory: "/workspace", project: { directory: "/workspace" } });
            if (pathname === "/api/experimental/mcp/kabiro_learning" && req.method === "PUT")
              return new Response(null, { status: 204 });
            if (pathname === "/api/mcp")
              return jsonResp({
                data: [{ name: "kabiro_learning", status: { status: "connected" } }],
              });
            if (pathname === "/api/session" && req.method === "POST")
              return jsonResp({ id: `ses_kabiro_learning_${reviewId.replaceAll("-", "")}` });
            if (pathname.endsWith("/prompt") && req.method === "POST") return jsonResp({});
            if (pathname === "/api/session/active") return await onActive();
            throw new Error(`Unexpected OpenCode request: ${req.method} ${pathname}`);
          },
        },
        mcp,
        usage: {
          preparePersonal: async () => {},
          settlePersonal: async () => {},
        } as unknown as Parameters<typeof createOpenCodeLearningRunner>[0]["usage"],
        signingKey: secret,
        connectorURL: "wss://kabiro.internal/internal/runtime-connect",
        pollIntervalMs: 5,
      });
      return {
        mcp,
        run: () =>
          runner({
            reviewId,
            projectId,
            actorId: "10000000-0000-4000-8000-000000000002",
            kind: "repo-audit",
            commitSha: "abc1234567890",
            modelId: "m1",
            modelConnection: null,
            cases: [],
            priorProposals: [],
            auditContext: {
              lastAuditCommitSha: null,
              lastAuditAt: null,
              mergedSinceLastAudit: 10,
              signals: [],
              priorProposals: [],
            },
            signal: new AbortController().signal,
          }),
      };
    };

    // 1. Multiple ticks + transient probe failure recovery: abort listeners never accumulate and report resolves cleanly
    let probeCount = 0;
    const listenerCounts = new Map<AbortSignal, { added: number; removed: number }>();
    const origAdd = AbortSignal.prototype.addEventListener;
    const origRemove = AbortSignal.prototype.removeEventListener;
    const { mcp, run } = runScenario(async () => {
      probeCount += 1;
      if (probeCount === 2) throw new Error("transient network blip");
      if (probeCount === 4) {
        const token = runtimeLearningMcpToken(secret, attemptID, 1);
        await mcp.handle(
          mcpPost(
            `https://kabiro.internal/internal/learning/${attemptID}`,
            {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "learning_report", arguments: validResult },
            },
            { authorization: `Bearer ${token}` },
          ),
          attemptID,
        );
      }
      return jsonResp({
        data:
          probeCount >= 5
            ? {}
            : { [`ses_kabiro_learning_${reviewId.replaceAll("-", "")}`]: { type: "running" } },
      });
    });
    AbortSignal.prototype.addEventListener = function (
      this: AbortSignal,
      ...args: Parameters<AbortSignal["addEventListener"]>
    ) {
      if (args[0] === "abort") {
        const entry = listenerCounts.get(this) ?? { added: 0, removed: 0 };
        entry.added += 1;
        listenerCounts.set(this, entry);
      }
      return origAdd.apply(this, args);
    };
    AbortSignal.prototype.removeEventListener = function (
      this: AbortSignal,
      ...args: Parameters<AbortSignal["removeEventListener"]>
    ) {
      if (args[0] === "abort") {
        const entry = listenerCounts.get(this) ?? { added: 0, removed: 0 };
        entry.removed += 1;
        listenerCounts.set(this, entry);
      }
      return origRemove.apply(this, args);
    };
    try {
      const result = await run();
      expect(result).toEqual(validResult);
      expect(probeCount).toBeGreaterThanOrEqual(4);
      const pollSignal = [...listenerCounts.values()].find((entry) => entry.added >= 4);
      expect(pollSignal).toBeDefined();
      expect(pollSignal?.removed).toBe(pollSignal?.added);
    } finally {
      AbortSignal.prototype.addEventListener = origAdd;
      AbortSignal.prototype.removeEventListener = origRemove;
    }

    // 2. Three consecutive probe failures fail fast instead of spinning until timeout
    let failCount = 0;
    const crashing = runScenario(() => {
      failCount += 1;
      throw new Error("connection refused");
    });
    await expect(crashing.run()).rejects.toThrow(/unreachable/i);
    expect(failCount).toBe(3);

    // 3. Terminal 404 fails immediately on first probe
    let notFoundCount = 0;
    const notFound = runScenario(() => {
      notFoundCount += 1;
      return jsonResp({ error: "session not found" }, 404);
    });
    await expect(notFound.run()).rejects.toThrow(/unreachable/i);
    expect(notFoundCount).toBe(1);
  });
});

describe("learningRejectionReason", () => {
  const generic =
    "The learning review did not match the evidence it was given, so it was discarded.";

  test.each([
    "Work review must account for every admitted case exactly once",
    "Unknown work review case",
    "Work review cited unobserved evidence",
    "Missing work evidence cannot establish a review verdict",
    "A learning finding needs observed work",
    "An improvement edit must change its declared target",
    "An improvement edit must name an observed exact revision and text",
    "Repository audit must not emit work-case verdicts",
    "Repository audit findings and proposals must not reference work cases",
    "Repository audit must cite valid repository paths or structured evidence IDs",
    "Repository audit proposals cannot attach direct settings edits",
    "The learning agent finished without calling learning_report",
  ])("retains allowed predicate: %s", (msg) => {
    const cause = new LearningResultRejected(msg, { cause: new Error("PRIVATE-CAUSE") });
    cause.stack = "PRIVATE-STACK";
    expect(learningRejectionReason(cause, generic)).toBe(`${generic} Diagnostic: ${msg}.`);
  });

  test.each([
    new LearningResultRejected("PRIVATE"),
    new LearningResultRejected("Work review cited unobserved evidence PRIVATE"),
    new Error("Work review cited unobserved evidence"),
    { name: "LearningResultRejected", message: "Work review cited unobserved evidence" },
    null,
  ])("suppresses unapproved cause: %o", (cause) => {
    expect(learningRejectionReason(cause, generic)).toBe(generic);
  });

  test("wraps validateLearningResult rejection cleanly", () => {
    const cases = sampleWorkCases();
    const val = sampleWorkResult(cases);
    must(val.cases[0]).evidenceIds = ["PRIVATE-UNOBSERVED"];
    let rejected: unknown;
    try {
      validateLearningResult(val, cases, "work");
    } catch (cause) {
      rejected = cause;
    }
    expect(rejected).toBeInstanceOf(LearningResultRejected);
    expect(learningRejectionReason(rejected, generic)).toBe(
      `${generic} Diagnostic: Work review cited unobserved evidence.`,
    );
  });
});
