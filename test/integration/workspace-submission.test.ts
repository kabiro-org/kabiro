import { expect, test } from "bun:test";
import { personalWorkspaceIdentity } from "#domain/digests";
import type { createForgejoClient } from "#forge/forge";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import {
  type RuntimeHub,
  RuntimeParentOperationError,
} from "../../apps/kabiro/src/coding/runtime/hub";
import {
  createPersonalGit,
  personalGitRepository,
} from "../../apps/kabiro/src/coding/workspace/personal-git";
import { createWorkspaceSubmission } from "../../apps/kabiro/src/coding/workspace/submission";
import { fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { recordUncreatedWorkspaceAttempt, withEnv } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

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

function withSubmission<T>(
  build: (f: TurnFixture) => {
    hub: SubmissionArgs[1];
    getBranch?: SubmissionArgs[2]["getBranch"];
    credentials?: SubmissionArgs[3];
    writer?: SubmissionArgs[4];
    beforeCreate?: () => Promise<void>;
  },
  fn: (f: TurnFixture, service: ReturnType<typeof createWorkspaceSubmission>) => Promise<T>,
) {
  return withOwnedResource(fixture, async (f) => {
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
    }
  });
}

const approvalCount = (f: TurnFixture) =>
  f.database
    .client`SELECT delivery_approval->>'id' AS id FROM kabiro.change WHERE id=${f.changeID} AND delivery_approval IS NOT NULL`;

test.each([
  "workspace has no changes to commit",
  "workspace HEAD no longer matches the commit intent",
  "an ordinary commit cannot accept an unadmitted merge",
])(
  "Workspace candidate rejection records failure and does not fabricate a turn: %s",
  (error) => {
    const calls: string[] = [];
    return withSubmission(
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
        expect(await approvalCount(f)).toHaveLength(0);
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
  (rejection) => {
    const commit = "e".repeat(40);
    let remote = baseSHA,
      firstDone = false;
    return withSubmission(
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
        expect(await submission.submit(f.userID, firstInput)).toMatchObject({
          state: "succeeded",
          commitSHA: commit,
        });
        firstDone = true;
        expect(
          await submission
            .submit(f.userID, {
              requestID: uid(),
              workspaceID: f.workspaceID,
              expectedHead: commit,
              expectedRemoteHead: commit,
              message: "Empty follow-up submission",
            })
            .catch((e: unknown) => e),
        ).toMatchObject({ code: "conflict", status: 409, message: rejection });
        const [saved] = await f.database.client<
          {
            head: string | null;
            commitError: string | null;
            submissionID: string | null;
            submissionState: string | null;
            submissionCommit: string | null;
          }[]
        >`SELECT head_sha AS head, failure AS "commitError", meta->'submission'->>'id' AS "submissionID",
            meta->'submission'->>'state' AS "submissionState", meta->'submission'->>'commitSha' AS "submissionCommit"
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

test("shared submission confirms Kabiro branch writer before pushing", () => {
  const commit = "d".repeat(40);
  let remote = baseSHA,
    controlWriter = false;
  const calls: string[] = [];
  return withSubmission(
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
          expect([changeID, writers]).toEqual([f.changeID, ["kabiro-control"]]);
          controlWriter = true;
          calls.push("control-writer-confirmed");
        },
      },
    }),
    async (f, service) => {
      expect(
        (await service.submit(f.userID, submitInput(f.workspaceID, "Submit saved human changes")))
          .state,
      ).toBe("succeeded");
      expect(calls).toEqual(["git-prepare-commit", "control-writer-confirmed", "git-push"]);
    },
  );
}, 30_000);

test("a collaborator submits the saved shared Ticket checkout once without granting Delivery approval", () => {
  const peer = uid();
  const sha = "d".repeat(40);
  let remote = baseSHA,
    connected = true;
  const calls: string[] = [];
  return withSubmission(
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
            expect([input["expectedSha"], input["repositoryURL"]]).toEqual([
              baseSHA,
              "https://owned-build.kabiro.invalid/owned/owned-build.git",
            ]);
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
      expect(await approvalCount(f)).toHaveLength(0);
    },
  );
}, 30_000);

test.each([
  ["insecure Forge", "env", "http://owned-build.kabiro.invalid"],
  ["foreign Forge", "env", "https://not-admitted.kabiro.invalid"],
  ["wrong port", "env", "https://owned-build.kabiro.invalid:8443"],
  ["file repository", "repo", "file:///private/owned-build.git"],
  ["foreign repository", "repo", "https://not-admitted.kabiro.invalid/owned/owned-build.git"],
] as const)(
  "shared submission rejects %s before sending credentials",
  (_boundary, target, url) => {
    const calls: string[] = [];
    return withSubmission(
      (f) => ({
        beforeCreate: async () => {
          if (target === "env") process.env["KABIRO_FORGEJO_PUBLIC_URL"] = url;
          else
            await f.database
              .client`UPDATE kabiro.project SET repository_url=${url} WHERE id=${f.projectID}`;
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
  (boundary, expectedError) => {
    const sent: string[] = [];
    let remote = baseSHA;
    const commit = "d".repeat(40);
    return withSubmission(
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
              else if (boundary === "Workspace Stop" || boundary === "native Delete")
                await sql`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${f.attemptID}`;
              else if (boundary === "Agent Stop")
                await sql`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true,meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text) WHERE id=${f.changeID}`;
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
        await expect(
          service.submit(f.userID, submitInput(f.workspaceID, "Submit saved checkout", uid())),
        ).rejects.toThrow(expectedError);
        expect([sent, remote]).toEqual([["git-prepare-commit"], baseSHA]);
      },
    );
  },
  30_000,
);

test.each(["absent", "stopped", "failed", "waiting", "later-stop", "pending-stop"] as const)(
  "Workspace submission respects exact-candidate checks after prior Session state: %s",
  (previousSession) => {
    const stopID = uid();
    const commit = "f".repeat(40);
    let remote = baseSHA,
      checksPassed = false;
    return withSubmission(
      (f) => ({
        beforeCreate: async () => {
          const sql = f.database.client;
          if (previousSession === "absent")
            await sql`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${f.changeID}`;
          else
            await sql`UPDATE kabiro.change SET session_state=${["failed", "waiting"].includes(previousSession) ? previousSession : "stopped"}, meta=meta || jsonb_build_object('sessionStopId', ${stopID}::text),session_stop_pending=false,session_updated_at=clock_timestamp() WHERE id=${f.changeID}`;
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
        const verificationStarts: string[] = [],
          reviewTurns: string[] = [],
          revokedRunners: number[] = [];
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
          deleteRunner: async (_repo: unknown, id: number) => void revokedRunners.push(id),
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
          if (previousSession === "later-stop")
            await sql`UPDATE kabiro.change SET session_state='stopped',meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text),session_updated_at=clock_timestamp() WHERE id=${f.changeID}`;
          if (previousSession === "pending-stop")
            await sql`UPDATE kabiro.change SET session_stop_pending=true,session_updated_at=clock_timestamp() WHERE id=${f.changeID}`;
          await delivery.sweep();
          if (["later-stop", "pending-stop"].includes(previousSession)) {
            expect([verificationStarts.length, reviewTurns.length]).toEqual([0, 0]);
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
          expect([reviewTurns.length, revokedRunners]).toEqual([1, [42]]);
          const sessions = await sql<
            { state: string; session: string; attempt: string; stop: string }[]
          >`
            SELECT session_state AS state,opencode_session_id AS session,session_runtime_attempt_id AS attempt,meta->>'sessionStopId' AS stop
            FROM kabiro.change WHERE id=${f.changeID} AND session_state IS NOT NULL`;
          expect([...sessions]).toEqual(
            previousSession === "absent"
              ? []
              : [{ state: "committed", session: f.sessionID, attempt: f.attemptID, stop: stopID }],
          );
          expect(
            await sql`SELECT id FROM kabiro.agent_turn WHERE change_id=${f.changeID} AND input->>'kind'<>'change-review'`,
          ).toHaveLength(0);
          expect(await approvalCount(f)).toHaveLength(0);
        } finally {
          await delivery.close();
        }
      },
    );
  },
  30_000,
);

test(
  "personal Git proxies status, diff, commit, remote sync, and enforces authority",
  () =>
    withEnv({ KABIRO_INTERNAL_URL: "http://kabiro-internal.release.svc:3000" }, () =>
      withOwnedResource(kabiroProcess, async (processFixture) => {
        const database = processFixture.connect();
        try {
          const owned = await fixture(undefined, undefined, database);
          const workspaceID = personalWorkspaceIdentity(owned.projectID, owned.userID).workspaceID;
          const next = "b".repeat(40);
          await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
          VALUES(${workspaceID},${owned.projectID},'personal',${owned.userID},'main',${baseSHA},${owned.userID})`;
          const attemptID = await recordUncreatedWorkspaceAttempt(database, {
            workspaceID,
            generation: 1,
            createdBy: owned.userID,
            parentHash: "c".repeat(64),
            childHash: "d".repeat(64),
            connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
          });

          let mode: "ok" | "rejected" | "stopped" | "revoked" = "ok",
            sends = 0,
            remoteHead = baseSHA;
          const hub: Pick<RuntimeHub, "connected" | "parentOperation"> = {
            connected: (id) => id === attemptID || id === owned.attemptID,
            async parentOperation(id, operation, beforeSend) {
              expect(id).toBe(attemptID);
              const input = JSON.parse(String(operation["data"])) as {
                action: string;
                repository?: string;
              };
              if (mode === "revoked")
                await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
              if (mode === "stopped")
                await database.client`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${attemptID}`;
              await beforeSend?.(() => void sends++);
              if (input.action === "fetch" || input.action === "push") {
                expect(new URL(input.repository ?? "").pathname).toStartWith(
                  `/internal/personal-git/${operation.operationId}/`,
                );
                expect(await personalGitRepository(database, operation.operationId)).toEqual({
                  repository: "https://owned-build.kabiro.invalid/owned/owned-build.git",
                  allowPush: input.action === "push",
                });
              }
              if (mode === "rejected")
                throw new RuntimeParentOperationError("workspace-git", "Commit changes first");
              if (input.action === "diff") return { data: JSON.stringify({ diff: "+hello\n" }) };
              if (input.action === "commit") remoteHead = next;
              return { data: JSON.stringify({ head: remoteHead, branch: "main", files: [] }) };
            },
          };

          const git = createPersonalGit(database, hub);
          await expect(git.read(workspaceID, uid())).rejects.toThrow("Account access is disabled");
          const peer = uid();
          await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${peer},'Peer',${`${peer}@kabiro.invalid`})`;
          await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${peer},'developer',${owned.userID})`;
          await expect(git.read(workspaceID, peer)).rejects.toThrow("Workspace not found");

          const ticketWs = fixtureValue(
            (
              await database.client<
                { id: string }[]
              >`SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`
            )[0],
            "ticket workspace",
          ).id;
          await expect(
            git.mutate(ticketWs, owned.userID, "fetch", {
              commandID: uid(),
              expectedHead: baseSHA,
            }),
          ).rejects.toThrow("personal Workspaces");

          expect(await git.read(workspaceID, owned.userID)).toEqual({
            head: baseSHA,
            branch: "main",
            defaultBranch: "main",
            workspaceKind: "personal",
            files: [],
          });
          expect(await git.diff(workspaceID, owned.userID, "README.md")).toEqual({
            diff: "+hello\n",
          });
          expect(
            (
              await git.mutate(workspaceID, owned.userID, "commit", {
                commandID: uid(),
                expectedHead: baseSHA,
                message: "Personal work",
              })
            ).head,
          ).toBe(next);

          const fetchID = uid();
          await git.mutate(workspaceID, owned.userID, "fetch", {
            commandID: fetchID,
            expectedHead: next,
          });
          expect(await personalGitRepository(database, fetchID)).toBeNull();

          mode = "rejected";
          await expect(
            git.mutate(workspaceID, owned.userID, "pull", { commandID: uid(), expectedHead: next }),
          ).rejects.toThrow("Commit changes first");

          mode = "revoked";
          const beforeRevoked = sends;
          await expect(
            git.mutate(workspaceID, owned.userID, "fetch", {
              commandID: uid(),
              expectedHead: next,
            }),
          ).rejects.toThrow("Developer access required");
          expect(sends).toBe(beforeRevoked);

          await database.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
          mode = "stopped";
          const beforeStopped = sends;
          await expect(
            git.mutate(workspaceID, owned.userID, "fetch", {
              commandID: uid(),
              expectedHead: next,
            }),
          ).rejects.toThrow("Workspace execution changed");
          expect(sends).toBe(beforeStopped);
        } finally {
          await database.client.end({ timeout: 2 });
        }
      }),
    ),
  30_000,
);
