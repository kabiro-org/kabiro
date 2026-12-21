import type { createDatabase } from "#db/client";
import { candidateReviewPermissions } from "#domain/review";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { prepareBuildRun, prepareReviewRun } from "../../apps/kabiro/src/agents/agent/prepare-run";
import type { createSubstrateBrowsers, RuntimeHub } from "../../apps/kabiro/src/coding/runtime/api";
import { buildModelID, fixture } from "./change-agent-turns";
import { applyEnv, uid } from "./integration-helpers";

export async function candidateReviewFixture(
  canonical?: string,
  database?: ReturnType<typeof createDatabase>,
) {
  const owned = await fixture(canonical, undefined, database);
  const sql = owned.database.client;
  await sql`UPDATE kabiro.project SET repository_url='https://owned-build.kabiro.invalid/owned/review.git' WHERE id=${owned.projectID}`;
  const initial = await prepareBuildRun(
    owned.database,
    owned.changeID,
    owned.userID,
    { kind: "change-start", commandId: uid() },
    { model: buildModelID },
  );
  const [commit, verificationID, reviewID] = ["d".repeat(40), uid(), uid()];
  await sql`UPDATE kabiro.ticket SET head_sha=${commit}, delivery_state='verifying', updated_at=now() WHERE id=${owned.changeID}`;
  await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,pr_number,action_run_id,created_by,state,summary,completed_at,review_id,review_state) VALUES(${verificationID},${owned.changeID},${commit},1,1,${owned.userID},'succeeded','Owned exact CI',now(),${reviewID},'pending')`;

  async function activeReview(targetID: string = reviewID) {
    if (!activeRuns.hasActiveChange(owned.changeID)) {
      await sql`UPDATE kabiro.ticket SET delivery_state='verifying', updated_at=now() WHERE id=${owned.changeID} AND delivery_state='reviewing'`;
    }
    const prepared = await prepareReviewRun(
      owned.database,
      owned.changeID,
      targetID,
      owned.userID,
      async () => ({ modelId: buildModelID }),
    );
    prepared.run.attemptId = owned.attemptID;
    if (!activeRuns.start(prepared.run)) throw new Error("Active review conflict");
    await createOpenCodeClient((req, path) =>
      owned.hub.request(owned.attemptID, "opencode", req, path),
    ).session.create({
      id: prepared.intent.sessionID,
      location: { directory: "/workspace/project" },
      model: { id: buildModelID, providerID: "kabiro" },
      permissions: candidateReviewPermissions,
    });
    await sql`UPDATE kabiro.ticket SET opencode_session_id=${prepared.intent.sessionID}, delivery_state='reviewing', updated_at=now() WHERE id=${owned.changeID}`;
    await sql`UPDATE kabiro.verification SET review_state='running', updated_at=now() WHERE review_id=${targetID}`;
    return { ...prepared.run, sessionID: prepared.intent.sessionID };
  }

  const restoreOwner = applyEnv({ KABIRO_FORGEJO_OWNER: "owned" });
  const restoreEnvironment = () => {
    owned.restoreEnvironment();
    restoreOwner();
  };
  return {
    ...owned,
    restoreEnvironment,
    async dispose() {
      activeRuns.clearProject(owned.projectID);
      try {
        await owned.dispose();
      } finally {
        restoreEnvironment();
      }
    },
    initial: initial.run,
    commit,
    verificationID,
    reviewID,
    activeReview,
  };
}

export function createBuildBrowserFixture(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  secret: string,
  media?: Parameters<typeof createBuildBrowserController>[3],
) {
  const native: Pick<
    ReturnType<typeof createSubstrateBrowsers>,
    "prepare" | "operation" | "close" | "openRecordingStream"
  > = {
    prepare: async (_scope, signal) => void signal?.throwIfAborted(),
    operation: (scope, operation) => hub.parentOperation(scope.attemptID, operation),
    openRecordingStream: async (scope, maxBytes) => {
      const raw = Buffer.from(
        String(
          (
            await hub.parentOperation(scope.attemptID, {
              operationId: uid(),
              action: "browser-recording-download",
              data: JSON.stringify({ maxBytes }),
            })
          )["data"] ?? "",
        ),
        "base64",
      );
      const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
      bytes.set(raw);
      return {
        body: new ReadableStream<Uint8Array<ArrayBuffer>>({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
        contentLength: bytes.byteLength,
      };
    },
    close: async () => {},
  };
  return Object.assign(createBuildBrowserController(database, secret, native, media), { native });
}
