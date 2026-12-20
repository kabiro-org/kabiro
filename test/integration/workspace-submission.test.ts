import { expect, test } from "bun:test";
import { personalWorkspaceIdentity } from "#domain/digests";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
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
import {
  mockDelivery,
  seedDeveloper,
  sha,
  uid,
  withEnv,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

type TurnFixture = Awaited<ReturnType<typeof fixture>>;
type SubmissionArgs = Parameters<typeof createWorkspaceSubmission>;

const baseSHA = sha("a");
const mockHub = (
  parentOperation: SubmissionArgs[1]["parentOperation"],
  connected: () => boolean = () => true,
): SubmissionArgs[1] => ({ connected, parentOperation });

const submitInput = (
  workspaceID: string,
  message = "Submit saved checkout",
  extra: Partial<Parameters<ReturnType<typeof createWorkspaceSubmission>["submit"]>[1]> = {},
) => ({
  requestID: uid(),
  workspaceID,
  expectedHead: baseSHA,
  expectedRemoteHead: baseSHA,
  message,
  ...extra,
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
      cfg.writer ?? { protect: async () => {} },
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
  "pre-commit rejection returns 409 without journaling before or after a valid submission: %s",
  (rejection) => {
    const commit = sha("e");
    let [remote, rejectNext] = [baseSHA, true];
    const calls: string[] = [];
    return withSubmission(
      () => ({
        hub: mockHub(async (_attemptID, input) => {
          calls.push(input.action);
          if (rejectNext && input.action === "git-prepare-commit") throw Error(rejection);
          if (input.action === "git-push") remote = commit;
          return { commitSHA: commit, remoteSHA: remote };
        }),
        getBranch: async () => ({ name: "branch", headSha: remote }),
      }),
      async (f, submission) => {
        await expect(
          submission.submit(f.userID, submitInput(f.workspaceID, "Rejected initial")),
        ).rejects.toMatchObject({ code: "conflict", status: 409, message: rejection });
        expect(calls).toEqual(["git-prepare-commit"]);
        expect(
          await f.database
            .client`SELECT id FROM kabiro.change WHERE id=${f.changeID} AND meta->'submission' IS NOT NULL`,
        ).toHaveLength(0);
        expect(await f.database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
        expect(await approvalCount(f)).toHaveLength(0);

        rejectNext = false;
        const firstInput = submitInput(f.workspaceID, "Valid initial submission");
        expect(await submission.submit(f.userID, firstInput)).toMatchObject({
          state: "succeeded",
          commitSHA: commit,
        });

        rejectNext = true;
        await expect(
          submission.submit(
            f.userID,
            submitInput(f.workspaceID, "Empty follow-up", {
              expectedHead: commit,
              expectedRemoteHead: commit,
            }),
          ),
        ).rejects.toMatchObject({ code: "conflict", status: 409, message: rejection });
        const [saved] = await f.database.client<Record<string, unknown>[]>`
          SELECT head_sha AS head, failure AS "commitError", meta->'submission'->>'id' AS "submissionID",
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

test("shared submission confirms Kabiro branch writer, lets collaborator replay idempotently, and grants no Delivery approval", () => {
  const peer = uid();
  const commit = sha("d");
  let [remote, connected, controlWriter] = [baseSHA, true, false];
  const calls: string[] = [];
  return withSubmission(
    (f) => ({
      beforeCreate: async () => {
        await seedDeveloper(f.database.client, f.projectID, f.userID, { id: peer, name: "Peer" });
      },
      hub: mockHub(
        async (attemptID, input) => {
          expect(attemptID).toBe(f.attemptID);
          calls.push(String(input.action));
          if (input.action === "git-push") {
            if (!controlWriter) throw new Error("protected branch denies Kabiro push: 403");
            expect([input["expectedSha"], input["repositoryURL"]]).toEqual([
              baseSHA,
              "https://owned-build.kabiro.invalid/owned/owned-build.git",
            ]);
            remote = commit;
            return { remoteSHA: commit };
          }
          return { commitSHA: commit };
        },
        () => connected,
      ),
      getBranch: async () => ({ name: "branch", headSha: remote }),
      credentials: { username: "kabiro-control", password: "fixture-not-retained" },
      writer: {
        protect: async (changeID: string, writers: readonly string[]) => {
          expect([changeID, writers]).toEqual([f.changeID, ["kabiro-control"]]);
          controlWriter = true;
          calls.push("control-writer-confirmed");
        },
      },
    }),
    async (f, service) => {
      const input = submitInput(f.workspaceID, "Submit reviewed shared source");
      const result = await service.submit(peer, input);
      expect(result).toMatchObject({ state: "succeeded", commitSHA: commit, submittedBy: peer });
      expect(await service.submit(peer, input)).toEqual(result);
      connected = false;
      expect(await service.submit(peer, input)).toEqual(result);
      expect(calls).toEqual(["git-prepare-commit", "control-writer-confirmed", "git-push"]);
      const [saved] = await f.database.client<{ head: string; source: string }[]>`
        SELECT head_sha AS head, meta->>'commitSource' AS source FROM kabiro.change WHERE id=${f.changeID}`;
      expect(saved).toEqual({ head: commit, source: "workspace" });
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
        hub: mockHub(async (_attemptID, input) => {
          calls.push(input.action);
          return { commitSHA: sha("d") };
        }),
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

test.each(["absent", "stopped", "failed", "waiting", "later-stop"] as const)(
  "Workspace submission respects exact-candidate checks after prior Session state: %s",
  (previousSession) => {
    const commit = sha("f");
    let [remote, checksPassed] = [baseSHA, false];
    return withSubmission(
      (f) => ({
        beforeCreate: async () => {
          const sql = f.database.client;
          if (previousSession === "absent")
            await sql`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_updated_at=NULL,session_active_turn_id=NULL,meta=meta - 'sessionLastError' WHERE id=${f.changeID}`;
          else
            await sql`UPDATE kabiro.change SET session_state=${["failed", "waiting"].includes(previousSession) ? previousSession : "stopped"},session_updated_at=clock_timestamp() WHERE id=${f.changeID}`;
          await sql`UPDATE kabiro.change SET state='failed',failure='Previous Coding failed' WHERE id=${f.changeID}`;
        },
        hub: mockHub(async (_attemptID, input) => {
          if (input.action === "git-push") remote = commit;
          return { commitSHA: commit, remoteSHA: remote };
        }),
        getBranch: async () => ({ name: "branch", headSha: remote }),
      }),
      async (f, submission) => {
        const sql = f.database.client;
        const [verificationStarts, reviewTurns, revokedRunners] = [
          [] as string[],
          [] as string[],
          [] as number[],
        ];
        const delivery = await mockDelivery(
          f.database,
          {
            protectBranch: async () => {},
            ensurePullRequest: async () => ({
              number: 1,
              url: "https://owned-build.kabiro.invalid/owned/owned-build/pulls/1",
              headSha: commit,
              merged: false,
            }),
            getPullRequest: async () => ({ number: 1, headSha: commit, merged: false }),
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
          },
          {
            runtime: {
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
              pause: async () => {
                throw new Error("Must not pause Workspace");
              },
            },
            agent: {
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
                throw new Error("Must not fabricate Coding turn");
              },
            },
            integration: {
              reconcile: async () => {
                throw new Error("Unchanged base needs no integration");
              },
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
            await sql`UPDATE kabiro.change SET session_state='stopped',session_updated_at=clock_timestamp() WHERE id=${f.changeID}`;
            await delivery.sweep();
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
          await delivery.sweep();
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
          const sessions = await sql<{ state: string; session: string; attempt: string }[]>`
            SELECT session_state AS state,opencode_session_id AS session,session_runtime_attempt_id AS attempt
            FROM kabiro.change WHERE id=${f.changeID} AND session_state IS NOT NULL`;
          expect([...sessions]).toEqual(
            previousSession === "absent"
              ? []
              : [{ state: "committed", session: f.sessionID, attempt: f.attemptID }],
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
      withTestDb(
        async (database) => {
          const owned = await fixture(undefined, undefined, database);
          try {
            const workspaceID = personalWorkspaceIdentity(
              owned.projectID,
              owned.userID,
            ).workspaceID;
            const next = sha("b");
            await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
            VALUES(${workspaceID},${owned.projectID},'personal',${owned.userID},'main',${baseSHA},${owned.userID})`;
            const attemptID = await recordUncreatedWorkspaceAttempt(database, {
              workspaceID,
              generation: 1,
              createdBy: owned.userID,
              connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
            });

            let [mode, sends, remoteHead] = ["ok" as "ok" | "rejected", 0, baseSHA];
            const hub: Pick<RuntimeHub, "connected" | "parentOperation"> = {
              connected: (id) => id === attemptID || id === owned.attemptID,
              async parentOperation(id, operation) {
                expect(id).toBe(attemptID);
                const input = JSON.parse(String(operation["data"])) as {
                  action: string;
                  repository?: string;
                };
                sends++;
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
            await expect(git.read(workspaceID, uid())).rejects.toThrow(
              "Account access is disabled",
            );
            const peer = await seedDeveloper(database.client, owned.projectID, owned.userID, {
              name: "Peer",
            });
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
              git.mutate(workspaceID, owned.userID, "pull", {
                commandID: uid(),
                expectedHead: next,
              }),
            ).rejects.toThrow("Commit changes first");

            mode = "ok";
            await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
            const beforeRevoked = sends;
            await expect(
              git.mutate(workspaceID, owned.userID, "fetch", {
                commandID: uid(),
                expectedHead: next,
              }),
            ).rejects.toThrow("Developer access required");
            expect(sends).toBe(beforeRevoked);

            await database.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
            await database.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
            const beforeStopped = sends;
            await expect(
              git.mutate(workspaceID, owned.userID, "fetch", {
                commandID: uid(),
                expectedHead: next,
              }),
            ).rejects.toThrow("Open your Workspace before using Git");
            expect(sends).toBe(beforeStopped);
          } finally {
            owned.restoreEnvironment();
          }
        },
        { endTimeout: 2 },
      ),
    ),
  30_000,
);
