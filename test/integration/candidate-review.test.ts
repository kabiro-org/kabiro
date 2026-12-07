import { expect, test } from "bun:test";
import type { DatabaseTransaction } from "#db/client";
import { candidateReviewPermissions } from "#domain/conversation/candidate-review";
import { canonicalRequirementContent } from "#domain/requirement/requirement";
import { runtimeBuildBrowserToken } from "#domain/runtime/identity";
import type { createForgejoClient } from "#forge/forge";
import { createBuildBrowserEndpoint } from "../../apps/kabiro/src/agent/browser-endpoint";
import { createCandidateReviewController } from "../../apps/kabiro/src/agent/candidate-review";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createOpenCodeClient } from "../../apps/kabiro/src/agent/opencode-adapter";
import { createReviewAdmission } from "../../apps/kabiro/src/agent/review-admission";
import { createVisualReviewController } from "../../apps/kabiro/src/review/controller";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/runtime/hub";
import { createBuildBrowserFixture as createBuildBrowserController } from "../fixtures/build-browser";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { observe } from "../fixtures/pinned-opencode";

test("direct review admission also waits for exact Verification cleanup and runner revocation", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  let owned: Awaited<ReturnType<typeof candidateReviewFixture>> | undefined;
  let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
  try {
    const f = await candidateReviewFixture(undefined, database);
    owned = f;
    native = await nativeJobsFixture(database, f.projectID);
    const admit = createReviewAdmission(f.database);
    await f.database.client`UPDATE kabiro.verification
      SET state='pending',completed_at=NULL,summary=NULL,runner_id=27,
        runner_uuid=${crypto.randomUUID()},runner_token='owned-unused',
        runner_job_handle='owned-review-job' WHERE id=${f.verificationID}`;
    const attemptID = await native.startVerification(f.verificationID, f.userID);
    expect(native.projectReads).toEqual([
      {
        repository: "https://owned-build.kabiro.invalid/owned/review.git",
        revision: f.commit,
        actorTemplatePath: nativeProjectTemplate.path,
      },
    ]);
    const [provision] = await database.client`
      SELECT intent FROM kabiro.substrate_provision WHERE kind='verification' AND runtime_attempt_id=${attemptID}`;
    expect(provision?.["intent"]).toMatchObject({
      repository: "https://owned-build.kabiro.invalid/owned/review.git",
      revision: f.commit,
      actorTemplatePath: nativeProjectTemplate.path,
      projectTemplate: nativeProjectTemplate,
    });
    await f.database.client`UPDATE kabiro.verification
      SET state='succeeded',completed_at=now(),summary='Owned exact CI'
      WHERE id=${f.verificationID}`;
    for (const state of [
      "ready",
      "stop-intended",
      "stopping",
      "cleanup-failed",
      "stopped",
    ] as const) {
      await f.database
        .client`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${attemptID}`;
      await expect(admit(f.changeID, f.reviewID, f.userID)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await f.turns.getByCommand(f.reviewID)).toBeNull();
    }
    await f.database
      .client`UPDATE kabiro.verification SET runner_id=NULL WHERE id=${f.verificationID}`;
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${attemptID}`;
    await expect(admit(f.changeID, f.reviewID, f.userID)).rejects.toMatchObject({
      code: "conflict",
    });
    await f.database.client`UPDATE kabiro.runtime_attempt SET state='stopped'
      WHERE id=${attemptID}`;
    // A state projection cannot stand in for deletion of the original Actor.
    await expect(admit(f.changeID, f.reviewID, f.userID)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await f.turns.getByCommand(f.reviewID)).toBeNull();
    await native.stop(attemptID);
    const [deleted] = await database.client`
      SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt
      WHERE id=${attemptID}`;
    expect(deleted).toEqual({ confirmed: true });
    const accepted = await admit(f.changeID, f.reviewID, f.userID);
    expect(accepted.replayed).toBe(false);
    expect((await admit(f.changeID, f.reviewID, f.userID)).turn.id).toBe(accepted.turn.id);
    // A retained admission from an older process still revalidates cleanup
    // before native dispatch. Reuse its exact Turn after confirmation.
    const claimed = await f.turns.claimPending(accepted.turn.id);
    if (!claimed?.ownerToken) throw new Error("Missing owned pending review");
    await f.database
      .client`UPDATE kabiro.verification SET runner_id=27 WHERE id=${f.verificationID}`;
    expect(await f.turns.beginDispatch(claimed.id, claimed.ownerToken)).toBeNull();
    await f.database
      .client`UPDATE kabiro.verification SET runner_id=NULL WHERE id=${f.verificationID}`;
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${attemptID}`;
    expect(await f.turns.beginDispatch(claimed.id, claimed.ownerToken)).toBeNull();
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
    expect((await f.turns.beginDispatch(claimed.id, claimed.ownerToken))?.id).toBe(claimed.id);
    expect(f.requests()).toBe(0);
  } finally {
    try {
      await native?.close();
      await database.client.end({ timeout: 0 });
      await host.dispose();
    } finally {
      owned?.restoreEnvironment();
    }
  }
});

test("a queued review rechecks original Actor deletion immediately before dispatch", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  let owned: Awaited<ReturnType<typeof candidateReviewFixture>> | undefined;
  let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
  try {
    const f = await candidateReviewFixture(undefined, database);
    owned = f;
    const accepted = await createReviewAdmission(database)(f.changeID, f.reviewID, f.userID);
    const claimed = await f.turns.claimPending(accepted.turn.id);
    if (!claimed?.ownerToken) throw new Error("Missing owned pending review");
    native = await nativeJobsFixture(database, f.projectID);
    await database.client`UPDATE kabiro.verification SET state='pending',completed_at=NULL,
      runner_uuid=${crypto.randomUUID()},runner_token='owned-unused',
      runner_job_handle='owned-queued-review-job' WHERE id=${f.verificationID}`;
    const attemptID = await native.startVerification(f.verificationID, f.userID);
    expect(native.projectReads).toEqual([
      {
        repository: "https://owned-build.kabiro.invalid/owned/review.git",
        revision: f.commit,
        actorTemplatePath: nativeProjectTemplate.path,
      },
    ]);
    await database.client`UPDATE kabiro.verification SET state='succeeded',completed_at=now()
      WHERE id=${f.verificationID}`;
    await database.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
    expect(await f.turns.beginDispatch(claimed.id, claimed.ownerToken)).toBeNull();
    expect(f.requests()).toBe(0);
    await native.stop(attemptID);
    expect((await f.turns.beginDispatch(claimed.id, claimed.ownerToken))?.id).toBe(claimed.id);
    expect(f.requests()).toBe(0);
  } finally {
    try {
      await native?.close();
      await database.client.end({ timeout: 0 });
      await host.dispose();
    } finally {
      owned?.restoreEnvironment();
    }
  }
});

function sourceFixture(ui = false) {
  const path = ui ? "src/app.tsx" : "src/sum.ts";
  const before = "export const sum = (a, b) => a - b;\n";
  const after = "export const sum = (a, b) => a + b;\n";
  const refs: string[] = [];
  const forge = {
    listFiles: async (_repository: unknown, ref: string) => {
      refs.push(ref);
      return [{ path, sha: ref.charAt(0).repeat(40), size: 100 }];
    },
    getFile: async (_repository: unknown, file: string, ref: string) => {
      expect(file).toBe(path);
      refs.push(ref);
      return ref === "a".repeat(40) ? before : after;
    },
  } as unknown as ReturnType<typeof createForgejoClient>;
  return { path, refs, forge };
}
const passed = {
  verdict: "passed" as const,
  summary: "Correct addition.",
  criteria: [
    {
      criterion: 1,
      status: "passed" as const,
      evidence: "The immutable candidate adds both operands.",
    },
  ],
  findings: [],
  ui: "not-applicable" as const,
};

test("review execution receipts bind the candidate and never grant source or App coverage", async () => {
  const f = await candidateReviewFixture();
  const source = sourceFixture();
  const controller = createCandidateReviewController(f.database, source.forge);
  try {
    const turn = await f.activeReview();
    const result = await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_execution", arguments: { section: "receipts" } },
      "execution-receipts",
    );
    const text = result.content.find((item) => item.type === "text");
    if (text?.type !== "text") throw new Error("Missing execution receipts");
    const receipt = JSON.parse(text.text.split("\nReview evidence ID:")[0] ?? "");
    expect(receipt.candidate).toBe(f.commit);
    expect(receipt.commits).toContainEqual(
      expect.objectContaining({
        id: f.initial.id,
        commit: f.commit,
        observedRemote: f.commit,
        state: "succeeded",
      }),
    );
    expect(receipt.limits).toContain("not an exhaustive");
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        { name: "review_report", arguments: passed },
        "receipts-are-not-source-coverage",
      ),
    ).rejects.toThrow();
    await f.controller().stop(f.changeID);
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        { name: "review_execution", arguments: { section: "receipts" } },
        "execution-after-stop",
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  } finally {
    await f.dispose();
  }
});

test.each([true, false])(
  "an ended browser retains current review source/report authority without App authority, cleanup confirmed=%s",
  async (cleanupConfirmed) => {
    const f = await candidateReviewFixture();
    const source = sourceFixture(true);
    const review = createCandidateReviewController(f.database, source.forge);
    const secret = "owned-review-browser-failure";
    const browser = createBuildBrowserController(f.database, f.hub, secret);
    let closeUnavailable = !cleanupConfirmed;
    let browserCalls = 0;
    try {
      const turn = await f.activeReview();
      f.hub.parentOperation = async (_attempt, payload, beforeSend) => {
        await beforeSend?.(() => {});
        if (payload.action === "browser-call") {
          browserCalls++;
          throw new RuntimeParentOperationError(
            "browser-call",
            "browser App proxy did not become ready within five seconds",
          );
        }
        if (closeUnavailable) throw new Error("Owned cleanup response unavailable");
        return {};
      };
      const grant = await browser.prepare(turn.id, turn.ownerToken);
      const admitted = await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
      if (!admitted) throw new Error("Missing owned review grant");
      await review.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario",
          arguments: {
            id: "app-unavailable",
            title: "Actual candidate App",
            category: "normal",
            observationKind: "app",
            criterion: 1,
            expected: "Inspect the candidate App",
          },
        },
        "case-before-browser",
      );
      await expect(
        browser.call(
          admitted.session,
          turn.ownerToken,
          { name: "browser_open", arguments: { app: "app" } },
          "failed-open",
        ),
      ).rejects.toThrow("Browser inspection was not confirmed");
      expect(await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`)).toBeNull();
      const endpoint = createBuildBrowserEndpoint(browser, review);
      async function call(name: string, args: unknown, id: string) {
        return endpoint(
          new Request("https://kabiro.invalid/internal/build-browser/owned", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${runtimeBuildBrowserToken(secret, f.attemptID, 1)}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
          { attemptID: f.attemptID, turnID: turn.id },
        );
      }
      const sourceRead = await call("review_read", { path: source.path }, "source-after-browser");
      expect(sourceRead.status).toBe(200);
      expect((await sourceRead.json()).result.isError).not.toBe(true);
      const scenario = await call(
        "review_scenario_result",
        { id: "app-unavailable", status: "unverified", observed: "The App proxy did not start." },
        "unverified-case",
      );
      expect(scenario.status).toBe(200);
      expect((await scenario.json()).result.isError).not.toBe(true);
      const unsafe = await call("review_report", { ...passed, ui: "checked" }, "cannot-pass");
      expect(unsafe.status).toBe(200);
      expect((await unsafe.json()).result.isError).toBe(true);
      expect((await f.review())?.result).toBeNull();
      const incomplete = await call(
        "review_report",
        {
          ...passed,
          verdict: "incomplete",
          summary: "Source was inspected; the candidate App could not be inspected.",
          criteria: [{ criterion: 1, status: "unverified", evidence: "App proxy startup failed." }],
          ui: "unverified",
        },
        "retain-incomplete",
      );
      expect(incomplete.status).toBe(200);
      expect((await incomplete.json()).result.isError).not.toBe(true);
      expect((await f.review())?.result).toMatchObject({ verdict: "incomplete", ui: "unverified" });
      expect((await call("browser_snapshot", {}, "no-app-authority")).status).toBe(403);
      expect(browserCalls).toBe(1);
      await f.turns.settle(
        turn.id,
        turn.ownerToken,
        "completed",
        "Owned incomplete review retained",
      );
      expect((await call("review_read", { path: source.path }, "settled-turn")).status).toBe(403);
    } finally {
      closeUnavailable = false;
      const [current] = await f.database.client<{ turn_id: string | null }[]>`
        SELECT turn_id FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
      if (current?.turn_id) await browser.closeTurn(current.turn_id);
      await f.dispose();
    }
  },
);

async function observedCases(
  controller: ReturnType<typeof createCandidateReviewController>,
  turn: { id: string; ownerToken: string },
  path: string,
  context?: Parameters<typeof controller.observeBrowser>[4]["structuredContent"],
) {
  for (const [index, category] of (["normal", "boundary"] as const).entries()) {
    const id = `case-${index}`;
    await controller.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_scenario",
        arguments: {
          id,
          title: category === "normal" ? "Ordinary sum" : "Zero boundary",
          category,
          observationKind: context ? "app" : "source",
          criterion: 1,
          expected: "Adds operands correctly",
        },
      },
      `start-${id}`,
    );
    await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_read", arguments: { path } },
      `source-${id}`,
    );
    if (context)
      await controller.observeBrowser(
        turn.id,
        turn.ownerToken,
        { name: "browser_snapshot", arguments: {} },
        `browser-${id}`,
        { structuredContent: context, content: [{ type: "text", text: "Observed the App." }] },
      );
    await controller.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_scenario_result",
        arguments: {
          id,
          status: "passed",
          observed: "Expected sum follows from the observed candidate",
        },
      },
      `end-${id}`,
    );
  }
}

test("independent review freezes the exact candidate and the original Coding configuration", async () => {
  const f = await candidateReviewFixture();
  try {
    const before = await f.database.client`SELECT state,epoch::text,turn_id,updated_at::text
      FROM kabiro.change_writer WHERE change_id=${f.changeID}`;
    const aborting = {
      ...f.database,
      client: new Proxy(f.database.client, {
        get(client, key, receiver) {
          if (key !== "begin") return Reflect.get(client, key, receiver);
          return (work: (sql: DatabaseTransaction) => Promise<unknown>) =>
            client.begin(async (sql) => {
              await work(sql);
              const [recorded] = await sql`SELECT review.turn_id,intent.session_id,intent.bootstrap,
              intent.runtime_attempt_id
              FROM kabiro.candidate_review review
              JOIN kabiro.change_agent_turn_intent intent ON intent.turn_id=review.turn_id
              WHERE review.id=${f.reviewID}`;
              expect(recorded).toMatchObject({
                session_id: `ses_kabiro_review_${f.reviewID.replaceAll("-", "")}`,
                bootstrap: true,
                runtime_attempt_id: null,
              });
              throw new Error("Owned review admission rollback");
            });
        },
      }),
    };
    await expect(createReviewAdmission(aborting)(f.changeID, f.reviewID, f.userID)).rejects.toThrow(
      "Owned review admission rollback",
    );
    expect(await f.turns.getByCommand(f.reviewID)).toBeNull();
    expect((await f.review())?.turnID).toBeNull();
    expect(
      await f.database.client`SELECT state,epoch::text,turn_id,updated_at::text
      FROM kabiro.change_writer WHERE change_id=${f.changeID}`,
    ).toEqual(before);
    expect(f.requests()).toBe(0);
    const admission = createReviewAdmission(f.database);
    const a = await admission(f.changeID, f.reviewID, f.userID);
    const b = await admission(f.changeID, f.reviewID, f.userID);
    expect(a.turn.id).toBe(b.turn.id);
    expect(a.turn.authority).toMatchObject({
      mode: "build",
      modelId: buildModelID,
      codingReasoning: "medium",
      review: {
        commitSha: f.commit,
        baseSha: "a".repeat(40),
        verificationId: f.verificationID,
        reviewId: f.reviewID,
      },
    });
    const [intent] = await f.database.client<{ session: string; text: string }[]>`
      SELECT session_id AS session,prompt_text AS text FROM kabiro.change_agent_turn_intent WHERE turn_id=${a.turn.id}`;
    expect(intent?.session).not.toBe(f.sessionID);
    expect(intent?.text).toContain("independent candidate reviewer");
    expect(intent?.text).toContain(`Successful protected Forgejo Verification ${f.verificationID}`);
    await expect(
      createChangeAdmission(f.database, buildModelID).admit(f.changeID, f.userID, {
        kind: "change-prompt",
        commandId: crypto.randomUUID(),
        text: "Do not race the reviewer.",
      }),
    ).rejects.toThrow();
  } finally {
    await f.dispose();
  }
});

test("review source comes only from immutable Git refs and a report needs observed evidence", async () => {
  const f = await candidateReviewFixture();
  const source = sourceFixture();
  const controller = createCandidateReviewController(f.database, source.forge);
  try {
    const turn = await f.activeReview();
    const call = (name: string, args: unknown, id: string | number) =>
      controller.call(turn.id, turn.ownerToken, { name, arguments: args }, id);
    await expect(call("review_report", passed, 1)).rejects.toThrow("source evidence");
    const diff = await call("review_diff", { path: source.path }, 2);
    expect(JSON.stringify(diff)).toContain("+export const sum = (a, b) => a + b");
    expect(source.refs.every((ref) => [f.commit, "a".repeat(40)].includes(ref))).toBe(true);
    await expect(call("review_report", passed, "no-cases")).rejects.toThrow("normal coverage");
    await observedCases(controller, turn, source.path);
    await expect(
      call("review_report", { ...passed, criteria: [{ ...passed.criteria[0], criterion: 2 }] }, 3),
    ).rejects.toThrow("every approved");
    await call("review_report", passed, 4);
    expect((await f.review())?.state).toBe("running");
    await call("review_report", passed, 4);
    await expect(
      call("review_report", { ...passed, summary: "Changed report" }, 5),
    ).rejects.toThrow("immutable");
    await expect(call("review_diff", { path: source.path }, 6)).rejects.toThrow("already recorded");
    await f.controller().stop(f.changeID);
    await expect(call("review_report", passed, 7)).rejects.toThrow();
    expect((await f.review())?.state).not.toBe("passed");
  } finally {
    await f.dispose();
  }
});

test("literal source search is revision-bound, paginated, cached and never searches the checkout", async () => {
  const f = await candidateReviewFixture();
  let reads = 0;
  const forge = {
    listFiles: async () => [
      { path: "files", sha: "f".repeat(40), size: 20 },
      { path: "src/guard.ts", sha: "c".repeat(40), size: 1_000_000 },
      { path: "src/other.ts", sha: "b".repeat(40), size: 100 },
      { path: "src/image.bin", sha: "e".repeat(40), size: 10 },
    ],
    getFile: async (_repo: unknown, path: string, ref: string) => {
      reads++;
      expect([f.commit, "a".repeat(40)]).toContain(ref);
      if (path === "src/image.bin") return "\0image";
      return path === "src/guard.ts"
        ? Array.from({ length: 100 }, (_, i) => `guard ${i} ${"x".repeat(900)}`).join("\n")
        : "guard [literal]\n";
    },
  } as unknown as ReturnType<typeof createForgejoClient>;
  const controller = createCandidateReviewController(f.database, forge);
  try {
    const turn = await f.activeReview();
    const search = async (arguments_: Record<string, unknown>, id: string) => {
      const output = await controller.call(
        turn.id,
        turn.ownerToken,
        { name: "review_search", arguments: { query: "guard", pathPrefix: "src/", ...arguments_ } },
        id,
      );
      return JSON.parse((output.content[0] as { text: string }).text);
    };
    const first = await search({}, "first");
    expect(first.commit).toBe(f.commit);
    expect(first.matches.length).toBeGreaterThan(0);
    expect(first.nextOffset).toBe(0);
    expect(first.nextLine).toBeGreaterThan(1);
    const again = await search({}, "again");
    expect(again.matches).toEqual(first.matches);
    expect(reads).toBe(1);
    const literal = await search({ query: "[literal]", pathPrefix: "files" }, "literal");
    expect(literal.matches).toEqual([{ path: "files", line: 1, text: "guard [literal]" }]);
    const next = await search({ offset: first.nextOffset, startLine: first.nextLine }, "next");
    expect(next.matches[0].line).toBeGreaterThan(first.matches.at(-1).line);
    await expect(search({ revision: "previous" }, "absent")).rejects.toThrow("no previous");
    await f.controller().stop(f.changeID);
    await expect(search({}, "stale-cache")).rejects.toThrow();
  } finally {
    await f.dispose();
  }
});

async function findingFixture(coverage = true) {
  const f = await candidateReviewFixture();
  const source = sourceFixture();
  const controller = createCandidateReviewController(f.database, source.forge);
  const proposal = {
    ...passed,
    verdict: "changes-requested" as const,
    findings: [
      {
        severity: "blocking" as const,
        title: "Suspected wrong addition",
        explanation: "The operation might subtract.",
        reproduction: "Call sum(2,3).",
      },
    ],
  };
  try {
    const discovery = await f.activeReview();
    if (coverage) await observedCases(controller, discovery, source.path);
    else
      await controller.call(
        discovery.id,
        discovery.ownerToken,
        { name: "review_read", arguments: { path: source.path } },
        "discovery",
      );
    await controller.call(
      discovery.id,
      discovery.ownerToken,
      { name: "review_report", arguments: proposal },
      "report",
    );
    await f.turns.settle(
      discovery.id,
      discovery.ownerToken,
      "completed",
      proposal.summary,
      async (sql) => {
        await sql`UPDATE kabiro.candidate_review SET state='changes-requested',completed_at=now() WHERE id=${f.reviewID}`;
        await sql`UPDATE kabiro.change_agent_session SET state='committed' WHERE change_id=${f.changeID}`;
      },
    );
    const checkID = crypto.randomUUID();
    await f.database.client`INSERT INTO kabiro.candidate_review(
      id,verification_id,ordinal,change_id,commit_sha,base_sha,created_by,finding_source_id)
      VALUES(${checkID},${f.verificationID},2,${f.changeID},${f.commit},${"a".repeat(40)},${f.userID},${f.reviewID})`;
    const checker = await f.activeReview(checkID);
    return { ...f, source, reviewer: controller, checkID, checker, proposal };
  } catch (cause) {
    await f.dispose();
    throw cause;
  }
}

test.each(["confirmed", "dismissed", "unresolved"] as const)(
  "a fresh finding checker records %s without repeating full review or mutating discovery",
  async (status) => {
    const f = await findingFixture();
    try {
      const original = await f.review();
      const tools = await f.reviewer.tools(f.checker.id);
      expect(tools.map((tool) => tool.name)).toContain("review_finding_report");
      expect(tools.map((tool) => tool.name)).not.toContain("review_report");
      const call = (name: string, arguments_: unknown, id: string) =>
        f.reviewer.call(f.checker.id, f.checker.ownerToken, { name, arguments: arguments_ }, id);
      const check = {
        summary: `Independent investigation: ${status}.`,
        checks: [
          {
            finding: 1,
            status,
            evidence: "The inspected candidate guard establishes the conditions.",
            evidenceIds: ["source:string:own-read"],
          },
        ],
      };
      await expect(call("review_report", passed, "wrong-phase")).rejects.toThrow("phase");
      if (status !== "unresolved")
        await expect(call("review_finding_report", check, "unobserved")).rejects.toThrow(
          "observations",
        );
      await call("review_read", { path: f.source.path }, "own-read");
      await call("review_finding_report", check, "checked");
      await call("review_finding_report", check, "checked");
      expect((await f.review(f.checkID))?.result).toMatchObject({
        verdict:
          status === "confirmed"
            ? "changes-requested"
            : status === "dismissed"
              ? "passed"
              : "incomplete",
      });
      expect((await f.review(f.checkID))?.state).toBe("running");
      expect(await f.review()).toEqual(original);
      await expect(
        call("review_finding_report", { ...check, summary: "Rewritten" }, "rewrite"),
      ).rejects.toThrow("immutable");
      await expect(call("review_read", { path: f.source.path }, "after-report")).rejects.toThrow(
        "already recorded",
      );
    } finally {
      await f.dispose();
    }
  },
);

test("finding evidence refusals identify inventory mixed with valid candidate reads", async () => {
  const f = await findingFixture();
  try {
    const original = await f.review();
    const call = (name: string, arguments_: unknown, id: string | number) =>
      f.reviewer.call(f.checker.id, f.checker.ownerToken, { name, arguments: arguments_ }, id);
    await call("review_files", {}, 5);
    await call("review_read", { path: f.source.path }, 3);
    await call("review_read", { path: f.source.path, revision: "base" }, 2);
    const report = (evidenceIds: string[]) => ({
      summary: "The independently inspected candidate confirms the proposed blocker.",
      checks: [
        {
          finding: 1,
          status: "confirmed",
          evidence: "Relevant candidate source was read independently.",
          evidenceIds,
        },
      ],
    });
    for (const [ids, diagnostic] of [
      [["source:number:3", "source:number:5"], '"source:number:5" is inventory from review_files'],
      [
        ["source:number:3", "source:number:2"],
        '"source:number:2" is not current-candidate evidence',
      ],
      [
        ["source:number:3", "source:string:foreign"],
        '"source:string:foreign" was not recorded in this review',
      ],
      [[], "No evidence IDs were supplied"],
    ] as const) {
      await expect(
        call("review_finding_report", report([...ids]), `rejected-${diagnostic}`),
      ).rejects.toThrow(diagnostic);
      expect((await f.review(f.checkID))?.result).toBeNull();
      expect(await f.review()).toEqual(original);
    }
    await call("review_finding_report", report(["source:number:3"]), "confirmed");
    const recorded = (await f.review(f.checkID))?.result;
    expect(recorded).toMatchObject({ verdict: "changes-requested" });
    expect((recorded as typeof f.proposal).findings).toHaveLength(1);
    expect(await f.review()).toEqual(original);
  } finally {
    await f.dispose();
  }
});

test("dismissing all findings cannot invent missing discovery coverage", async () => {
  const f = await findingFixture(false);
  try {
    await f.reviewer.call(
      f.checker.id,
      f.checker.ownerToken,
      { name: "review_read", arguments: { path: f.source.path } },
      "guard",
    );
    await f.reviewer.call(
      f.checker.id,
      f.checker.ownerToken,
      {
        name: "review_finding_report",
        arguments: {
          summary: "The suspicion was unfounded.",
          checks: [
            {
              finding: 1,
              status: "dismissed",
              evidence: "Source proves addition.",
              evidenceIds: ["source:string:guard"],
            },
          ],
        },
      },
      "checked",
    );
    expect((await f.review(f.checkID))?.result).toMatchObject({ verdict: "incomplete" });
  } finally {
    await f.dispose();
  }
});

test("a focused finding check preserves the original QA recording and chapters", async () => {
  const f = await findingFixture();
  const recordingID = crypto.randomUUID();
  try {
    await f.database.client`INSERT INTO kabiro.review_media(
      id,change_id,review_id,kind,commit_sha,state,byte_length,sha256,duration_ms)
      VALUES(${recordingID},${f.changeID},${f.reviewID},'recording',${f.commit},'complete',8,${"a".repeat(64)},1000)`;
    const actions: string[] = [];
    f.hub.parentOperation = async (_attempt, operation, authorize) => {
      await authorize?.(() => {});
      actions.push(operation.action);
      const scope = JSON.parse(String(operation["data"]));
      return {
        data: JSON.stringify({
          content: [{ type: "text", text: "Observed the exact candidate" }],
          structuredContent: {
            sessionId: scope.sessionId,
            turnId: f.checker.id,
            runtimeAttemptId: f.attemptID,
            generation: 1,
            app: "app",
            headCommit: f.commit,
            workingTreeModified: false,
            observedAt: new Date().toISOString(),
          },
        }),
      };
    };
    const browser = createBuildBrowserController(f.database, f.hub, "owned-finding-browser");
    const grant = await browser.prepare(f.checker.id, f.checker.ownerToken);
    const authorized = await browser.authorize(grant.sessionID, `Bearer ${grant.bearer}`);
    if (!authorized) throw new Error("Missing focused browser authority");
    await browser.call(
      authorized.session,
      f.checker.ownerToken,
      { name: "browser_open", arguments: { app: "app" } },
      "focused-app",
    );
    expect(actions).toEqual(["browser-call"]);
    const view = await createVisualReviewController(f.database).get(f.changeID, f.userID);
    expect(view.recordingCurrent).toBe(true);
    expect(view.recording?.id).toBe(recordingID);
    expect(view.scenarios).toHaveLength(2);
    expect(
      await f.database.client`SELECT id FROM kabiro.review_media WHERE review_id=${f.checkID}`,
    ).toHaveLength(0);
    await browser.closeTurn(f.checker.id);
  } finally {
    await f.dispose();
  }
});

test("Stop fences a finding checker, including cached source and report publication", async () => {
  const f = await findingFixture();
  try {
    await f.reviewer.call(
      f.checker.id,
      f.checker.ownerToken,
      { name: "review_read", arguments: { path: f.source.path } },
      "guard",
    );
    await f.controller().stop(f.changeID);
    await expect(
      f.reviewer.call(
        f.checker.id,
        f.checker.ownerToken,
        {
          name: "review_finding_report",
          arguments: {
            summary: "Too late.",
            checks: [
              {
                finding: 1,
                status: "confirmed",
                evidence: "Observed source.",
                evidenceIds: ["source:string:guard"],
              },
            ],
          },
        },
        "late",
      ),
    ).rejects.toThrow();
    expect((await f.review(f.checkID))?.result).toBeNull();
  } finally {
    await f.dispose();
  }
});

test.each([false, true])(
  "a focused correction repeats App QA only when the correction changes frontend source: %s",
  async (changesApp) => {
    const f = await candidateReviewFixture();
    const newer = "e".repeat(40);
    const forge = {
      listFiles: async (_repo: unknown, ref: string) => [
        {
          path: "src/app.tsx",
          sha:
            ref === "a".repeat(40)
              ? "a".repeat(40)
              : ref === newer && changesApp
                ? "f".repeat(40)
                : "b".repeat(40),
          size: 100,
        },
        {
          path: "test/app.test.ts",
          sha: ref === newer ? "c".repeat(40) : "d".repeat(40),
          size: 100,
        },
      ],
      getFile: async () => "export const checked = true;\n",
    } as unknown as ReturnType<typeof createForgejoClient>;
    const reviewer = createCandidateReviewController(f.database, forge);
    try {
      const old = await f.activeReview();
      const context = {
        sessionId: crypto.randomUUID(),
        turnId: old.id,
        changeId: f.changeID,
        runtimeAttemptId: f.attemptID,
        generation: 1,
        app: "app",
        headCommit: f.commit,
        workingTreeModified: false,
        observedAt: new Date().toISOString(),
      };
      await reviewer.observeBrowser(
        old.id,
        old.ownerToken,
        { name: "browser_screenshot", arguments: {} },
        "old-screenshot",
        {
          structuredContent: context,
          content: [{ type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" }],
        },
      );
      await observedCases(reviewer, old, "src/app.tsx", context);
      await reviewer.call(
        old.id,
        old.ownerToken,
        {
          name: "review_report",
          arguments: { ...passed, ui: "checked" },
        },
        "old-report",
      );
      await f.turns.settle(
        old.id,
        old.ownerToken,
        "completed",
        "Original App inspected",
        async (sql) => {
          await sql`UPDATE kabiro.candidate_review SET state='passed',completed_at=now() WHERE id=${f.reviewID}`;
          await sql`UPDATE kabiro.change_agent_session SET state='committed' WHERE change_id=${f.changeID}`;
        },
      );
      await f.database.client`INSERT INTO kabiro.change_commit_operation(
        id,change_id,runtime_attempt_id,sequence,branch_name,expected_parent_sha,commit_sha,
        observed_remote_sha,commit_message,idempotency_key,state,created_by,completed_at)
        SELECT ${crypto.randomUUID()},id,runtime_attempt_id,2,branch_name,${f.commit},${newer},${newer},
          'Owned correction',${crypto.randomUUID()},'succeeded',created_by,now() FROM kabiro.change WHERE id=${f.changeID}`;
      const verificationID = crypto.randomUUID();
      const reviewID = crypto.randomUUID();
      await f.database.client`INSERT INTO kabiro.verification(
        id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,completed_at)
        VALUES(${verificationID},${f.changeID},${newer},1,2,${f.userID},'succeeded',now())`;
      await f.database.client`INSERT INTO kabiro.candidate_review(
        id,verification_id,change_id,commit_sha,base_sha,created_by,focus_review_id)
        VALUES(${reviewID},${verificationID},${f.changeID},${newer},${"a".repeat(40)},${f.userID},${f.reviewID})`;
      const turn = await f.activeReview(reviewID);
      await observedCases(reviewer, turn, "test/app.test.ts");
      const report = reviewer.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_report",
          arguments: passed,
        },
        "current-report",
      );
      if (changesApp) await expect(report).rejects.toThrow("actual App review");
      else {
        await report;
        expect((await f.review(reviewID))?.result).toMatchObject({
          verdict: "passed",
          ui: "not-applicable",
        });
      }
      expect((await f.review())?.result).toMatchObject({ verdict: "passed", ui: "checked" });
    } finally {
      await f.dispose();
    }
  },
);

test("frontend review rejects missing, dirty and different-commit screenshots", async () => {
  const f = await candidateReviewFixture();
  const source = sourceFixture(true);
  const controller = createCandidateReviewController(f.database, source.forge);
  try {
    const turn = await f.activeReview();
    await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_diff", arguments: { path: source.path } },
      1,
    );
    const report = { name: "review_report", arguments: passed };
    await expect(controller.call(turn.id, turn.ownerToken, report, 2)).rejects.toThrow(
      "actual App review",
    );
    const checked = { ...report, arguments: { ...passed, ui: "checked" } };
    await expect(controller.call(turn.id, turn.ownerToken, checked, 3)).rejects.toThrow(
      "screenshot",
    );
    const context = {
      sessionId: crypto.randomUUID(),
      turnId: turn.id,
      changeId: f.changeID,
      runtimeAttemptId: f.attemptID,
      generation: 1,
      app: "app",
      headCommit: f.commit,
      workingTreeModified: false,
      observedAt: new Date().toISOString(),
    };
    for (const changed of [{ headCommit: "b".repeat(40) }, { workingTreeModified: true }])
      await expect(
        controller.observeBrowser(
          turn.id,
          turn.ownerToken,
          { name: "browser_screenshot", arguments: {} },
          4,
          {
            structuredContent: { ...context, ...changed },
            content: [{ type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" }],
          },
        ),
      ).rejects.toThrow("clean reviewed commit");
    await controller.observeBrowser(
      turn.id,
      turn.ownerToken,
      { name: "browser_screenshot", arguments: {} },
      5,
      {
        structuredContent: context,
        content: [{ type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" }],
      },
    );
    await observedCases(controller, turn, source.path, context);
    await controller.call(turn.id, turn.ownerToken, checked, 6);
    expect((await f.review())?.result).toMatchObject({ verdict: "passed", ui: "checked" });
    expect(JSON.stringify((await f.review())?.evidence)).toContain("screenshotSHA256");
    expect(JSON.stringify((await f.review())?.evidence)).not.toContain("aGVsbG8=");
  } finally {
    await f.dispose();
  }
});

test("App scenarios retain compact recording positions independently of observation wall time", async () => {
  const f = await candidateReviewFixture();
  const controller = createCandidateReviewController(f.database, sourceFixture(true).forge);
  const browser = createBuildBrowserController(f.database, f.hub, "owned-compact-positions");
  try {
    const turn = await f.activeReview();
    const grant = await browser.prepare(turn.id, turn.ownerToken);
    const cases = [
      { id: "first-app", observedAt: "2020-01-01T00:00:00.000Z", positions: [0, 250] },
      { id: "second-app", observedAt: "2026-01-01T00:00:00.000Z", positions: [750, 1000] },
    ];
    for (const item of cases) {
      await controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario",
          arguments: {
            id: item.id,
            title: item.id,
            category: "normal",
            observationKind: "app",
            criterion: 1,
            expected: "The App retains the draft",
          },
        },
        `start-${item.id}`,
      );
      for (const recordingTimeMs of item.positions)
        await controller.observeBrowser(
          turn.id,
          turn.ownerToken,
          { name: "browser_snapshot", arguments: {} },
          `${item.id}-${recordingTimeMs}`,
          {
            structuredContent: {
              sessionId: grant.sessionID,
              turnId: turn.id,
              runtimeAttemptId: f.attemptID,
              generation: 1,
              app: "app",
              headCommit: f.commit,
              workingTreeModified: false,
              observedAt: item.observedAt,
              recordingTimeMs,
            },
            content: [{ type: "text", text: "The draft remains visible." }],
          },
        );
      await controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario_result",
          arguments: { id: item.id, status: "passed", observed: "The draft remains visible." },
        },
        `end-${item.id}`,
      );
    }
    expect((await f.review())?.evidence).toMatchObject(
      cases.flatMap((item) =>
        item.positions.map((recordingTimeMs) => ({
          scenarioId: item.id,
          context: { sessionId: grant.sessionID, observedAt: item.observedAt, recordingTimeMs },
        })),
      ),
    );
    const scenarios = await f.database.client<
      { id: string; position: number; session: string }[]
    >`SELECT scenario->>'id' AS id,(scenario->>'mediaStartedMs')::float8 AS position,
        scenario->>'mediaSessionId' AS session
      FROM kabiro.candidate_review, LATERAL jsonb_array_elements(scenarios) AS scenario
      WHERE id=${f.reviewID}
      ORDER BY scenario->>'startedAt',scenario->>'id'`;
    expect([...scenarios]).toEqual([
      { id: "first-app", position: 0, session: grant.sessionID },
      { id: "second-app", position: 750, session: grant.sessionID },
    ]);
  } finally {
    await f.dispose();
  }
});

test("a frontend review can cover protected checks with an observed source-only case", async () => {
  const f = await candidateReviewFixture(
    canonicalRequirementContent({
      summary: "Review the App and its protected checks",
      acceptanceCriteria: ["The App behaves correctly", "The protected repository checks pass"],
      nonGoals: [],
    }),
  );
  const source = sourceFixture(true);
  const controller = createCandidateReviewController(f.database, source.forge);
  try {
    const turn = await f.activeReview();
    const context = {
      sessionId: crypto.randomUUID(),
      turnId: turn.id,
      changeId: f.changeID,
      runtimeAttemptId: f.attemptID,
      generation: 1,
      app: "app",
      headCommit: f.commit,
      workingTreeModified: false,
      observedAt: new Date().toISOString(),
    };
    await controller.observeBrowser(
      turn.id,
      turn.ownerToken,
      { name: "browser_screenshot", arguments: {} },
      "candidate-screenshot",
      {
        structuredContent: context,
        content: [{ type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" }],
      },
    );
    await observedCases(controller, turn, source.path, context);
    await controller.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_scenario",
        arguments: {
          id: "protected-checks",
          title: "Protected source checks",
          category: "normal",
          observationKind: "source",
          criterion: 2,
          expected: "The exact verified candidate has relevant protected checks",
        },
      },
      "checks-start",
    );
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario",
          arguments: {
            id: "protected-checks",
            title: "Protected source checks",
            category: "normal",
            observationKind: "app",
            criterion: 2,
            expected: "Cannot replace an active case with a different observation kind",
          },
        },
        "checks-overwrite",
      ),
    ).rejects.toThrow("Finish the current case");
    await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_read", arguments: { path: source.path } },
      "checks-read",
    );
    await controller.observeBrowser(
      turn.id,
      turn.ownerToken,
      { name: "browser_snapshot", arguments: {} },
      "incidental-source-case-app-view",
      {
        structuredContent: { ...context, recordingTimeMs: 5000 },
        content: [{ type: "text", text: "The App remained visible during source inspection" }],
      },
    );
    await controller.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_scenario_result",
        arguments: {
          id: "protected-checks",
          status: "passed",
          observed:
            "Inspected the immutable source; Kabiro already confirmed this exact candidate's CI",
        },
      },
      "checks-result",
    );
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario_result",
          arguments: {
            id: "protected-checks",
            status: "failed",
            observed: "Completed case cannot be mutated",
          },
        },
        "checks-mutate",
      ),
    ).rejects.toThrow("Case is not currently active");
    const [sourceCase] = await f.database.client<
      { kind: string; position: string | null; session: string | null }[]
    >`SELECT scenario->>'observationKind' AS kind,scenario->>'mediaStartedMs' AS position,
        scenario->>'mediaSessionId' AS session
      FROM kabiro.candidate_review, LATERAL jsonb_array_elements(scenarios) AS scenario
      WHERE id=${f.reviewID} AND scenario->>'id'='protected-checks'`;
    expect(sourceCase).toEqual({ kind: "source", position: null, session: null });
    await controller.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_report",
        arguments: {
          ...passed,
          ui: "checked",
          criteria: [
            passed.criteria[0],
            {
              criterion: 2,
              status: "passed",
              evidence: "Exact successful CI and inspected source",
            },
          ],
        },
      },
      "mixed-report",
    );
    expect((await f.review())?.result).toMatchObject({ verdict: "passed" });
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario",
          arguments: {
            id: "after-report",
            title: "Late case",
            category: "normal",
            observationKind: "source",
            criterion: 2,
            expected: "Cannot add scenarios after review report is recorded",
          },
        },
        "after-report",
      ),
    ).rejects.toThrow("Review report is already recorded");
  } finally {
    await f.dispose();
  }
});

test("an App case cannot be closed as passing before its own App observation", async () => {
  const f = await candidateReviewFixture();
  const source = sourceFixture(true);
  const controller = createCandidateReviewController(f.database, source.forge);
  try {
    const turn = await f.activeReview();
    await controller.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_scenario",
        arguments: {
          id: "app-case",
          title: "Actual App behavior",
          category: "normal",
          criterion: 1,
          expected: "The visible App behaves correctly",
        },
      },
      "app-start",
    );
    await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_read", arguments: { path: source.path } },
      "source-only",
    );
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario_result",
          arguments: { id: "app-case", status: "passed", observed: "Only source was inspected" },
        },
        "premature-result",
      ),
    ).rejects.toThrow("actual App observation");
    await controller.observeBrowser(
      turn.id,
      turn.ownerToken,
      { name: "browser_http_observations", arguments: {} },
      "response-metadata-only",
      {
        structuredContent: {
          sessionId: crypto.randomUUID(),
          turnId: turn.id,
          changeId: f.changeID,
          runtimeAttemptId: f.attemptID,
          generation: 1,
          app: "app",
          headCommit: f.commit,
          workingTreeModified: false,
          observedAt: new Date().toISOString(),
        },
        content: [{ type: "text", text: '{"observations":[]}' }],
      },
    );
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario_result",
          arguments: {
            id: "app-case",
            status: "passed",
            observed: "Only prior HTTP metadata was read",
          },
        },
        "metadata-cannot-replace-app-case",
      ),
    ).rejects.toThrow("actual App observation");
    const [row] = await f.database.client<{ active: boolean; status: string | null }[]>`
      SELECT (scenario->>'endedAt') IS NULL AS active,scenario->>'status' AS status
      FROM kabiro.candidate_review, LATERAL jsonb_array_elements(scenarios) AS scenario
      WHERE id=${f.reviewID} AND scenario->>'id'='app-case'`;
    expect(row).toEqual({ active: true, status: null });
    await controller.observeBrowser(
      turn.id,
      turn.ownerToken,
      { name: "browser_snapshot", arguments: {} },
      "actual-app-observation",
      {
        structuredContent: {
          sessionId: crypto.randomUUID(),
          turnId: turn.id,
          changeId: f.changeID,
          runtimeAttemptId: f.attemptID,
          generation: 1,
          app: "app",
          headCommit: f.commit,
          workingTreeModified: false,
          observedAt: new Date().toISOString(),
        },
        content: [{ type: "text", text: "The active case inspected the actual App" }],
      },
    );
    await controller.call(
      turn.id,
      turn.ownerToken,
      {
        name: "review_scenario_result",
        arguments: {
          id: "app-case",
          status: "passed",
          observed: "The App matched its expected state",
        },
      },
      "observed-result",
    );
    const [completed] = await f.database.client<{ active: boolean; status: string }[]>`
      SELECT (scenario->>'endedAt') IS NULL AS active,scenario->>'status' AS status
      FROM kabiro.candidate_review, LATERAL jsonb_array_elements(scenarios) AS scenario
      WHERE id=${f.reviewID} AND scenario->>'id'='app-case'`;
    expect(completed).toEqual({ active: false, status: "passed" });
  } finally {
    await f.dispose();
  }
});

test("source checks cannot replace normal and adverse App coverage for user-facing changes", async () => {
  const f = await candidateReviewFixture();
  const source = sourceFixture(true);
  const controller = createCandidateReviewController(f.database, source.forge);
  try {
    const turn = await f.activeReview();
    await controller.observeBrowser(
      turn.id,
      turn.ownerToken,
      { name: "browser_screenshot", arguments: {} },
      "global-screenshot",
      {
        structuredContent: {
          sessionId: crypto.randomUUID(),
          turnId: turn.id,
          changeId: f.changeID,
          runtimeAttemptId: f.attemptID,
          generation: 1,
          app: "app",
          headCommit: f.commit,
          workingTreeModified: false,
          observedAt: new Date().toISOString(),
        },
        content: [{ type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" }],
      },
    );
    await observedCases(controller, turn, source.path);
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        { name: "review_report", arguments: { ...passed, ui: "checked" } },
        "source-cannot-certify-ui",
      ),
    ).rejects.toThrow("source checks cannot replace");
    expect((await f.review())?.result).toBeNull();
  } finally {
    await f.dispose();
  }
});

test.each(["base", "c".repeat(40)])(
  "a source case needs its own candidate read or diff, not merely a historical read: %s",
  async (revision) => {
    const f = await candidateReviewFixture();
    const source = sourceFixture();
    const controller = createCandidateReviewController(f.database, source.forge);
    try {
      const turn = await f.activeReview();
      await controller.call(
        turn.id,
        turn.ownerToken,
        {
          name: "review_scenario",
          arguments: {
            id: "source-case",
            title: "Current source check",
            category: "normal",
            observationKind: "source",
            criterion: 1,
            expected: "The candidate uses correct addition",
          },
        },
        "source-start",
      );
      await controller.call(
        turn.id,
        turn.ownerToken,
        { name: "review_read", arguments: { path: source.path, revision } },
        "base-read",
      );
      const result = {
        name: "review_scenario_result",
        arguments: { id: "source-case", status: "passed", observed: "Inspected addition" },
      };
      await expect(controller.call(turn.id, turn.ownerToken, result, "too-early")).rejects.toThrow(
        "immutable candidate source",
      );
      await controller.call(
        turn.id,
        turn.ownerToken,
        { name: "review_diff", arguments: { path: source.path } },
        "candidate-diff",
      );
      await controller.call(turn.id, turn.ownerToken, result, "source-observed");
    } finally {
      await f.dispose();
    }
  },
);

test("full commit source comparisons stay in the exact authorized repository and retain provenance", async () => {
  const f = await candidateReviewFixture();
  const path = "src/sum.ts";
  const historical = "c".repeat(40);
  const repositoryReads: unknown[] = [];
  const controller = createCandidateReviewController(f.database, {
    listFiles: async (repository: unknown, ref: string) => {
      repositoryReads.push(repository);
      return [{ path, sha: ref, size: 100 }];
    },
    getFile: async (repository: unknown, _path: string, ref: string) => {
      repositoryReads.push(repository);
      return ref === historical
        ? "export const sum = (a, b) => a - b;\n"
        : "export const sum = (a, b) => a + b;\n";
    },
  } as unknown as ReturnType<typeof createForgejoClient>);
  try {
    const turn = await f.activeReview();
    const read = await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_read", arguments: { path, revision: historical } },
      "historical-read",
    );
    expect(JSON.parse((read.content[0] as { text: string }).text)).toMatchObject({
      commit: historical,
      revision: historical,
    });
    const diff = await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_diff", arguments: { path, comparison: historical } },
      "historical-diff",
    );
    const patch = JSON.parse((diff.content[0] as { text: string }).text).text;
    expect(patch).toContain(historical);
    expect(patch).toContain(f.commit);
    expect(patch).toContain("-export const sum = (a, b) => a - b;");
    expect(patch).toContain("+export const sum = (a, b) => a + b;");
    expect(repositoryReads.length).toBeGreaterThan(3);
    expect(
      repositoryReads.every(
        (repository) => JSON.stringify(repository) === JSON.stringify(repositoryReads[0]),
      ),
    ).toBe(true);
    const [review] = await f.database.client<{ evidence: Array<Record<string, unknown>> }[]>`
      SELECT evidence FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
    expect(review?.evidence).toContainEqual(
      expect.objectContaining({
        revision: historical,
        sourceCommit: historical,
        commit: f.commit,
      }),
    );
    await f.turns.settle(turn.id, turn.ownerToken, "completed", "Owned read scope settled");
    await expect(
      controller.call(
        turn.id,
        turn.ownerToken,
        { name: "review_read", arguments: { path, revision: historical } },
        "stale-read",
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  } finally {
    await f.dispose();
  }
});

test("large immutable inventories keep valid bounded pages and an advancing cursor", async () => {
  const f = await candidateReviewFixture();
  const files = Array.from({ length: 50 }, (_, index) => ({
    path: `src/${index}-${"component".repeat(70)}.tsx`,
    sha: "b".repeat(40),
    size: 100,
  }));
  const controller = createCandidateReviewController(f.database, {
    listFiles: async (_repository: unknown, ref: string) => (ref === f.commit ? files : []),
  } as unknown as ReturnType<typeof createForgejoClient>);
  try {
    const turn = await f.activeReview();
    const result = await controller.call(
      turn.id,
      turn.ownerToken,
      { name: "review_files", arguments: {} },
      1,
    );
    const part = result.content[0];
    if (part?.type !== "text") throw new Error("Missing bounded source page");
    expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(32_000);
    const page = JSON.parse(part.text);
    expect(page.files.length).toBeGreaterThan(0);
    expect(page.files.length).toBeLessThan(50);
    expect(page.nextOffset).toBe(page.files.length);
  } finally {
    await f.dispose();
  }
});

test.each([false, true])(
  "native finish with accepted report=%s never commits review code and retains implementation identity",
  async (hasReport) => {
    const f = await candidateReviewFixture();
    const request = f.hub.request.bind(f.hub);
    let native: { id: string; permissions: unknown } | undefined;
    f.hub.request = async (attempt, channel, input, path) => {
      const pathname = new URL(input.url).pathname;
      if (pathname === "/api/session" && input.method === "POST") {
        native = await input.clone().json();
      }
      // Observe creation without replacing the peer's GET/PATCH protocol or
      // losing the native permission update required before prompt admission.
      return request(attempt, channel, input, path);
    };
    try {
      const controller = f.controller();
      await controller.review(f.changeID, f.reviewID, f.userID);
      const dispatched = await observe(
        () => f.turn(f.reviewID),
        (turn) => f.requests() > 0 || ["failed", "uncertain"].includes(turn?.state ?? ""),
        "Review did not reach its prompt boundary or settle",
      );
      expect(f.requests(), JSON.stringify(dispatched)).toBe(1);
      if (!native) throw new Error("Missing independent review Session");
      expect(native.permissions).toEqual(candidateReviewPermissions);
      expect(native.id).not.toBe(f.sessionID);
      const retained = await createOpenCodeClient((input, path) =>
        f.hub.request(f.attemptID, "agent", input, path),
      ).session.get({ sessionID: native.id });
      expect(retained.permissions).toEqual([
        ...candidateReviewPermissions,
        { action: "question", resource: "*", effect: "deny" },
      ]);
      f.release();
      f.acceptResponse();
      await observe(
        () => f.review(),
        (review) => review?.state === "running",
      );
      if (hasReport) {
        const source = sourceFixture();
        const review = createCandidateReviewController(f.database, source.forge);
        const [turn] = await f.database.client<
          { id: string; token: string }[]
        >`SELECT id,owner_token AS token FROM kabiro.agent_turn WHERE command_id=${f.reviewID}`;
        if (!turn) throw new Error("Missing running review");
        await review.call(
          turn.id,
          turn.token,
          { name: "review_read", arguments: { path: source.path } },
          1,
        );
        await observedCases(review, { id: turn.id, ownerToken: turn.token }, source.path);
        await review.call(turn.id, turn.token, { name: "review_report", arguments: passed }, 2);
      }
      f.finish("Independent review finished.");
      await observe(
        () => f.review(),
        (review) => review?.state === (hasReport ? "passed" : "incomplete"),
      );
      const [session] = await f.database.client<
        { state: string; current: string; implementation: string }[]
      >`
      SELECT state,opencode_session_id AS current,implementation_session_id AS implementation
      FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
      expect(session).toMatchObject({
        state: "committed",
        current: native?.id,
        implementation: f.sessionID,
      });
      expect(f.commitCalls).toEqual([]);
      const correction = await createChangeAdmission(f.database, buildModelID).admit(
        f.changeID,
        f.userID,
        {
          kind: "change-prompt",
          commandId: crypto.randomUUID(),
          text: "Correct the retained implementation.",
        },
      );
      const [intent] = await f.database.client<
        { session: string }[]
      >`SELECT session_id AS session FROM kabiro.change_agent_turn_intent WHERE turn_id=${correction.turn.id}`;
      expect(intent?.session).toBe(f.sessionID);
    } finally {
      await f.dispose();
    }
  },
);
