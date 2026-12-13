import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createIdleCompute } from "../../apps/kabiro/src/coding/runtime/idle";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

function withIdleSetup<T>(
  run: (f: Awaited<ReturnType<typeof createIdleFixture>>) => Promise<T>,
  reviewMS = 0,
) {
  return withOwnedResource(() => createIdleFixture(reviewMS), run);
}

async function createIdleFixture(reviewMS = 0) {
  const host = await kabiroProcess();
  const database = host.connect();
  try {
    const f = await candidateReviewFixture(undefined, database);
    const paused: string[] = [],
      claims: string[] = [];
    let releases = 0,
      rejectPause = false,
      activeUse = false;
    const readRuntimeState = async (id = f.attemptID) =>
      (
        await database.client<{ state: string; stopping: boolean }[]>`
          SELECT state,state IN ('stopping','stopped') AS stopping FROM kabiro.runtime_attempt WHERE id=${id}`
      )[0];
    const idle = createIdleCompute(
      database,
      {
        claimIdle(id) {
          claims.push(id);
          return !activeUse;
        },
        releaseIdle: () => void releases++,
      },
      {
        async pause(id) {
          expect(await readRuntimeState(id)).toEqual({ state: "pausing", stopping: false });
          paused.push(id);
          if (rejectPause) {
            await database.client`UPDATE kabiro.runtime_attempt
              SET meta = jsonb_set(meta, '{actorRpcs}', COALESCE(meta->'actorRpcs', '{}'::jsonb) || jsonb_build_object(
                'suspend:initial', jsonb_build_object('action', 'suspend', 'originKey', 'initial', 'state', 'attempted', 'attemptedAt', now()::text, 'outcome', NULL)
              ), true) WHERE id=${id}`;
            throw new Error("Owned Pause dispatch response unavailable");
          }
        },
      },
      1,
      1,
      reviewMS,
    );
    const retained = async () =>
      (
        await database.client`
          SELECT change.state,change.session_state AS session,change.session_active_turn_id AS turn,
            change.opencode_session_id AS native,workspace.id AS workspace,
            workspace.source_revision AS revision, change.head_sha AS commit,
            (SELECT count(*) FROM kabiro.ticket WHERE id=change.ticket_id AND approved_requirement_revision_id IS NOT NULL) AS approvals
          FROM kabiro.change change
          JOIN kabiro.development_workspace workspace ON workspace.change_id=change.id WHERE change.id=${f.changeID}`
      )[0];
    const admitPrompt = (text: string) =>
      createChangeAdmission(f.database, buildModelID).admit(f.changeID, f.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text,
      });
    return {
      ...f,
      idle,
      paused,
      claims,
      retained,
      readRuntimeState,
      admitPrompt,
      setActiveUse(value: boolean) {
        activeUse = value;
      },
      releases: () => releases,
      setRejectPause(value: boolean) {
        rejectPause = value;
      },
      async dispose() {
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
  (phase) =>
    withIdleSetup(async (f) => {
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
    }),
);

test("failed submitted-compute Pause intent rolls back without dispatching native work", () =>
  withIdleSetup(async (f) => {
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
    expect(await f.readRuntimeState()).toEqual({ state: "ready", stopping: false });
  }));

test("a lost idle Pause response retains intent without repeating native dispatch", () =>
  withIdleSetup(async (f) => {
    const before = await f.retained();
    f.setRejectPause(true);
    await expect(f.idle.sweep()).rejects.toThrow("Owned Pause dispatch response unavailable");
    expect(await f.readRuntimeState()).toEqual({ state: "pausing", stopping: false });
    await f.idle.sweep();
    expect(f.paused).toEqual([f.attemptID]);
    expect(f.releases()).toBe(0);
    expect(await f.retained()).toEqual(before);
  }));

test.each(["settled", "unknown-session", "active-use", "pending", "uncertain"] as const)(
  "known failed Coding pauses idle execution without discarding its Session: %s",
  (condition) =>
    withIdleSetup(async (f) => {
      const admitted = await f.admitPrompt("Owned failed work");
      const turn = await f.turns.claimPending(admitted.turn.id);
      if (!turn?.ownerToken) throw new Error("Owned failed turn was not claimed");
      await f.database
        .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${turn.id}`;
      await f.database
        .client`UPDATE kabiro.change SET session_active_turn_id=${turn.id}, session_state='working' WHERE id=${f.changeID}`;
      await f.turns.beginDispatch(turn.id, turn.ownerToken);
      await f.turns.settle(
        turn.id,
        turn.ownerToken,
        condition === "uncertain" ? "uncertain" : "failed",
        "Owned request outcome",
      );
      await f.database
        .client`UPDATE kabiro.change SET session_state='failed' WHERE id=${f.changeID}`;
      if (condition === "unknown-session")
        await f.database
          .client`UPDATE kabiro.change SET session_active_turn_id=NULL WHERE id=${f.changeID}`;
      if (condition === "active-use") f.setActiveUse(true);
      if (condition === "pending") await f.admitPrompt("Owned next commission");
      const before = await f.retained();
      await f.idle.sweep();
      expect(f.paused).toEqual(
        ["settled", "unknown-session"].includes(condition) ? [f.attemptID] : [],
      );
      expect(await f.retained()).toEqual(before);
    }),
);

test.each([
  "unsubmitted",
  "unknown-source-runtime",
  "waiting",
  "active-use",
  "new-work",
  "uncertain",
] as const)(
  "idle submission sweep pauses idle states and skips active or unfinished work: %s",
  (condition) =>
    withIdleSetup(async (f) => {
      let expectedAttemptID = f.attemptID;
      if (condition === "unsubmitted")
        await f.database
          .client`UPDATE kabiro.change SET session_active_turn_id=NULL WHERE id=${f.changeID}`;
      if (condition === "unknown-source-runtime") {
        expectedAttemptID = uid();
        await f.database
          .client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${f.attemptID}`;
        await f.database.client`INSERT INTO kabiro.runtime_attempt(
          id,project_id,change_id,workspace_id,generation,revision,state,created_by,atespace,meta)
          SELECT ${expectedAttemptID},project_id,change_id,workspace_id,generation+1,${f.commit},'create-intended',
            created_by,${`fa-${expectedAttemptID.replaceAll("-", "")}`},
            jsonb_build_object('parentConnectorTokenHash',meta->>'parentConnectorTokenHash','createIntendedAt',now()::text,'actorName',${`runtime-${expectedAttemptID.replaceAll("-", "")}`}::text,'bindingIntent','{}'::jsonb)
          FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
        await f.database
          .client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${expectedAttemptID}`;
        await f.database
          .client`UPDATE kabiro.change SET runtime_attempt_id=${expectedAttemptID} WHERE id=${f.changeID}`;
        const [association] = await f.database.client<
          { revision: string; sessionRuntime: string }[]
        >`SELECT attempt.revision,session.session_runtime_attempt_id AS "sessionRuntime"
          FROM kabiro.runtime_attempt attempt JOIN kabiro.change session
            ON session.id=attempt.change_id WHERE attempt.id=${expectedAttemptID}`;
        expect(association).toEqual({ revision: f.commit, sessionRuntime: f.attemptID });
      }
      if (condition === "waiting")
        await f.database
          .client`UPDATE kabiro.change SET session_state='waiting' WHERE id=${f.changeID}`;
      if (condition === "active-use") f.setActiveUse(true);
      if (condition === "new-work" || condition === "uncertain") {
        const admitted = await f.admitPrompt("Owned unfinished work");
        if (condition === "uncertain") {
          const turn = await f.turns.claimPending(admitted.turn.id);
          if (!turn?.ownerToken) throw new Error("Owned work was not claimed");
          await f.turns.beginDispatch(turn.id, turn.ownerToken);
          await f.turns.settle(turn.id, turn.ownerToken, "uncertain", "Owned lost outcome");
        }
      }
      const before = await f.retained();
      await f.idle.sweep();
      expect(await f.retained()).toEqual(before);
      expect(f.paused).toEqual(
        ["unsubmitted", "unknown-source-runtime", "waiting"].includes(condition)
          ? [expectedAttemptID]
          : [],
      );
    }),
);

test("a submitted Change stays warm for its review window and while Verification runs", () =>
  withIdleSetup(async (f) => {
    await f.idle.sweep();
    expect([f.paused, f.claims]).toEqual([[], []]);
    await f.database
      .client`UPDATE kabiro.change SET meta=meta||jsonb_build_object('committedAt',(now()-interval '31 minutes')::text), session_updated_at=now()-interval '31 minutes' WHERE id=${f.changeID}`;
    await f.database
      .client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,created_by,state)
      SELECT ${uid()},${f.changeID},${"a".repeat(40)},1,created_by,'pending' FROM kabiro.change WHERE id=${f.changeID}`;
    await f.idle.sweep();
    expect(f.claims).toEqual([]);
    await f.database
      .client`UPDATE kabiro.verification SET state='cancelled',completed_at=now(),updated_at=now()-interval '31 minutes' WHERE change_id=${f.changeID}`;
    await f.idle.sweep();
    expect(f.paused).toEqual([f.attemptID]);
  }, 30 * 60_000));
