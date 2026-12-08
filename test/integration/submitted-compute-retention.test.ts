import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createIdleCompute } from "../../apps/kabiro/src/coding/runtime/idle";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";

async function setup(reviewMS = 0) {
  const host = await kabiroProcess();
  const database = host.connect();
  try {
    const f = await candidateReviewFixture(undefined, database);
    const paused: string[] = [];
    const claims: string[] = [];
    let releases = 0;
    let rejectPause = false;
    let activeUse = false;
    const idle = createIdleCompute(
      database,
      {
        claimIdle(id) {
          claims.push(id);
          return !activeUse;
        },
        releaseIdle() {
          releases++;
        },
      },
      {
        async pause(id) {
          const [intent] = await database.client<{ state: string; stopping: boolean }[]>`
            SELECT state,stop_intended_at IS NOT NULL AS stopping FROM kabiro.runtime_attempt WHERE id=${id}`;
          expect(intent).toEqual({ state: "pausing", stopping: false });
          paused.push(id);
          if (rejectPause) {
            await database.client`
              INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,state,payload)
              VALUES(${crypto.randomUUID()},'runtime.actor_rpc','runtime_attempt',${id},
                ${`runtime.actor_rpc:suspend:${id}`},'attempted',
                ${JSON.stringify({ action: "suspend", attemptedAt: new Date().toISOString() })}::jsonb)
              ON CONFLICT (idempotency_key) DO NOTHING`;
            throw new Error("Owned Pause dispatch response unavailable");
          }
        },
      },
      1,
      1,
      reviewMS,
    );
    async function retained() {
      const [row] = await database.client`
        SELECT change.state,change.session_state AS session,change.session_active_turn_id AS turn,
          change.opencode_session_id AS native,workspace.id AS workspace,
          workspace.source_revision AS revision,
          (SELECT commit_sha FROM kabiro.change_commit_operation
            WHERE change_id=change.id AND state='succeeded' ORDER BY sequence DESC LIMIT 1) AS commit,
          (SELECT count(*) FROM kabiro.ticket WHERE id=change.ticket_id AND requirement_approval_id IS NOT NULL) AS approvals
        FROM kabiro.change change
        JOIN kabiro.development_workspace workspace ON workspace.change_id=change.id WHERE change.id=${f.changeID}`;
      return row;
    }
    return {
      ...f,
      idle,
      paused,
      claims,
      retained,
      setActiveUse(value: boolean) {
        activeUse = value;
      },
      releases: () => releases,
      setRejectPause(value: boolean) {
        rejectPause = value;
      },
      async close() {
        await idle.close();
        await database.client.end({ timeout: 0 });
        await host.dispose();
      },
    };
  } catch (cause) {
    await database.client.end({ timeout: 0 });
    await host.dispose();
    throw cause;
  }
}

test.each(["Coding", "completed Review"])(
  "idle submitted %s records Pause and retains its exact Session, commit and approvals",
  async (phase) => {
    const f = await setup();
    try {
      if (phase === "completed Review") {
        const turn = await f.activeReview();
        await f.turns.settle(
          turn.id,
          turn.ownerToken,
          "completed",
          "Owned read-only review completed",
          async (sql) => {
            await sql`UPDATE kabiro.candidate_review SET state='passed',completed_at=now(),
          result=${JSON.stringify({
            verdict: "passed",
            summary: "Owned read-only review completed",
            criteria: [
              { criterion: 1, status: "passed", evidence: "Owned exact candidate inspection" },
            ],
            findings: [],
            ui: "not-applicable",
          })}::jsonb WHERE id=${f.reviewID}`;
            await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
          },
        );
      }
      const before = await f.retained();
      await Promise.all([f.idle.sweep(), f.idle.sweep()]);
      expect(f.paused).toEqual([f.attemptID]);
      expect(await f.retained()).toEqual(before);
    } finally {
      await f.close();
    }
  },
);

test("failed submitted-compute Pause intent rolls back without dispatching native work", async () => {
  const f = await setup();
  try {
    await f.database.client.unsafe(
      "CREATE FUNCTION kabiro.owned_pause_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned Pause intent failure'; END $$; CREATE TRIGGER owned_pause_failure BEFORE UPDATE OF state ON kabiro.runtime_attempt FOR EACH ROW EXECUTE FUNCTION kabiro.owned_pause_failure()",
    );
    const before = await f.retained();
    await expect(f.idle.sweep()).rejects.toMatchObject({
      cause: { message: "Owned Pause intent failure" },
    });
    expect(f.paused).toEqual([]);
    expect(f.releases()).toBe(1);
    expect(await f.retained()).toEqual(before);
    const [runtime] = await f.database.client<{ state: string; stopping: boolean }[]>`
      SELECT state,stop_intended_at IS NOT NULL AS stopping FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
    expect(runtime).toEqual({ state: "ready", stopping: false });
  } finally {
    await f.close();
  }
});

test("a lost idle Pause response retains intent without repeating native dispatch", async () => {
  const f = await setup();
  try {
    const before = await f.retained();
    f.setRejectPause(true);
    await expect(f.idle.sweep()).rejects.toThrow("Owned Pause dispatch response unavailable");
    const [intent] = await f.database.client<{ state: string; stopping: boolean }[]>`
      SELECT state,stop_intended_at IS NOT NULL AS stopping FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
    expect(intent).toEqual({ state: "pausing", stopping: false });
    await f.idle.sweep();
    expect(f.paused).toEqual([f.attemptID]);
    expect(f.releases()).toBe(0);
    expect(await f.retained()).toEqual(before);
  } finally {
    await f.close();
  }
});

test.each([
  "settled",
  "human",
  "unknown-session",
  "active-use",
  "pending",
  "uncertain",
  "unfinished",
] as const)(
  "known failed Coding pauses idle execution without discarding its Session: %s",
  async (condition) => {
    const f = await setup();
    try {
      const admitted = await createChangeAdmission(f.database, buildModelID).admit(
        f.changeID,
        f.userID,
        { kind: "change-prompt", commandId: crypto.randomUUID(), text: "Owned failed work" },
      );
      const turn = await f.turns.claimPending(admitted.turn.id);
      if (!turn?.ownerToken) throw new Error("Owned failed turn was not claimed");
      await f.writers.prepareAgent(f.changeID, turn.id);
      await f.database.client`UPDATE kabiro.agent_turn
      SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${turn.id}`;
      await f.database.client`UPDATE kabiro.change SET session_active_turn_id=${turn.id},
      session_state='working' WHERE id=${f.changeID}`;
      await f.turns.beginDispatch(turn.id, turn.ownerToken);
      await f.turns.settle(
        turn.id,
        turn.ownerToken,
        condition === "uncertain" ? "uncertain" : "failed",
        "Owned request outcome",
      );
      await f.database.client`UPDATE kabiro.change SET session_state='failed'
      WHERE id=${f.changeID}`;
      if (condition === "human")
        await f.database.client`UPDATE kabiro.change SET writer_state='human',
        meta=meta || jsonb_build_object('writerTurnId', NULL::text, 'writerFenceRequired', false),
        writer_user_id=${f.userID},writer_fence_attempt_id=NULL WHERE id=${f.changeID}`;
      if (condition === "unknown-session")
        await f.database.client`UPDATE kabiro.change SET session_active_turn_id=NULL
        WHERE id=${f.changeID}`;
      if (condition === "active-use") f.setActiveUse(true);
      if (condition === "pending")
        await createChangeAdmission(f.database, buildModelID).admit(f.changeID, f.userID, {
          kind: "change-prompt",
          commandId: crypto.randomUUID(),
          text: "Owned next commission",
        });
      if (condition === "unfinished")
        await f.database.client`INSERT INTO kabiro.change_commit_operation(
        id,change_id,runtime_attempt_id,sequence,idempotency_key,state,created_by,meta)
        SELECT ${crypto.randomUUID()},change_id,runtime_attempt_id,2,
          ${crypto.randomUUID()},'commit-intended',created_by,
          jsonb_build_object('branchName',meta->>'branchName','expectedParentSha',commit_sha,'commitMessage','Owned unfinished submission')
        FROM kabiro.change_commit_operation WHERE id=${f.initial.id}`;
      const before = await f.retained();
      await f.idle.sweep();
      expect(f.paused).toEqual(
        ["settled", "human", "unknown-session"].includes(condition) ? [f.attemptID] : [],
      );
      expect(await f.retained()).toEqual(before);
    } finally {
      await f.close();
    }
  },
);

test.each([
  "human-writer",
  "unsubmitted",
  "unknown-source-runtime",
  "unfinished-commit",
  "waiting",
  "active-use",
  "new-work",
  "uncertain",
] as const)("idle submission Pause preserves %s", async (condition) => {
  const f = await setup();
  try {
    let expectedAttemptID = f.attemptID;
    if (condition === "human-writer")
      await f.database.client`UPDATE kabiro.change SET writer_state='human',
          meta=meta || jsonb_build_object('writerTurnId', NULL::text, 'writerFenceRequired', false),
          writer_user_id=${f.userID},writer_fence_attempt_id=NULL WHERE id=${f.changeID}`;
    if (condition === "unsubmitted")
      await f.database
        .client`UPDATE kabiro.change SET session_active_turn_id=NULL WHERE id=${f.changeID}`;
    if (condition === "unknown-source-runtime") {
      expectedAttemptID = crypto.randomUUID();
      await f.database.client`UPDATE kabiro.runtime_attempt SET state='stopped',
          stop_intended_at=now() WHERE id=${f.attemptID}`;
      await f.database.client`INSERT INTO kabiro.runtime_attempt(
          id,project_id,change_id,workspace_id,generation,revision,state,
          created_by,atespace,meta)
          SELECT ${expectedAttemptID},project_id,change_id,workspace_id,generation+1,${f.commit},'create-intended',
            created_by,${`fa-${expectedAttemptID.replaceAll("-", "")}`},
            jsonb_build_object(
              'parentConnectorTokenHash',meta->>'parentConnectorTokenHash',
              'createIntendedAt',now()::text,
              'actorName',${`runtime-${expectedAttemptID.replaceAll("-", "")}`}::text,
              'bindingIntent','{}'::jsonb
            )
          FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
      await f.database.client`UPDATE kabiro.runtime_attempt SET state='ready'
        WHERE id=${expectedAttemptID}`;
      await f.database
        .client`UPDATE kabiro.change SET runtime_attempt_id=${expectedAttemptID} WHERE id=${f.changeID}`;
      const [association] = await f.database.client<
        { revision: string; sessionRuntime: string }[]
      >`SELECT attempt.revision,session.session_runtime_attempt_id AS "sessionRuntime"
        FROM kabiro.runtime_attempt attempt JOIN kabiro.change session
          ON session.id=attempt.change_id WHERE attempt.id=${expectedAttemptID}`;
      expect(association).toEqual({ revision: f.commit, sessionRuntime: f.attemptID });
    }
    if (condition === "unfinished-commit")
      await f.database.client`INSERT INTO kabiro.change_commit_operation(
          id,change_id,runtime_attempt_id,sequence,idempotency_key,state,created_by,meta)
          SELECT ${crypto.randomUUID()},change_id,runtime_attempt_id,2,
            ${crypto.randomUUID()},'commit-intended',created_by,
            jsonb_build_object('branchName',meta->>'branchName','expectedParentSha',commit_sha,'commitMessage','Owned unfinished commit')
          FROM kabiro.change_commit_operation WHERE id=${f.initial.id}`;
    if (condition === "waiting")
      await f.database
        .client`UPDATE kabiro.change SET session_state='waiting' WHERE id=${f.changeID}`;
    if (condition === "active-use") f.setActiveUse(true);
    if (condition === "new-work" || condition === "uncertain") {
      const admitted = await createChangeAdmission(f.database, buildModelID).admit(
        f.changeID,
        f.userID,
        { kind: "change-prompt", commandId: crypto.randomUUID(), text: "Owned unfinished work" },
      );
      if (condition === "uncertain") {
        const turn = await f.turns.claimPending(admitted.turn.id);
        if (!turn?.ownerToken) throw new Error("Owned work was not claimed");
        await f.writers.prepareAgent(f.changeID, turn.id);
        await f.turns.beginDispatch(turn.id, turn.ownerToken);
        await f.turns.settle(turn.id, turn.ownerToken, "uncertain", "Owned lost outcome");
      }
    }
    const before = await f.retained();
    await f.idle.sweep();
    expect(await f.retained()).toEqual(before);
    expect(f.paused).toEqual(
      ["human-writer", "unsubmitted", "unknown-source-runtime", "waiting"].includes(condition)
        ? [expectedAttemptID]
        : [],
    );
  } finally {
    await f.close();
  }
});

test("a submitted Change stays warm for its review window and while Verification runs", async () => {
  const f = await setup(30 * 60_000);
  try {
    await f.idle.sweep();
    expect(f.paused).toEqual([]);
    expect(f.claims).toEqual([]);
    await f.database
      .client`UPDATE kabiro.change_commit_operation SET meta=meta||jsonb_build_object('updatedAt',(now()-interval '31 minutes')::text)
      WHERE change_id=${f.changeID}`;
    await f.database
      .client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,
      created_by,state)
      SELECT ${crypto.randomUUID()},${f.changeID},${"a".repeat(40)},1,created_by,'pending'
      FROM kabiro.change WHERE id=${f.changeID}`;
    await f.idle.sweep();
    expect(f.claims).toEqual([]);
    await f.database.client`UPDATE kabiro.verification SET state='cancelled',completed_at=now(),
      updated_at=now()-interval '31 minutes' WHERE change_id=${f.changeID}`;
    await f.idle.sweep();
    expect(f.paused).toEqual([f.attemptID]);
  } finally {
    await f.close();
  }
});
