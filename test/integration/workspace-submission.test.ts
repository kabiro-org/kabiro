import { expect, test } from "bun:test";
import type { createForgejoClient } from "#forge/forge";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createWorkspaceSubmission } from "../../apps/kabiro/src/coding/workspace/submission";
import { fixture } from "../fixtures/change-agent-turns";

type TurnFixture = Awaited<ReturnType<typeof fixture>>;
type SubmissionArgs = Parameters<typeof createWorkspaceSubmission>;

const uid = () => crypto.randomUUID();
const baseSHA = "a".repeat(40);
const writing = { protect: async () => {} };

const submitInput = (
  workspaceID: string,
  message = "Submit saved checkout",
  requestID = uid(),
) => ({
  requestID,
  workspaceID,
  expectedHead: baseSHA,
  expectedRemoteHead: baseSHA,
  message,
});

async function withSubmission<T>(
  build: (f: TurnFixture) => {
    hub: SubmissionArgs[1];
    getBranch?: SubmissionArgs[2]["getBranch"];
    credentials?: SubmissionArgs[3];
    writer?: SubmissionArgs[4];
    beforeCreate?: () => Promise<void>;
  },
  fn: (f: TurnFixture, service: ReturnType<typeof createWorkspaceSubmission>) => Promise<T>,
) {
  const f = await fixture();
  const cfg = build(f);
  await cfg.beforeCreate?.();
  const service = createWorkspaceSubmission(
    f.database,
    cfg.hub,
    { getBranch: cfg.getBranch ?? (async () => ({ name: "branch", headSha: baseSHA })) },
    cfg.credentials ?? { username: "fixture", password: "fixture" },
    cfg.writer ?? writing,
  );
  try {
    return await fn(f, service);
  } finally {
    await service.close();
    await f.dispose();
  }
}

test.each([
  "workspace has no changes to commit",
  "workspace HEAD no longer matches the commit intent",
  "an ordinary commit cannot accept an unadmitted merge",
])(
  "Workspace candidate rejection records failure and does not fabricate a turn: %s",
  async (error) => {
    const calls: string[] = [];
    await withSubmission(
      () => ({
        hub: {
          connected: () => true,
          parentOperation: async (_attemptID, input, beforeSend) => {
            await beforeSend?.(() => calls.push(input.action));
            throw Error(error);
          },
        },
      }),
      async (f, submission) => {
        const input = submitInput(f.workspaceID, "Submit rejected checkout");
        await expect(submission.submit(f.userID, input)).rejects.toThrow(error);
        expect(await submission.submit(f.userID, input)).toMatchObject({
          state: "failed",
          commitSHA: null,
        });
        expect(calls).toEqual(["git-prepare-commit"]);
        expect(await f.database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
        expect(
          await f.database
            .client`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el`,
        ).toHaveLength(0);
      },
    );
  },
  30_000,
);

test.each([
  "workspace has no changes to commit",
  "workspace HEAD no longer matches the commit intent",
  "an ordinary commit cannot accept an unadmitted merge",
])(
  "pre-commit rejection after a valid submission returns 409 and preserves prior submission receipt: %s",
  async (rejection) => {
    const commit = "e".repeat(40);
    let remote = baseSHA;
    let firstDone = false;
    await withSubmission(
      () => ({
        hub: {
          connected: () => true,
          parentOperation: async (_attemptID, input, beforeSend) => {
            await beforeSend?.(() => {});
            if (firstDone && input.action === "git-prepare-commit") throw Error(rejection);
            if (input.action === "git-push") remote = commit;
            return { commitSHA: commit, remoteSHA: remote };
          },
        },
        getBranch: async () => ({ name: "branch", headSha: remote }),
      }),
      async (f, submission) => {
        const firstInput = submitInput(f.workspaceID, "Valid initial submission");
        const first = await submission.submit(f.userID, firstInput);
        expect(first).toMatchObject({ state: "succeeded", commitSHA: commit });
        firstDone = true;

        const secondInput = {
          requestID: uid(),
          workspaceID: f.workspaceID,
          expectedHead: commit,
          expectedRemoteHead: commit,
          message: "Empty follow-up submission",
        };
        let caught: unknown;
        try {
          await submission.submit(f.userID, secondInput);
        } catch (err) {
          caught = err;
        }
        expect(caught).toMatchObject({ code: "conflict", status: 409, message: rejection });

        const [saved] = await f.database.client<
          {
            head: string | null;
            commitError: string | null;
            submissionID: string | null;
            submissionState: string | null;
            submissionCommit: string | null;
          }[]
        >`SELECT head_sha AS head, commit_error AS "commitError",
            meta->'submission'->>'id' AS "submissionID",
            meta->'submission'->>'state' AS "submissionState",
            meta->'submission'->>'commitSha' AS "submissionCommit"
          FROM kabiro.change WHERE id=${f.changeID}`;
        expect(saved).toEqual({
          head: commit,
          commitError: null,
          submissionID: firstInput.requestID,
          submissionState: "succeeded",
          submissionCommit: commit,
        });
      },
    );
  },
  30_000,
);

test("shared submission confirms Kabiro branch writer before pushing", async () => {
  const commit = "d".repeat(40);
  let remote = baseSHA;
  let controlWriter = false;
  const calls: string[] = [];
  await withSubmission(
    (f) => ({
      hub: {
        connected: () => true,
        parentOperation: async (_attemptID, input, beforeSend) => {
          await beforeSend?.(() => calls.push(input.action));
          if (input.action === "git-push") {
            if (!controlWriter) throw new Error("protected branch denies Kabiro push: 403");
            remote = commit;
          }
          return { commitSHA: commit, remoteSHA: remote };
        },
      },
      getBranch: async () => ({ name: "branch", headSha: remote }),
      credentials: { username: "kabiro-control", password: "fixture" },
      writer: {
        protect: async (changeID: string, writers: readonly string[]) => {
          expect(changeID).toBe(f.changeID);
          expect(writers).toEqual(["kabiro-control"]);
          controlWriter = true;
          calls.push("control-writer-confirmed");
        },
      },
    }),
    async (f, service) => {
      const result = await service.submit(
        f.userID,
        submitInput(f.workspaceID, "Submit saved human changes"),
      );
      expect(result.state).toBe("succeeded");
      expect(calls).toEqual(["git-prepare-commit", "control-writer-confirmed", "git-push"]);
    },
  );
}, 30_000);

test("a collaborator submits the saved shared Ticket checkout once without granting Delivery approval", async () => {
  const peer = uid();
  const sha = "d".repeat(40);
  let remote = baseSHA;
  const calls: string[] = [];
  let connected = true;
  await withSubmission(
    (f) => ({
      beforeCreate: async () => {
        await f.database
          .client`INSERT INTO auth."user"(id,name,email) VALUES(${peer},'Shared developer',${`${peer}@kabiro.invalid`})`;
        await f.database
          .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${peer},'developer',${f.userID})`;
      },
      hub: {
        connected: () => connected,
        parentOperation: async (attemptID, input, beforeSend) => {
          expect(attemptID).toBe(f.attemptID);
          await beforeSend?.(() => {});
          calls.push(String(input.action));
          if (input.action === "git-push") {
            expect(input["expectedSha"]).toBe(baseSHA);
            expect(input["repositoryURL"]).toBe(
              "https://owned-build.kabiro.invalid/owned/owned-build.git",
            );
            remote = sha;
            return { remoteSHA: sha };
          }
          return { commitSHA: sha };
        },
      },
      getBranch: async () => ({ name: "branch", headSha: remote }),
      credentials: { username: "fixture", password: "fixture-not-retained" },
    }),
    async (f, service) => {
      const input = submitInput(f.workspaceID, "Submit reviewed shared source");
      const result = await service.submit(peer, input);
      expect(result).toMatchObject({ state: "succeeded", commitSHA: sha, submittedBy: peer });
      expect(await service.submit(peer, input)).toEqual(result);
      connected = false;
      expect(await service.submit(peer, input)).toEqual(result);
      expect(calls).toEqual(["git-prepare-commit", "git-push"]);
      await expect(service.submit(peer, { ...input, message: "changed decision" })).rejects.toThrow(
        "different input",
      );
      const [saved] = await f.database.client<{ head: string; source: string }[]>`
        SELECT head_sha AS head, meta->>'commitSource' AS source FROM kabiro.change WHERE id=${f.changeID}`;
      expect(saved).toEqual({ head: sha, source: "workspace" });
      expect(
        await f.database
          .client`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el WHERE id=${f.changeID}`,
      ).toHaveLength(0);
    },
  );
}, 30_000);

test.each([
  "insecure Forge",
  "foreign Forge",
  "wrong port",
  "file repository",
  "foreign repository",
])(
  "shared submission rejects %s before sending credentials",
  async (boundary) => {
    const calls: string[] = [];
    await withSubmission(
      (f) => ({
        beforeCreate: async () => {
          if (boundary === "insecure Forge")
            process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "http://owned-build.kabiro.invalid";
          else if (boundary === "foreign Forge")
            process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://not-admitted.kabiro.invalid";
          else if (boundary === "wrong port")
            process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://owned-build.kabiro.invalid:8443";
          else {
            const url =
              boundary === "file repository"
                ? "file:///private/owned-build.git"
                : "https://not-admitted.kabiro.invalid/owned/owned-build.git";
            await f.database
              .client`UPDATE kabiro.project SET repository_url=${url} WHERE id=${f.projectID}`;
          }
        },
        hub: {
          connected: () => true,
          parentOperation: async (_attemptID, input, beforeSend) => {
            await beforeSend?.(() => calls.push(input.action));
            return { commitSHA: "d".repeat(40) };
          },
        },
        credentials: { username: "fixture", password: "must-not-be-forwarded" },
      }),
      async (f, service) => {
        await expect(service.submit(f.userID, submitInput(f.workspaceID))).rejects.toThrow(
          "Native Git",
        );
        expect(calls).toEqual([]);
        expect(
          await f.database
            .client`SELECT id FROM kabiro.change WHERE id=${f.changeID} AND meta->'submission' IS NOT NULL`,
        ).toHaveLength(0);
      },
    );
  },
  30_000,
);

test.each([
  ["repository path", "Submission destination changed"],
  ["Forge origin", "Native Git requires"],
  ["Workspace Stop", "Submission dispatch no longer matches"],
  ["Agent Stop", "Coding agent is working"],
  ["native Delete", "Submission dispatch no longer matches"],
  ["Project access", "Developer access required"],
] as const)(
  "shared push rechecks %s before dispatching git-push",
  async (boundary, expectedError) => {
    const sent: string[] = [];
    let remote = baseSHA;
    const commit = "d".repeat(40);
    await withSubmission(
      (f) => ({
        hub: {
          connected: () => true,
          parentOperation: async (_attemptID, input, beforeSend) => {
            if (input.action === "git-push") {
              const sql = f.database.client;
              if (boundary === "repository path")
                await sql`UPDATE kabiro.project SET repository_url='https://owned-build.kabiro.invalid/other/project.git' WHERE id=${f.projectID}`;
              else if (boundary === "Forge origin")
                process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://not-admitted.kabiro.invalid";
              else if (boundary === "Workspace Stop")
                await sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${f.attemptID}`;
              else if (boundary === "Agent Stop")
                await sql`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true,meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text) WHERE id=${f.changeID}`;
              else if (boundary === "native Delete")
                await sql`UPDATE kabiro.runtime_attempt SET delete_intended_at=now() WHERE id=${f.attemptID}`;
              else
                await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
            }
            await beforeSend?.(() => sent.push(input.action));
            if (input.action === "git-push") remote = commit;
            return { commitSHA: commit, remoteSHA: remote };
          },
        },
        getBranch: async () => ({ name: "branch", headSha: remote }),
        credentials: { username: "fixture", password: "must-not-be-forwarded" },
      }),
      async (f, service) => {
        const requestID = uid();
        await expect(
          service.submit(f.userID, submitInput(f.workspaceID, "Submit saved checkout", requestID)),
        ).rejects.toThrow(expectedError);
        expect(sent).toEqual(["git-prepare-commit"]);
        expect(remote).toBe(baseSHA);
      },
    );
  },
  30_000,
);

test.each(["absent", "stopped", "failed", "waiting", "later-stop", "pending-stop"] as const)(
  "Workspace submission respects exact-candidate checks after prior Session state: %s",
  async (previousSession) => {
    const stopID = uid();
    const commit = "f".repeat(40);
    let remote = baseSHA;
    let checksPassed = false;
    await withSubmission(
      (f) => ({
        beforeCreate: async () => {
          const sql = f.database.client;
          if (previousSession === "absent")
            await sql`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${f.changeID}`;
          else {
            await sql`UPDATE kabiro.change
              SET session_state=${["failed", "waiting"].includes(previousSession) ? previousSession : "stopped"},
                meta=meta || jsonb_build_object('sessionStopId', ${stopID}::text),session_stop_pending=false,session_updated_at=clock_timestamp()
              WHERE id=${f.changeID}`;
          }
          await sql`UPDATE kabiro.change SET state='failed',failure='Previous Coding failed' WHERE id=${f.changeID}`;
        },
        hub: {
          connected: () => true,
          parentOperation: async (_attemptID, input, beforeSend) => {
            await beforeSend?.(() => {});
            if (input.action === "git-push") remote = commit;
            return { commitSHA: commit, remoteSHA: remote };
          },
        },
        getBranch: async () => ({ name: "branch", headSha: remote }),
      }),
      async (f, submission) => {
        const sql = f.database.client;
        const verificationStarts: string[] = [];
        const reviewTurns: string[] = [];
        const revokedRunners: number[] = [];
        const forge = {
          ensureDefaultBranchProtection: async () => {},
          ensurePullRequest: async () => ({
            number: 1,
            url: "https://owned-build.kabiro.invalid/owned/owned-build/pulls/1",
            headSha: commit,
            merged: false,
          }),
          getPullRequest: async () => ({ number: 1, headSha: commit, merged: false }),
          getDefaultBranch: async () => ({ headSha: baseSHA }),
          getFile: async () => "protected workflow",
          listFiles: async () => [],
          listActionRuns: async () => [
            {
              id: 1,
              workflowID: "kabiro-verification.yml",
              event: "pull_request",
              status: checksPassed ? "success" : "waiting",
              url: "https://owned-build.kabiro.invalid/owned/owned-build/actions/runs/1",
            },
          ],
          registerEphemeralRunner: async () => ({
            id: 42,
            uuid: "9adfd2a8-5bd3-412f-af74-7cbdc0e0a542",
            token: "owned-fixture-token",
          }),
          deleteRunner: async (_repo: unknown, id: number) => {
            revokedRunners.push(id);
          },
          observeVerification: async () => ({ status: "success", complete: true }),
        } as unknown as ReturnType<typeof createForgejoClient>;
        const delivery = createDeliveryController(
          f.database,
          {
            startVerification: async (verificationID) => {
              verificationStarts.push(verificationID);
              expect(
                (
                  await sql<
                    { state: string }[]
                  >`SELECT state FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`
                )[0]?.state,
              ).toBe("ready");
              return null;
            },
            startStagingReplacement: async () => null,
            pause: async () => {
              throw new Error("Submitted checks must not pause the canonical Workspace");
            },
            stop: async () => null,
          },
          {
            review: async (changeID, reviewID, userID) => {
              const admitted = await createReviewAdmission(f.database, async (_tx, ctx) => {
                expect(ctx).toEqual({ projectID: f.projectID, userID: f.userID });
                return { modelId: "project-review-model" };
              })(changeID, reviewID, userID);
              expect(admitted.turn.authority).toMatchObject({
                mode: "build",
                modelId: "project-review-model",
                requirementRevisionId: f.revisionID,
                review: {
                  verificationId: verificationStarts[0],
                  commitSha: commit,
                  baseSha: baseSHA,
                },
              });
              reviewTurns.push(admitted.turn.id);
            },
            prompt: async () => {
              throw new Error("Workspace submission must not fabricate a Coding turn");
            },
          },
          async () => {},
          { client: forge, owner: "owned" },
          {
            reconcile: async () => {
              throw new Error("Unchanged base needs no integration");
            },
          },
        );
        try {
          expect(
            await sql`SELECT id FROM kabiro.agent_turn WHERE change_id=${f.changeID}`,
          ).toHaveLength(0);
          await submission.submit(
            f.userID,
            submitInput(f.workspaceID, "Submit human implementation"),
          );
          if (previousSession === "later-stop") {
            await sql`UPDATE kabiro.change SET session_state='stopped',meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text),session_updated_at=clock_timestamp() WHERE id=${f.changeID}`;
          }
          if (previousSession === "pending-stop") {
            await sql`UPDATE kabiro.change SET session_stop_pending=true,session_updated_at=clock_timestamp() WHERE id=${f.changeID}`;
          }
          await delivery.sweep();
          if (["later-stop", "pending-stop"].includes(previousSession)) {
            expect(verificationStarts).toHaveLength(0);
            expect(reviewTurns).toHaveLength(0);
            expect(
              (
                await sql<
                  { state: string }[]
                >`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`
              )[0]?.state,
            ).toBe("stopped");
            expect(
              await sql`SELECT id FROM kabiro.agent_turn WHERE change_id=${f.changeID}`,
            ).toHaveLength(0);
            return;
          }
          expect(
            (
              await sql<
                { failure: string | null }[]
              >`SELECT failure FROM kabiro.change WHERE id=${f.changeID}`
            )[0]?.failure,
          ).toBeNull();
          expect(verificationStarts).toHaveLength(1);
          expect(
            (
              await sql<
                { commit: string; state: string }[]
              >`SELECT commit_sha AS commit,state FROM kabiro.verification WHERE change_id=${f.changeID}`
            )[0],
          ).toEqual({ commit, state: "runner-starting" });
          checksPassed = true;
          await delivery.sweep();
          expect(reviewTurns).toHaveLength(1);
          expect(revokedRunners).toEqual([42]);
          const sessions = await sql<
            { state: string; session: string; attempt: string; stop: string }[]
          >`SELECT session_state AS state,opencode_session_id AS session,session_runtime_attempt_id AS attempt,meta->>'sessionStopId' AS stop
            FROM kabiro.change WHERE id=${f.changeID} AND session_state IS NOT NULL`;
          expect([...sessions]).toEqual(
            previousSession === "absent"
              ? []
              : [{ state: "committed", session: f.sessionID, attempt: f.attemptID, stop: stopID }],
          );
          expect(
            await sql`SELECT id FROM kabiro.agent_turn WHERE change_id=${f.changeID} AND input->>'kind'<>'change-review'`,
          ).toHaveLength(0);
          expect(
            await sql`SELECT el->>'id' AS id FROM kabiro.change, jsonb_array_elements(delivery_approvals) AS el WHERE id=${f.changeID}`,
          ).toHaveLength(0);
        } finally {
          await delivery.close();
        }
      },
    );
  },
  30_000,
);
