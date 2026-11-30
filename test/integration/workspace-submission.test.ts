import { expect, test } from "bun:test";
import type { createForgejoClient } from "#forge/forge";
import { createAgentCandidates } from "../../apps/kabiro/src/agent/candidate-agent";
import { createReviewAdmission } from "../../apps/kabiro/src/agent/review-admission";
import { createDeliveryController } from "../../apps/kabiro/src/delivery/controller";
import { createWorkspaceSubmission } from "../../apps/kabiro/src/workspace/submission";
import { fixture } from "../fixtures/change-agent-turns";

const writing = { fenceSource: async () => {}, protect: async () => {} };

test("Agent recovery leaves an unconfirmed Workspace candidate to its original source owner", async () => {
  const f = await fixture();
  const base = "a".repeat(40),
    commit = "d".repeat(40);
  let remote = base;
  const calls: string[] = [];
  await f.database.client`UPDATE kabiro.change_writer
    SET state='human',user_id=${f.userID},epoch=epoch+1 WHERE change_id=${f.changeID}`;
  const submission = createWorkspaceSubmission(
    f.database,
    {
      connected: () => true,
      parentOperation: async (_attemptID, input, beforeSend) => {
        await beforeSend?.(() => calls.push(input.action));
        if (input.action === "git-prepare-commit") throw Error("Lost prepared commit receipt");
        if (input.action === "git-push") remote = commit;
        return { commitSHA: commit, remoteSHA: remote };
      },
    },
    { assertSaved: async () => {} },
    { getBranch: async () => ({ name: "branch", headSha: remote }) },
    { username: "fixture", password: "fixture" },
    writing,
  );
  const input = {
    requestID: crypto.randomUUID(),
    workspaceID: f.workspaceID,
    expectedHead: base,
    expectedRemoteHead: base,
    message: "Submit saved source",
  };
  try {
    await expect(submission.submit(f.userID, input)).rejects.toThrow("Lost prepared commit");
    const candidates = createAgentCandidates(f.database, f.hub, () => false);
    expect(await candidates.pending()).toHaveLength(0);
    await candidates.reconcile(input.requestID, true);
    await candidates.recoverRuntime(f.attemptID);
    expect(f.commitCalls).toEqual([]);
    const [unconfirmed] = await f.database.client<
      { source: string; state: string; completed: Date | null }[]
    >`SELECT source::text,state,completed_at AS completed FROM kabiro.change_commit_operation
      WHERE id=${input.requestID}`;
    expect(unconfirmed).toEqual({ source: "workspace", state: "commit-intended", completed: null });
    await submission.recover();
    expect(await submission.observe(f.userID, input.requestID)).toMatchObject({
      state: "succeeded",
      commitSHA: commit,
    });
    expect(calls).toEqual(["git-prepare-commit", "git-observe-commit", "git-push"]);
  } finally {
    await submission.close();
    await f.database
      .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
    await f.dispose();
  }
}, 30000);

test.each([
  "workspace has no changes to commit",
  "workspace HEAD no longer matches the commit intent",
  "an ordinary commit cannot accept an unadmitted merge",
])(
  "Workspace candidate rejection retains its intent and returns the writer: %s",
  async (error) => {
    const f = await fixture();
    const base = "a".repeat(40);
    const calls: string[] = [];
    await f.database.client`UPDATE kabiro.change_writer
    SET state='human',user_id=${f.userID},epoch=epoch+1 WHERE change_id=${f.changeID}`;
    const [original] = await f.database.client<{ epoch: string }[]>`
    SELECT epoch::text FROM kabiro.change_writer WHERE change_id=${f.changeID}`;
    const submission = createWorkspaceSubmission(
      f.database,
      {
        connected: () => true,
        parentOperation: async (_attemptID, input, beforeSend) => {
          const [intent] = await f.database.client<{ state: string; source: string }[]>`
          SELECT state,source::text FROM kabiro.change_commit_operation WHERE id=${input.operationId}`;
          expect(intent).toEqual({ state: "commit-intended", source: "workspace" });
          await beforeSend?.(() => calls.push(input.action));
          throw Error(error);
        },
      },
      { assertSaved: async () => {} },
      { getBranch: async () => ({ name: "branch", headSha: base }) },
      { username: "fixture", password: "fixture" },
      writing,
    );
    const input = {
      requestID: crypto.randomUUID(),
      workspaceID: f.workspaceID,
      expectedHead: base,
      expectedRemoteHead: base,
      message: "Submit rejected checkout",
    };
    try {
      await expect(submission.submit(f.userID, input)).rejects.toThrow(error);
      expect(await submission.submit(f.userID, input)).toMatchObject({
        state: "failed",
        commitSHA: null,
      });
      const [writer] = await f.database.client<{ state: string; user: string; epoch: string }[]>`
      SELECT state,user_id AS user,epoch::text FROM kabiro.change_writer WHERE change_id=${f.changeID}`;
      expect(writer).toEqual({
        state: "human",
        user: f.userID,
        epoch: String(BigInt(original?.epoch ?? "0") + 2n),
      });
      expect(calls).toEqual(["git-prepare-commit"]);
      expect(await f.database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
      expect(await f.database.client`SELECT id FROM kabiro.delivery_approval`).toHaveLength(0);
    } finally {
      await submission.close();
      await f.database
        .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
      await f.dispose();
    }
  },
  30000,
);

test("shared submission fences human Source and confirms the Factory branch writer before pushing", async () => {
  const f = await fixture();
  const base = "a".repeat(40),
    commit = "d".repeat(40);
  let remote = base,
    controlWriter = false;
  const calls: string[] = [];
  await f.database
    .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1
      WHERE change_id=${f.changeID}`;
  const service = createWorkspaceSubmission(
    f.database,
    {
      connected: () => true,
      parentOperation: async (_attemptID, input, beforeSend) => {
        await beforeSend?.(() => calls.push(input.action));
        if (input.action === "git-push") {
          if (!controlWriter) throw new Error("protected branch denies the Factory push: 403");
          remote = commit;
        }
        return { commitSHA: commit, remoteSHA: remote };
      },
    },
    { assertSaved: async () => {} },
    { getBranch: async () => ({ name: "branch", headSha: remote }) },
    { username: "factory-control", password: "fixture" },
    {
      fenceSource: async (changeID: string, epoch: string, writable: boolean) => {
        expect(changeID).toBe(f.changeID);
        expect(writable).toBe(false);
        // The real Source fence owns a transaction. Submission must release its
        // admission lock before invoking it, rather than deadlocking handoff.
        await f.database.client.begin(async (sql) => {
          const [writer] = await sql<{ state: string; epoch: string }[]>`
            SELECT state,epoch::text FROM kabiro.change_writer
            WHERE change_id=${changeID} FOR UPDATE NOWAIT`;
          expect(writer).toEqual({ state: "unassigned", epoch });
        });
        calls.push("source-fenced");
      },
      protect: async (changeID: string, writers: readonly string[]) => {
        expect(changeID).toBe(f.changeID);
        expect(writers).toEqual(["factory-control"]);
        controlWriter = true;
        calls.push("control-writer-confirmed");
      },
    },
  );
  try {
    const result = await service.submit(f.userID, {
      requestID: crypto.randomUUID(),
      workspaceID: f.workspaceID,
      expectedHead: base,
      expectedRemoteHead: base,
      message: "Submit saved human changes",
    });
    expect(result.state).toBe("succeeded");
    expect(calls).toEqual([
      "source-fenced",
      "git-prepare-commit",
      "source-fenced",
      "control-writer-confirmed",
      "git-push",
    ]);
  } finally {
    await service.close();
    await f.database
      .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
    await f.dispose();
  }
}, 30000);

test.each(["Source fence", "branch protection"])(
  "shared submission waits for acknowledged %s and retries only the original commit intent",
  async (boundary) => {
    const f = await fixture();
    const base = "a".repeat(40),
      commit = "d".repeat(40);
    let remote = base,
      loseReply = true;
    const sent: string[] = [];
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1
        WHERE change_id=${f.changeID}`;
    const service = createWorkspaceSubmission(
      f.database,
      {
        connected: () => true,
        parentOperation: async (_attemptID, input, beforeSend) => {
          await beforeSend?.(() => sent.push(input.action));
          if (input.action === "git-push") remote = commit;
          return { commitSHA: commit, remoteSHA: remote };
        },
      },
      { assertSaved: async () => {} },
      { getBranch: async () => ({ name: "branch", headSha: remote }) },
      { username: "factory-control", password: "fixture" },
      {
        fenceSource: async () => {
          if (boundary === "Source fence" && loseReply) {
            loseReply = false;
            throw new Error("Source fence acknowledgement lost");
          }
        },
        protect: async () => {
          if (boundary === "branch protection" && loseReply) {
            loseReply = false;
            throw new Error("branch protection acknowledgement lost");
          }
        },
      },
    );
    const input = {
      requestID: crypto.randomUUID(),
      workspaceID: f.workspaceID,
      expectedHead: base,
      expectedRemoteHead: base,
      message: "Submit saved checkout",
    };
    try {
      await expect(service.submit(f.userID, input)).rejects.toThrow("acknowledgement lost");
      expect(remote).toBe(base);
      expect(sent).toEqual(boundary === "Source fence" ? [] : ["git-prepare-commit"]);
      const [intent] = await f.database.client<
        { state: string; attempted: boolean; commit: string | null }[]
      >`SELECT commit_op.state,(submission.payload->>'prepareAttemptedAt') IS NOT NULL AS attempted,
        commit_op.commit_sha AS commit FROM kabiro.operation submission
        JOIN kabiro.change_commit_operation commit_op ON commit_op.id=submission.id
        WHERE submission.id=${input.requestID} AND submission.kind='workspace.submission'`;
      expect(intent).toEqual(
        boundary === "Source fence"
          ? { state: "commit-intended", attempted: false, commit: null }
          : { state: "push-intended", attempted: true, commit },
      );
      expect((await service.submit(f.userID, input)).state).toBe("succeeded");
      expect(sent).toEqual(["git-prepare-commit", "git-push"]);
    } finally {
      await service.close();
      await f.database
        .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
      await f.dispose();
    }
  },
  30000,
);

test.each(["writer epoch", "Project access"])(
  "shared submission rechecks %s after Source fencing before granting control writing",
  async (boundary) => {
    const f = await fixture();
    const sent: string[] = [];
    let grants = 0;
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1
        WHERE change_id=${f.changeID}`;
    const service = createWorkspaceSubmission(
      f.database,
      {
        connected: () => true,
        parentOperation: async (_attemptID, input, beforeSend) => {
          await beforeSend?.(() => sent.push(input.action));
          return { commitSHA: "d".repeat(40) };
        },
      },
      { assertSaved: async () => {} },
      { getBranch: async () => ({ name: "branch", headSha: "a".repeat(40) }) },
      { username: "factory-control", password: "fixture" },
      {
        fenceSource: async () => {
          if (boundary === "writer epoch")
            await f.database.client`UPDATE kabiro.change_writer SET epoch=epoch+1
              WHERE change_id=${f.changeID}`;
          else
            await f.database.client`UPDATE kabiro.project_membership SET role='product-contributor'
              WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        },
        protect: async () => {
          grants++;
        },
      },
    );
    try {
      await expect(
        service.submit(f.userID, {
          requestID: crypto.randomUUID(),
          workspaceID: f.workspaceID,
          expectedHead: "a".repeat(40),
          expectedRemoteHead: "a".repeat(40),
          message: "Submit saved checkout",
        }),
      ).rejects.toThrow(
        boundary === "writer epoch"
          ? "Shared submission authority changed"
          : "Developer access required",
      );
      expect(sent).toEqual([]);
      expect(grants).toBe(0);
    } finally {
      await service.close();
      await f.database
        .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
      await f.dispose();
    }
  },
  30000,
);

test("a collaborator submits the saved shared Ticket checkout once without granting Delivery approval", async () => {
  const f = await fixture();
  const peer = crypto.randomUUID();
  const sha = "d".repeat(40),
    base = "a".repeat(40);
  let remote = base;
  const calls: string[] = [];
  let losePrepared = true;
  let connected = true;
  await f.database
    .client`INSERT INTO auth."user"(id,name,email)VALUES(${peer},'Shared developer',${`${peer}@factory.invalid`})`;
  await f.database
    .client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)VALUES(${f.projectID},${peer},'developer',${f.userID})`;
  await f.database
    .client`UPDATE kabiro.development_workspace SET collaboration_enabled=true WHERE id=${f.workspaceID}`;
  await f.database
    .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1 WHERE change_id=${f.changeID}`;
  const hub = {
    connected: () => connected,
    parentOperation: async (
      attemptID: string,
      input: Record<string, string | number>,
      beforeSend?: (send: () => void) => Promise<void>,
    ) => {
      expect(attemptID).toBe(f.attemptID);
      await beforeSend?.(() => {});
      calls.push(String(input["action"]));
      if (input["action"] === "git-prepare-commit" && losePrepared) {
        losePrepared = false;
        throw new Error("lost exact commit response");
      }
      if (input["action"] === "git-push") {
        expect(input["expectedSha"]).toBe(base);
        expect(input["repositoryURL"]).toBe(
          "https://owned-build.factory.invalid/owned/owned-build.git",
        );
        remote = sha;
        return { remoteSHA: sha };
      }
      return { commitSHA: sha };
    },
  };
  const service = createWorkspaceSubmission(
    f.database,
    hub,
    { assertSaved: async () => {} },
    { getBranch: async () => ({ name: "branch", headSha: remote }) },
    { username: "fixture", password: "fixture-not-retained" },
    writing,
  );
  const input = {
    requestID: crypto.randomUUID(),
    workspaceID: f.workspaceID,
    expectedHead: base,
    expectedRemoteHead: base,
    message: "Submit reviewed shared source",
  };
  try {
    await expect(service.submit(peer, input)).rejects.toThrow("lost exact commit response");
    expect((await service.observe(peer, input.requestID)).state).toBe("commit-intended");
    const result = await service.submit(peer, input);
    expect(result).toMatchObject({ state: "succeeded", commitSHA: sha, submittedBy: peer });
    expect(await service.submit(peer, input)).toEqual(result);
    connected = false;
    expect(await service.submit(peer, input)).toEqual(result);
    expect(calls).toEqual(["git-prepare-commit", "git-observe-commit", "git-push"]);
    await expect(service.submit(peer, { ...input, message: "changed decision" })).rejects.toThrow(
      "different input",
    );
    const [commit] = await f.database.client<
      { source: string; sha: string; remote: string }[]
    >`SELECT source::text,commit_sha AS sha,observed_remote_sha AS remote FROM kabiro.change_commit_operation WHERE id=${input.requestID}`;
    expect(commit).toEqual({ source: "workspace", sha, remote: sha });
    expect(
      await f.database
        .client`SELECT id FROM kabiro.delivery_approval WHERE change_id=${f.changeID}`,
    ).toHaveLength(0);
    const [writer] = await f.database.client<
      { state: string }[]
    >`SELECT state FROM kabiro.change_writer WHERE change_id=${f.changeID}`;
    expect(writer?.state).toBe("unassigned");
  } finally {
    await service.close();
    await f.database
      .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
    await f.dispose();
  }
}, 30000);

test.each([
  "insecure Forge",
  "foreign Forge",
  "wrong port",
  "file repository",
  "foreign repository",
])(
  "shared submission rejects %s before reserving a commit or sending credentials",
  async (boundary) => {
    const f = await fixture();
    const calls: string[] = [];
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1
      WHERE change_id=${f.changeID}`;
    if (boundary === "insecure Forge")
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "http://owned-build.factory.invalid";
    else if (boundary === "foreign Forge")
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://not-admitted.factory.invalid";
    else if (boundary === "wrong port")
      process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://owned-build.factory.invalid:8443";
    else
      await f.database.client`UPDATE kabiro.project SET repository_url=${
        boundary === "file repository"
          ? "file:///private/owned-build.git"
          : "https://not-admitted.factory.invalid/owned/owned-build.git"
      } WHERE id=${f.projectID}`;
    const service = createWorkspaceSubmission(
      f.database,
      {
        connected: () => true,
        parentOperation: async (_attemptID, input, beforeSend) => {
          await beforeSend?.(() => calls.push(input.action));
          return { commitSHA: "d".repeat(40) };
        },
      },
      { assertSaved: async () => {} },
      { getBranch: async () => ({ name: "branch", headSha: "a".repeat(40) }) },
      { username: "fixture", password: "must-not-be-forwarded" },
      writing,
    );
    try {
      await expect(
        service.submit(f.userID, {
          requestID: crypto.randomUUID(),
          workspaceID: f.workspaceID,
          expectedHead: "a".repeat(40),
          expectedRemoteHead: "a".repeat(40),
          message: "Submit saved checkout",
        }),
      ).rejects.toThrow("Native Git");
      expect(calls).toEqual([]);
      expect(
        await f.database.client`SELECT id FROM kabiro.operation WHERE kind='workspace.submission'`,
      ).toHaveLength(0);
      const [writer] = await f.database.client<{ state: string }[]>`
        SELECT state FROM kabiro.change_writer WHERE change_id=${f.changeID}`;
      expect(writer?.state).toBe("human");
    } finally {
      await service.close();
      await f.dispose();
    }
  },
  30000,
);

test.each([
  "repository path",
  "Forge origin",
  "Workspace Stop",
  "Agent Stop",
  "native Delete",
  "Project access",
])(
  "shared push rechecks %s at its actual Parent frame and retains the exact unconfirmed commit",
  async (boundary) => {
    const f = await fixture();
    const sent: string[] = [];
    let remote = "a".repeat(40);
    const commit = "d".repeat(40);
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1
      WHERE change_id=${f.changeID}`;
    const service = createWorkspaceSubmission(
      f.database,
      {
        connected: () => true,
        parentOperation: async (_attemptID, input, beforeSend) => {
          if (input.action === "git-push") {
            if (boundary === "repository path")
              await f.database
                .client`UPDATE kabiro.project SET repository_url='https://owned-build.factory.invalid/other/project.git'
                WHERE id=${f.projectID}`;
            else if (boundary === "Forge origin")
              process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://not-admitted.factory.invalid";
            else if (boundary === "Workspace Stop")
              await f.database
                .client`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${f.attemptID}`;
            else if (boundary === "Agent Stop")
              await f.database
                .client`UPDATE kabiro.change_agent_session SET state='stopped',stop_pending=true,stop_id=${crypto.randomUUID()}
                WHERE change_id=${f.changeID}`;
            else if (boundary === "native Delete")
              await f.database
                .client`UPDATE kabiro.runtime_attempt SET delete_intended_at=now() WHERE id=${f.attemptID}`;
            else
              await f.database
                .client`UPDATE kabiro.project_membership SET role='product-contributor'
                WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
          }
          await beforeSend?.(() => sent.push(input.action));
          if (input.action === "git-push") remote = commit;
          return { commitSHA: commit, remoteSHA: remote };
        },
      },
      { assertSaved: async () => {} },
      { getBranch: async () => ({ name: "branch", headSha: remote }) },
      { username: "fixture", password: "must-not-be-forwarded" },
      writing,
    );
    const requestID = crypto.randomUUID();
    try {
      await expect(
        service.submit(f.userID, {
          requestID,
          workspaceID: f.workspaceID,
          expectedHead: "a".repeat(40),
          expectedRemoteHead: "a".repeat(40),
          message: "Submit saved checkout",
        }),
      ).rejects.toThrow(
        boundary === "repository path"
          ? "Submission destination changed"
          : boundary === "Forge origin"
            ? "Native Git requires"
            : boundary === "Project access"
              ? "Developer access required"
              : "Submission dispatch no longer matches",
      );
      expect(sent).toEqual(["git-prepare-commit"]);
      expect(remote).toBe("a".repeat(40));
      const [intent] = await f.database.client<{ state: string; commit: string }[]>`
        SELECT state,commit_sha AS commit FROM kabiro.change_commit_operation WHERE id=${requestID}`;
      expect(intent).toEqual({ state: "push-intended", commit });
    } finally {
      await service.close();
      await f.database
        .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
      await f.dispose();
    }
  },
  30000,
);

test.each([
  "absent",
  "stopped",
  "failed",
  "waiting",
  "later-stop",
  "newer-writer",
  "pending-stop",
] as const)(
  "Workspace submission respects exact-candidate checks after prior Session state: %s",
  async (previousSession) => {
    const f = await fixture();
    const stopID = crypto.randomUUID();
    const base = "a".repeat(40),
      commit = "f".repeat(40);
    let remote = base,
      checksPassed = false;
    if (previousSession === "absent")
      await f.database
        .client`DELETE FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
    else
      await f.database.client`UPDATE kabiro.change_agent_session
      SET state=${["failed", "waiting"].includes(previousSession) ? previousSession : "stopped"},
        stop_id=${stopID},stop_pending=false,updated_at=clock_timestamp()
      WHERE change_id=${f.changeID}`;
    await f.database
      .client`UPDATE kabiro.change SET state='failed',failure='Previous Coding failed' WHERE id=${f.changeID}`;
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1 WHERE change_id=${f.changeID}`;
    const submission = createWorkspaceSubmission(
      f.database,
      {
        connected: () => true,
        parentOperation: async (_attemptID, input, beforeSend) => {
          await beforeSend?.(() => {});
          if (input.action === "git-push") remote = commit;
          return { commitSHA: commit, remoteSHA: remote };
        },
      },
      { assertSaved: async () => {} },
      { getBranch: async () => ({ name: "branch", headSha: remote }) },
      { username: "fixture", password: "fixture" },
      writing,
    );
    const verificationStarts: string[] = [],
      reviewTurns: string[] = [],
      revokedRunners: number[] = [];
    const forge = {
      ensureDefaultBranchProtection: async () => {},
      ensurePullRequest: async () => ({
        number: 1,
        url: "https://owned-build.factory.invalid/owned/owned-build/pulls/1",
        headSha: commit,
        merged: false,
      }),
      getPullRequest: async () => ({ number: 1, headSha: commit, merged: false }),
      getDefaultBranch: async () => ({ headSha: base }),
      getFile: async () => "protected workflow",
      listFiles: async () => [],
      listActionRuns: async () => [
        {
          id: 1,
          workflowID: "kabiro-verification.yml",
          event: "pull_request",
          status: checksPassed ? "success" : "waiting",
          url: "https://owned-build.factory.invalid/owned/owned-build/actions/runs/1",
        },
      ],
      registerEphemeralRunner: async () => ({
        id: 42,
        uuid: "9adfd2a8-5bd3-412f-af74-7cbdc0e0a542",
        token: "owned-fixture-token",
      }),
      deleteRunner: async (_repository: unknown, id: number) => {
        revokedRunners.push(id);
      },
      observeVerification: async () => ({ status: "success", complete: true }),
    } as unknown as ReturnType<typeof createForgejoClient>;
    const delivery = createDeliveryController(
      f.database,
      {
        startVerification: async (verificationID) => {
          verificationStarts.push(verificationID);
          // Native Verification uses a separate Actor. This controller fixture
          // never stops or reassigns the canonical Ticket Workspace.
          const [canonical] = await f.database.client<{ state: string }[]>`
          SELECT state FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
          expect(canonical?.state).toBe("ready");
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
          const admitted = await createReviewAdmission(f.database, async (_sql, context) => {
            expect(context).toEqual({ projectID: f.projectID, userID: f.userID });
            return { modelId: "project-review-model" };
          })(changeID, reviewID, userID);
          expect(admitted.turn.authority).toMatchObject({
            mode: "build",
            modelId: "project-review-model",
            requirementRevisionId: f.revisionID,
            review: { verificationId: verificationStarts[0], commitSha: commit, baseSha: base },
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
        await f.database.client`SELECT id FROM kabiro.agent_turn WHERE change_id=${f.changeID}`,
      ).toHaveLength(0);
      await submission.submit(f.userID, {
        requestID: crypto.randomUUID(),
        workspaceID: f.workspaceID,
        expectedHead: base,
        expectedRemoteHead: base,
        message: "Submit human implementation",
      });
      if (previousSession === "later-stop")
        await f.database.client`UPDATE kabiro.change_agent_session
        SET state='stopped',stop_id=${crypto.randomUUID()},updated_at=clock_timestamp()
        WHERE change_id=${f.changeID}`;
      if (previousSession === "newer-writer")
        await f.database.client`UPDATE kabiro.change_writer
        SET state='human',user_id=${f.userID},epoch=epoch+1,updated_at=now()
        WHERE change_id=${f.changeID}`;
      if (previousSession === "pending-stop")
        await f.database.client`UPDATE kabiro.change_agent_session
        SET stop_pending=true,updated_at=clock_timestamp() WHERE change_id=${f.changeID}`;
      await delivery.sweep();
      if (["later-stop", "newer-writer", "pending-stop"].includes(previousSession)) {
        expect(verificationStarts).toHaveLength(0);
        expect(reviewTurns).toHaveLength(0);
        const [session] = await f.database.client<{ state: string }[]>`
        SELECT state FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
        expect(session?.state).toBe("stopped");
        expect(
          await f.database.client`SELECT id FROM kabiro.agent_turn WHERE change_id=${f.changeID}`,
        ).toHaveLength(0);
        return;
      }
      const [change] = await f.database.client<
        { failure: string | null }[]
      >`SELECT failure FROM kabiro.change WHERE id=${f.changeID}`;
      expect(change?.failure).toBeNull();
      expect(verificationStarts).toHaveLength(1);
      const [verification] = await f.database.client<
        { commit: string; state: string }[]
      >`SELECT commit_sha AS commit,state FROM kabiro.verification WHERE change_id=${f.changeID}`;
      expect(verification).toEqual({ commit, state: "runner-starting" });
      checksPassed = true;
      await delivery.sweep();
      expect(reviewTurns).toHaveLength(1);
      expect(revokedRunners).toEqual([42]);
      const sessions = await f.database.client<
        { state: string; session: string; attempt: string; stop: string }[]
      >`
      SELECT state,opencode_session_id AS session,runtime_attempt_id AS attempt,stop_id AS stop
      FROM kabiro.change_agent_session WHERE change_id=${f.changeID}`;
      expect([...sessions]).toEqual(
        previousSession === "absent"
          ? []
          : [{ state: "committed", session: f.sessionID, attempt: f.attemptID, stop: stopID }],
      );
      expect(
        await f.database
          .client`SELECT id FROM kabiro.agent_turn WHERE change_id=${f.changeID} AND input->>'kind'<>'change-review'`,
      ).toHaveLength(0);
      expect(
        await f.database
          .client`SELECT id FROM kabiro.delivery_approval WHERE change_id=${f.changeID}`,
      ).toHaveLength(0);
    } finally {
      await delivery.close();
      await submission.close();
      await f.database
        .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
      await f.dispose();
    }
  },
  30000,
);

test("a lost native push retains its original repository and cannot be retargeted by Project edits", async () => {
  const f = await fixture();
  const original = "https://owned-build.factory.invalid/owned/owned-build.git";
  const requestID = crypto.randomUUID();
  const commit = "e".repeat(40);
  const sent: string[] = [],
    observed: string[] = [];
  let pushed = false;
  await f.database
    .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1
    WHERE change_id=${f.changeID}`;
  const service = createWorkspaceSubmission(
    f.database,
    {
      connected: () => true,
      parentOperation: async (_attemptID, input, beforeSend) => {
        await beforeSend?.(() => sent.push(input.action));
        if (input.action === "git-push") {
          expect(input["repositoryURL"]).toBe(original);
          pushed = true;
          throw new Error("lost original push acknowledgement");
        }
        return { commitSHA: commit };
      },
    },
    { assertSaved: async () => {} },
    {
      getBranch: async (repository) => {
        observed.push(`${repository.owner}/${repository.name}`);
        return { name: "branch", headSha: pushed ? commit : "a".repeat(40) };
      },
    },
    { username: "fixture", password: "fixture" },
    writing,
  );
  const input = {
    requestID,
    workspaceID: f.workspaceID,
    expectedHead: "a".repeat(40),
    expectedRemoteHead: "a".repeat(40),
    message: "Submit saved checkout",
  };
  try {
    await expect(service.submit(f.userID, input)).rejects.toThrow("lost original push");
    const [saved] = await f.database.client<{ repository: string; attempted: string }[]>`
      SELECT payload->>'repositoryUrl' AS repository,payload->>'prepareAttemptedAt' AS attempted
      FROM kabiro.operation WHERE id=${requestID} AND kind='workspace.submission'`;
    expect(saved?.repository).toBe(original);
    expect(saved?.attempted).not.toBeNull();
    for (const query of [
      f.database
        .client`UPDATE kabiro.operation SET payload=jsonb_set(payload,'{repositoryUrl}','"https://owned-build.factory.invalid/other/project.git"'::jsonb) WHERE id=${requestID} AND kind='workspace.submission'`,
      f.database
        .client`UPDATE kabiro.operation SET payload=jsonb_set(payload,'{remoteHead}',to_jsonb(${"f".repeat(40)}::text)) WHERE id=${requestID} AND kind='workspace.submission'`,
      f.database
        .client`UPDATE kabiro.operation SET payload=jsonb_set(payload,'{prepareAttemptedAt}','null'::jsonb) WHERE id=${requestID} AND kind='workspace.submission'`,
    ])
      await expect(Promise.resolve(query)).rejects.toThrow(
        "identity and dispatch facts are immutable",
      );
    await f.database
      .client`UPDATE kabiro.project SET repository_url='https://owned-build.factory.invalid/other/project.git'
      WHERE id=${f.projectID}`;
    expect((await service.submit(f.userID, input)).state).toBe("succeeded");
    expect(sent).toEqual(["git-prepare-commit", "git-push"]);
    expect(observed).toEqual(["owned/owned-build", "owned/owned-build"]);
    expect((await service.observe(f.userID, requestID)).commitSHA).toBe(commit);
  } finally {
    await service.close();
    await f.database
      .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
    await f.dispose();
  }
}, 30000);

test("shared submission refuses unsaved buffers and recovers a lost push by observing its exact SHA", async () => {
  const f = await fixture();
  const base = "a".repeat(40),
    commit = "e".repeat(40);
  let dirty = true,
    remote = base,
    pushes = 0;
  await f.database
    .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1 WHERE change_id=${f.changeID}`;
  const service = createWorkspaceSubmission(
    f.database,
    {
      connected: () => true,
      parentOperation: async (_attemptID, input, beforeSend) => {
        await beforeSend?.(() => {});
        if (input.action === "git-push") {
          pushes++;
          remote = commit;
          throw new Error("lost push acknowledgement");
        }
        return { commitSHA: commit };
      },
    },
    {
      assertSaved: async () => {
        if (dirty) throw new Error("Save shared buffers first");
      },
    },
    { getBranch: async () => ({ name: "branch", headSha: remote }) },
    { username: "fixture", password: "fixture" },
    writing,
  );
  const input = {
    requestID: crypto.randomUUID(),
    workspaceID: f.workspaceID,
    expectedHead: base,
    expectedRemoteHead: base,
    message: "Submit saved checkout",
  };
  try {
    await expect(service.submit(f.userID, input)).rejects.toThrow("Save shared buffers");
    expect(
      await f.database.client`SELECT id FROM kabiro.operation WHERE kind='workspace.submission'`,
    ).toHaveLength(0);
    dirty = false;
    await expect(service.submit(f.userID, input)).rejects.toThrow("lost push");
    await f.database
      .client`UPDATE kabiro.change SET state='failed',failure='A newer human decision' WHERE id=${f.changeID}`;
    await f.database
      .client`UPDATE kabiro.change_writer SET state='human',user_id=${f.userID},epoch=epoch+1 WHERE change_id=${f.changeID}`;
    expect((await service.submit(f.userID, input)).commitSHA).toBe(commit);
    expect(pushes).toBe(1);
    const [later] = await f.database.client<
      { state: string; failure: string }[]
    >`SELECT state,failure FROM kabiro.change WHERE id=${f.changeID}`;
    expect(later).toEqual({ state: "failed", failure: "A newer human decision" });
  } finally {
    await service.close();
    await f.database
      .client`DELETE FROM kabiro.operation WHERE kind='workspace.submission' AND scope_type='workspace' AND scope_id=${f.workspaceID}`;
    await f.dispose();
  }
}, 30000);
