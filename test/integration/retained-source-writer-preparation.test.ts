import { expect, test } from "bun:test";
import { hashConnectorToken, runtimeConnectorTokens } from "#domain/runtime/identity";
import { claimAgentWriterIn } from "../../apps/kabiro/src/access/change-writer";
import { createReviewAdmission } from "../../apps/kabiro/src/agent/review-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import { admitInitialSourceSeedIn } from "../../apps/kabiro/src/runtime/api";
import {
  dispatchActorRPCIn,
  intendActorRPCIn,
  observeActorRPCIn,
} from "../../apps/kabiro/src/runtime/substrate-rpc-facts";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/workspace/source-controller";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { createChangeWriterController } from "../../apps/kabiro/src/writer/writer-controller";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
const succeeding = new Set([
  "repair",
  "repair-memory-snapshot",
  "repair-after-review",
  "delayed-source",
  "review",
  "dispatch-wrong-session",
  "dispatch-wrong-attempt",
]);
const resumeExpectedOnFailure = new Set([
  "negative-ack",
  "malformed-ack",
  "expiry-after-ack",
  "epoch-after-ack",
]);

test.each([
  "repair",
  "repair-memory-snapshot",
  "repair-after-review",
  "repair-after-review-wrong-session",
  "delayed-source",
  "review",
  "revoked-member",
  "stale-requirements",
  "expired-lease",
  "Stop",
  "runtime-stop",
  "uncertain-turn",
  "uncertain-native-operation",
  "wrong-actor",
  "wrong-session",
  "bound-input",
  "bootstrap-input",
  "uncommissioned-kind",
  "frozen-source",
  "late-revoked-member",
  "late-expired-lease",
  "late-Stop",
  "negative-ack",
  "malformed-ack",
  "expiry-after-ack",
  "epoch-after-ack",
  "dispatch-wrong-session",
  "dispatch-wrong-attempt",
] as const)(
  "paused retained Source writer preparation: %s",
  async (scenario) => {
    const f = await substrateFixture("a".repeat(40), "ticket");
    const sql = f.database.client;
    const sources = createSubstrateSources(f.database, f.hub);
    const sourceController = createWorkspaceSourceController(f.database, f.hub, sources);
    const actor = f.actor();
    const effects: string[] = [];
    let connected = false;
    let expectedEpoch = 0;
    let connection: Promise<void> | undefined;
    let connectionFailure: unknown;
    let revoke: (() => Promise<void>) | undefined;
    f.hub.sourceConnected = () => {
      if (connectionFailure) throw connectionFailure;
      return connected;
    };
    f.hub.parentConnected = () => connected;
    f.hub.ready = () => connected;
    f.hub.request = async (attemptID, channel, request, path) => {
      expect([attemptID, channel, path]).toEqual([
        f.attemptID,
        "source",
        `/v1/workspaces/${f.workspaceID}/fence`,
      ]);
      if (!connected) return new Response(null, { status: 503 });
      expect(await request.json()).toEqual({ writerEpoch: expectedEpoch, writable: false });
      effects.push("source-fence");
      if (scenario === "negative-ack") return Response.json({ confirmed: false });
      if (scenario === "malformed-ack") return Response.json({});
      return Response.json({ confirmed: true });
    };
    try {
      f.config.deployment = "fresh-workspaces";
      const tokens = runtimeConnectorTokens("owned-native-secret", f.attemptID, 1);
      const runtime = await f.controller(async (method) => {
        if (method === "GetAtespace") return f.space;
        if (method === "GetActorTemplate") return f.template;
        if (method === "GetActor") return structuredClone(actor);
        if (method === "ResumeActor") {
          effects.push(method);
          actor.metadata.version = "6";
          actor.status.state = "ACTOR_STATE_RESUMING";
          actor.status.workerAssignment = { sandboxRuntime: f.config.runtime };
          const connect = async () => {
            await sql.begin(async (tx) => {
              await tx`SET LOCAL lock_timeout='500ms'`;
              await tx`SELECT 1 FROM kabiro.change WHERE id=${f.changeID} FOR UPDATE`;
              await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`source:${f.workspaceID}`}, 0))`;
            });
            const restore = await sources.restoreEndpoint(
              new Request(`https://kabiro.test/internal/substrate-source/${f.attemptID}`, {
                headers: {
                  authorization: `Bearer ${tokens.parent}`,
                  "X-Kabiro-Runtime-Actor-UID": actor.metadata.uid,
                  "X-Kabiro-Runtime-Generation": "1",
                  "X-Kabiro-Source-Protocol": "2",
                },
              }),
              f.attemptID,
            );
            expect(restore.status).toBe(200);
            expect(await restore.json()).toMatchObject({
              retained: true,
              actorUID: actor.metadata.uid,
              writerEpoch: 3,
              changeWriterEpoch: expectedEpoch,
              readOnly: true,
              checkpoint: null,
            });
            effects.push("cold-restore");
            const connReq = (actorUID = actor.metadata.uid, generation = "1") =>
              new Request("https://kabiro.test/internal/runtime-connect", {
                headers: {
                  authorization: `Bearer ${tokens.parent}`,
                  "x-kabiro-runtime-attempt": f.attemptID,
                  "x-kabiro-runtime-actor-uid": actorUID,
                  "x-kabiro-runtime-generation": generation,
                  "x-kabiro-connector-role": "parent",
                },
              });
            expect(await runtime.authorizeConnector(connReq())).toBe(true);
            expect(await runtime.authorizeConnector(connReq(uid()))).toBe(false);
            expect(await runtime.authorizeConnector(connReq(actor.metadata.uid, "2"))).toBe(false);
            await revoke?.();
            connected = true;
          };
          if (scenario === "delayed-source") {
            connection = Bun.sleep(10)
              .then(connect)
              .catch((cause) => {
                connectionFailure = cause;
              });
          } else await connect();
          actor.status.state = "ACTOR_STATE_RUNNING";
          return { actor: structuredClone(actor) };
        }
        throw Error(`Uncommissioned retained Actor effect: ${method}`);
      }, sources);
      actor.workerSelector = { matchLabels: f.config.workerSelector ?? {} };
      await sql.begin(async (tx) => {
        await admitInitialSourceSeedIn(tx, {
          workspaceID: f.workspaceID,
          projectID: f.projectID,
          repositoryURL: "https://example.invalid/fixture.git",
          revision: "a".repeat(40),
          branch: f.branch,
        });
        await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,
          revision,state,parent_connector_token_hash,create_intended_at,created_by,
          atespace,actor_name,binding_intent,actor_uid,create_attempted_at,observation)
          VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},
            'create-intended',${hashConnectorToken(tokens.parent)},now(),${f.userID},
            ${f.atespace},${actor.metadata.name},
            ${JSON.stringify({
              ...f.config,
              actorSelector: f.config.workerSelector,
              sourceRestoreProtocol: 2,
              egressHosts: [],
              environment: { version: 0, secretKey: null },
              declaredApps: ["app"],
            })}::jsonb,
            ${actor.metadata.uid},${actor.metadata.createTime},${JSON.stringify(actor)}::jsonb)`;
        const source = await sources.lease(f.workspaceID, tx);
        if (!source?.seed) throw Error("Owned initial Source seed missing");
        const id = uid();
        await tx`UPDATE kabiro.development_workspace SET source_seed_confirmed_at=now() WHERE id=${f.workspaceID}`;
        await tx`UPDATE kabiro.development_workspace SET source_writable=false,source_writer_epoch=2,source_checkpoint_id=${id} WHERE id=${f.workspaceID}`;
        await tx`UPDATE kabiro.development_workspace SET source_generation=1,source_checkpoint=${JSON.stringify(
          {
            id,
            workspaceID: f.workspaceID,
            actorUID: null,
            seedID: source.seed.id,
            writerEpoch: 2,
            generation: 1,
            bundle: { version: 1, bytes: 1, sha256: "a".repeat(64), chunks: ["a".repeat(64)] },
          },
        )}::jsonb WHERE id=${f.workspaceID}`;
        await tx`UPDATE kabiro.development_workspace SET source_owner='actor',source_actor_uid=${actor.metadata.uid},source_writable=true,source_writer_epoch=3,source_checkpoint_id=NULL WHERE id=${f.workspaceID}`;
        const resume = await intendActorRPCIn(tx, f.attemptID, "resume", null, actor);
        await dispatchActorRPCIn(tx, f.attemptID, resume);
        actor.metadata.version = "3";
        actor.status = {
          state: "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        await tx`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(actor)}::jsonb WHERE id=${f.attemptID}`;
        await observeActorRPCIn(tx, f.attemptID, resume, actor);
        const pause = await intendActorRPCIn(tx, f.attemptID, "suspend", null, actor);
        await dispatchActorRPCIn(tx, f.attemptID, pause);
        const snapID = uid();
        const checkpoint = {
          uuid: snapID,
          actorUID: actor.metadata.uid,
          generation: 1,
          owner: "SNAPSHOT_OWNER_ACTOR",
          fidelity:
            scenario === "repair-memory-snapshot"
              ? "SNAPSHOT_FIDELITY_MEMORY"
              : "SNAPSHOT_FIDELITY_ROOTFS",
          actorTemplateUid: f.config.templateUID,
          sandboxRuntime: f.config.runtime,
          durableSnapshot: {
            state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
            object: {
              snapshotUri: `s3://owned/prefix/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${snapID}`,
            },
          },
        };
        actor.metadata.version = "5";
        actor.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: 1,
          snapshots: [checkpoint],
        };
        await tx`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(actor)}::jsonb,checkpoint=${JSON.stringify(checkpoint)}::jsonb WHERE id=${f.attemptID}`;
        await observeActorRPCIn(tx, f.attemptID, pause, actor, checkpoint);
        await tx`UPDATE kabiro.runtime_attempt SET state='paused',ready_at=now() WHERE id=${f.attemptID}`;
        await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
      });
      const turns = createAgentTurnStore(f.database);
      const [approval] = await sql<{ revision: string }[]>`
        SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND requirement_approval_id IS NOT NULL`;
      if (!approval) throw Error("Owned requirements approval missing");
      const admit = async (kind: "change-start" | "change-repair") => {
        const { turn } = await turns.admit(
          {
            ...(kind === "change-repair" ? { kind, text: "Owned commissioned repair" } : { kind }),
            commandId: uid(),
            projectId: f.projectID,
            ticketId: f.ticketID,
            changeId: f.changeID,
            createdBy: f.userID,
            conversationId: null,
          },
          {
            mode: "build",
            modelId: "owned-paused-repair",
            skillRevisionIds: [],
            requiredSkillRevisionIds: [],
            conversationVersion: null,
            requirementRevisionId: approval.revision,
          },
          (tx, t) => claimAgentWriterIn(tx, f.changeID, t.id, f.userID),
        );
        const owned = await turns.claimPending(turn.id);
        if (!owned?.ownerToken) throw Error("Owned turn lease missing");
        return { ...owned, ownerToken: owned.ownerToken };
      };
      const original = await admit("change-start");
      const sessionID = `ses_owned_${original.id.replaceAll("-", "")}`;
      await sql`UPDATE kabiro.change SET writer_state='agent' WHERE id=${f.changeID}`;
      await sql`UPDATE kabiro.agent_turn
        SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${original.id.replaceAll("-", "")}`},coding_prompt_text='Owned completed Coding',coding_bootstrap=true,coding_session_title='Owned Coding',coding_runtime_attempt_id=${f.attemptID},coding_intent_created_at=COALESCE(coding_intent_created_at,now())
        WHERE id=${original.id} AND change_id=${f.changeID}`;
      await sql`UPDATE kabiro.change SET
        session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='committed',session_created_by=${f.userID},session_created_at=now(),session_updated_at=now(),session_active_turn_id=${original.id},session_native_session_confirmed_at=now()
        WHERE id=${f.changeID}`;
      expect(await turns.beginDispatch(original.id, original.ownerToken)).not.toBeNull();
      expect(
        await turns.settle(original.id, original.ownerToken, "completed", "Owned submission"),
      ).toBe(true);
      let repair: Awaited<ReturnType<typeof admit>>;
      let reviewSessionID: string | undefined;
      if (scenario === "review" || scenario.startsWith("repair-after-review")) {
        const commit = "d".repeat(40);
        const [verificationID, reviewID] = [uid(), uid()];
        await sql`INSERT INTO kabiro.change_commit_operation(
          id,change_id,runtime_attempt_id,sequence,branch_name,expected_parent_sha,commit_sha,
          observed_remote_sha,commit_message,idempotency_key,state,created_by,completed_at)
          VALUES(${original.id},${f.changeID},${f.attemptID},1,${f.branch},${"a".repeat(40)},${commit},
            ${commit},'Owned review candidate',${uid()},'succeeded',${f.userID},now())`;
        await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,state,summary,completed_at)
          VALUES(${verificationID},${f.changeID},${commit},1,1,${f.userID},'succeeded','Owned CI',now())`;
        await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by)
          VALUES(${reviewID},${verificationID},${f.changeID},${commit},${"a".repeat(40)},${f.userID})`;
        const { turn } = await createReviewAdmission(f.database)(f.changeID, reviewID, f.userID);
        const owned = await turns.claimPending(turn.id);
        if (!owned?.ownerToken) throw Error("Owned review lease missing");
        repair = { ...owned, ownerToken: owned.ownerToken };
        if (scenario.startsWith("repair-after-review")) {
          const [intent] = await sql<{ sessionID: string }[]>`
            SELECT coding_session_id AS "sessionID" FROM kabiro.agent_turn WHERE id=${turn.id} AND coding_prompt_id IS NOT NULL`;
          if (!intent) throw Error("Owned historical review input missing");
          reviewSessionID = intent.sessionID;
          await sql`UPDATE kabiro.change SET writer_state='agent',session_active_turn_id=${turn.id},opencode_session_id=${intent.sessionID},
            session_implementation_session_id=${sessionID},session_implementation_session_confirmed_at=session_native_session_confirmed_at WHERE id=${f.changeID}`;
          await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${turn.id}`;
          expect(await turns.beginDispatch(repair.id, repair.ownerToken)).not.toBeNull();
          expect(
            await turns.settle(
              repair.id,
              repair.ownerToken,
              "completed",
              "Owned independent review ended",
            ),
          ).toBe(true);
          await sql`UPDATE kabiro.candidate_review SET state='incomplete',completed_at=now() WHERE id=${reviewID}`;
          repair = await admit("change-repair");
        }
      } else {
        repair = await admit(scenario === "uncommissioned-kind" ? "change-start" : "change-repair");
      }
      if (scenario !== "review") {
        const sid =
          scenario === "wrong-session"
            ? "ses_wrong"
            : scenario === "repair-after-review-wrong-session"
              ? (reviewSessionID ?? "ses_missing_review")
              : sessionID;
        await sql`UPDATE kabiro.agent_turn
          SET coding_session_id=${sid},coding_prompt_id=${`msg_owned_${repair.id.replaceAll("-", "")}`},coding_prompt_text='Owned commissioned repair',coding_bootstrap=${scenario === "bootstrap-input"},coding_session_title='Owned repair',coding_intent_created_at=COALESCE(coding_intent_created_at,now())
          WHERE id=${repair.id} AND change_id=${f.changeID}`;
      }
      const expire = () =>
        sql`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 millisecond' WHERE id=${repair.id}`.then(
          () => {},
        );
      const revokeMember = () =>
        sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`.then(
          () => {},
        );
      const stop = () =>
        createChangeAgentStop(f.database, f.hub)
          .persist(f.changeID)
          .then(() => {});
      if (scenario === "expired-lease") await expire();
      if (scenario === "revoked-member") await revokeMember();
      if (scenario === "Stop") await stop();
      if (scenario === "late-expired-lease") revoke = expire;
      if (scenario === "late-revoked-member") revoke = revokeMember;
      if (scenario === "late-Stop") revoke = stop;
      if (scenario === "stale-requirements") {
        await sql`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by)
          SELECT ${uid()},ticket_id,2,canonical_content,content_digest,created_by FROM kabiro.requirement_revision WHERE id=${approval.revision}`;
      }
      if (scenario === "runtime-stop")
        await sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${f.attemptID}`;
      if (scenario === "uncertain-turn") {
        expect(await turns.beginDispatch(repair.id, repair.ownerToken)).not.toBeNull();
        expect(
          await turns.settle(repair.id, repair.ownerToken, "uncertain", "Owned lost input reply"),
        ).toBe(true);
      }
      if (scenario === "uncertain-native-operation") actor.status.state = "ACTOR_STATE_SUSPENDING";
      if (scenario === "wrong-actor") actor.metadata.uid = uid();
      if (scenario === "bound-input")
        await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${repair.id}`;
      if (scenario === "frozen-source")
        await sql`UPDATE kabiro.development_workspace SET source_writable=false,source_writer_epoch=4,source_checkpoint_id=${uid()} WHERE id=${f.workspaceID}`;
      const writers = createChangeWriterController({
        database: f.database,
        runtime,
        async fenceSource(changeID, epoch, writable, commission) {
          await sourceController.fenceChange(changeID, epoch, writable, commission);
          if (scenario === "expiry-after-ack" && commission?.mode === "initial-bootstrap")
            await commission.sql`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 millisecond' WHERE id=${repair.id}`;
          if (scenario === "epoch-after-ack" && commission?.mode === "initial-bootstrap")
            await commission.sql`UPDATE kabiro.change SET writer_epoch=writer_epoch+1 WHERE id=${changeID}`;
        },
        agentUsername: "owned-paused-repair",
        async protect(_changeID, w) {
          effects.push(w.length ? "writer-grant" : "branch-fence");
        },
        async stopAgent() {
          throw Error("Completed Coding must not be replayed or stopped");
        },
      });
      const before = await sources.lease(f.workspaceID);
      const [writer] = await sql<
        { epoch: number }[]
      >`SELECT writer_epoch::float8 AS epoch FROM kabiro.change WHERE id=${f.changeID}`;
      if (!writer) throw Error("Owned preparing writer missing");
      expectedEpoch = writer.epoch;
      expect(before).toMatchObject({
        owner: "actor",
        writerEpoch: scenario === "frozen-source" ? 4 : 3,
        writable: scenario !== "frozen-source",
      });
      expect(f.hub.sourceConnected(f.attemptID)).toBe(false);
      let prepared = false;
      let failure: unknown;
      try {
        prepared = await writers.prepareAgent(f.changeID, repair.id, repair.ownerToken);
      } catch (cause) {
        failure = cause;
      }
      if (!succeeding.has(scenario)) {
        expect(prepared).toBe(false);
        expect(
          failure || !(await turns.validateExecution(repair.id, repair.ownerToken)),
        ).toBeTruthy();
        expect(effects).not.toContain("writer-grant");
        expect(effects.filter((e) => e === "ResumeActor")).toHaveLength(
          scenario.startsWith("late-") || resumeExpectedOnFailure.has(scenario) ? 1 : 0,
        );
        expect(await sources.lease(f.workspaceID)).toEqual(before);
        expect((await turns.get(original.id))?.state).toBe("completed");
        return;
      }
      if (failure) throw failure;
      expect(prepared).toBe(true);
      expect(effects).toEqual([
        "ResumeActor",
        "cold-restore",
        "source-fence",
        "branch-fence",
        "writer-grant",
      ]);
      expect(await sources.lease(f.workspaceID)).toEqual(before);
      const [input] = await sql<
        { sessionID: string }[]
      >`SELECT coding_session_id AS "sessionID" FROM kabiro.agent_turn WHERE id=${repair.id} AND coding_prompt_id IS NOT NULL`;
      if (!input) throw Error("Owned pending input missing");
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
      await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${repair.id}`;
      await sql`UPDATE kabiro.change SET session_active_turn_id=${repair.id},opencode_session_id=${input.sessionID},session_state='starting' WHERE id=${f.changeID}`;
      const confirmation = writers.confirmSource(
        f.changeID,
        repair.id,
        repair.ownerToken,
        scenario === "dispatch-wrong-attempt" ? uid() : f.attemptID,
        scenario === "dispatch-wrong-session" ? "ses_wrong" : input.sessionID,
      );
      if (scenario.startsWith("dispatch-wrong-"))
        await expect(confirmation).rejects.toThrow("dispatch identity");
      else {
        await confirmation;
        expect(effects.filter((e) => e === "source-fence")).toHaveLength(2);
      }
      expect((await turns.get(repair.id))?.state).toBe("pending");
      expect((await turns.get(original.id))?.state).toBe("completed");
      expect(await sources.lease(f.workspaceID)).toEqual(before);
    } finally {
      await connection;
      await sourceController.close();
      await f.dispose();
    }
  },
  60_000,
);
