import { expect } from "bun:test";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { zeroSchema } from "#zero-schema";
import { zeroServerMutators } from "#zero-schema/server";
import { deliveryViewSchema } from "../../apps/kabiro/src/delivery/contracts";
import { serverCall } from "../../apps/kabiro/src/server-functions/result";
import { eventually } from "./factory-process";
import { callFactoryFunction } from "./server-functions";
import { saveTicketRequirements } from "./ticket-requirements";

export async function approveStarterDelivery(
  input: {
    database: ReturnType<typeof createDatabase>;
    base: string;
    cookie: string;
    changeID: string;
    commitSha: string;
  },
  call = callFactoryFunction,
) {
  const { database, base, cookie, changeID, commitSha } = input;
  const [approval] = await database.client<{ id: string }[]>`
    SELECT id FROM kabiro.delivery_approval WHERE change_id=${changeID}`;
  if (approval) return;
  await eventually(
    async () => {
      const delivery = deliveryViewSchema.parse(
        await serverCall(call(base, "getDelivery", [changeID], { cookie })),
      );
      if (
        delivery.verificationState !== "succeeded" ||
        delivery.verificationCommitSha !== commitSha ||
        !delivery.verificationId ||
        !delivery.reviewId ||
        delivery.reviewState !== "passed" ||
        delivery.reviewCurrent !== true
      )
        return false;
      // The public view omits the review SHA. Read only the exact displayed
      // identities; never adopt a different candidate or repair a blocking review.
      const [review] = await database.client<{ sha: string }[]>`
        SELECT review.commit_sha AS sha FROM kabiro.candidate_review review
        JOIN kabiro.verification verification ON verification.id=review.verification_id
        JOIN kabiro.agent_turn turn ON turn.id=review.turn_id
        JOIN kabiro.change change ON change.id=review.change_id
        WHERE review.id=${delivery.reviewId} AND review.verification_id=${delivery.verificationId}
          AND review.change_id=${changeID} AND verification.change_id=review.change_id
          AND review.commit_sha=verification.commit_sha AND review.base_sha=change.base_sha
          AND review.state='passed' AND verification.state='succeeded' AND turn.state='completed'
          AND review.ordinal=(SELECT MAX(ordinal) FROM kabiro.candidate_review WHERE verification_id=verification.id)
          AND review.turn_id=(SELECT id FROM kabiro.agent_turn WHERE change_id=change.id ORDER BY created_at DESC,id DESC LIMIT 1)
          AND review.commit_sha=(SELECT commit_sha FROM kabiro.change_commit_operation
            WHERE change_id=change.id AND state='succeeded' ORDER BY sequence DESC LIMIT 1)`;
      return review?.sha === commitSha;
    },
    (ready) => ready,
    `Starter independent review did not pass for verified commit ${commitSha}`,
    600_000,
  );
  await serverCall(call(base, "approveDelivery", [changeID], { cookie }));
}

export async function starterDelivery(input: {
  database: ReturnType<typeof createDatabase>;
  projectID: string;
  base: string;
  cookie: string;
}) {
  const { database, projectID, base, cookie } = input;
  const title = "Make the protected home welcoming";
  const description =
    "Change only the protected home heading from You're home. to Welcome home. Preserve signup, login, logout, database, runtime configuration and dependencies. Add a focused test of the new heading and run npm run check. Do not commit or push.";
  const [owner] = await database.client<
    { userID: string }[]
  >`SELECT created_by AS "userID" FROM kabiro.project WHERE id=${projectID}`;
  if (!owner) throw new Error("Starter owner missing");
  const existing = await database.client<
    { ticketID: string; changeID: string | null; commandID: string | null }[]
  >`SELECT ticket.id AS "ticketID",change.id AS "changeID",turn.command_id AS "commandID"
    FROM kabiro.ticket ticket LEFT JOIN kabiro.change change ON change.ticket_id=ticket.id
    LEFT JOIN LATERAL (SELECT command_id FROM kabiro.agent_turn WHERE change_id=change.id
      ORDER BY created_at DESC,id DESC LIMIT 1) turn ON true
    WHERE ticket.project_id=${projectID} AND ticket.title=${title} LIMIT 2`;
  if (existing.length > 1) throw new Error("Starter proof has ambiguous prior Build work");
  const previous = existing[0];
  const ticketID = previous?.ticketID ?? crypto.randomUUID();
  const zero = zeroDrizzle(zeroSchema, database.db);
  if (!previous)
    await zero.transaction((tx) =>
      zeroServerMutators.tickets.create.fn({
        tx,
        ctx: { userId: owner.userID, systemManager: true },
        args: { id: ticketID, projectId: projectID, title, description },
      }),
    );
  expect(await database.client`SELECT id FROM kabiro.ticket WHERE id=${ticketID}`).toHaveLength(1);
  const [savedRevision] = await database.client<{ id: string }[]>`
    SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${ticketID} ORDER BY ordinal DESC LIMIT 1`;
  const revision =
    savedRevision ??
    (await saveTicketRequirements(
      base,
      ticketID,
      {
        summary: description,
        acceptanceCriteria: [
          "Authenticated home displays Welcome home.",
          "Signup, login, logout and database auth checks pass",
          "npm run check passes",
        ],
        nonGoals: [
          "Runtime configuration, new dependencies, unrelated UI or authentication changes",
        ],
      },
      { cookie },
    ));
  if (previous?.changeID && !previous.commandID)
    throw new Error("Starter proof has a Change without its admitted Build command");
  const command = {
    commandId: previous?.commandID ?? crypto.randomUUID(),
    revisionId: revision.id,
  };
  const started = performance.now();
  const change = previous?.changeID
    ? { id: previous.changeID }
    : await serverCall(
        callFactoryFunction(base, "implementTicket", [ticketID, command], { cookie }),
      );
  if (!previous?.changeID)
    expect(
      await serverCall(
        callFactoryFunction(base, "implementTicket", [ticketID, command], { cookie }),
      ),
    ).toMatchObject({
      id: change.id,
    });
  const retryCommandID = process.env["KABIRO_STARTER_BUILD_RETRY_COMMAND"];
  if (retryCommandID) {
    z.uuid().parse(retryCommandID);
    if (!previous?.changeID) throw new Error("Build retry requires retained commissioned work");
    const [retry] = await database.client<{ changeID: string }[]>`
      SELECT change_id AS "changeID" FROM kabiro.agent_turn WHERE command_id=${retryCommandID}`;
    if (retry && retry.changeID !== change.id)
      throw new Error("Starter retry command belongs to other work");
    if (!retry) {
      const [failed] = await database.client<{ state: string }[]>`
        SELECT state FROM kabiro.agent_turn WHERE command_id=${command.commandId}`;
      if (!failed || !["failed", "stopped"].includes(failed.state))
        throw new Error("Starter retry requires a settled failed or stopped Build");
    }
    await serverCall(
      callFactoryFunction(base, "startCoding", [change.id, { commandId: retryCommandID }], {
        cookie,
      }),
    );
    command.commandId = retryCommandID;
    console.log(JSON.stringify({ starterBuildRetry: retryCommandID, changeID: change.id }));
  }
  await eventually(
    async () => {
      const [current] = await database.client<{ state: string; failure: string | null }[]>`
        SELECT state,failure FROM kabiro.change WHERE id=${change.id}`;
      if (current?.state === "failed") throw new Error(`Starter Change failed: ${current.failure}`);
      const [turn] = await database.client<
        { state: string; summary: string | null }[]
      >`SELECT state,outcome_summary AS summary FROM kabiro.agent_turn WHERE command_id=${command.commandId}`;
      if (turn && ["failed", "stopped", "needs-resolution"].includes(turn.state))
        throw new Error(
          `Starter Build ${turn.state}: ${turn.summary?.slice(0, 400) ?? "no summary"}`,
        );
      const [commit] = await database.client<
        { error: string | null }[]
      >`SELECT operation.last_error AS error FROM kabiro.change_commit_operation operation JOIN kabiro.agent_turn turn ON turn.id=operation.id WHERE turn.command_id=${command.commandId}`;
      if (commit?.error) throw new Error(`Starter commit handoff: ${commit.error}`);
      return turn?.state;
    },
    (value) => value === "completed",
    "Starter Build did not complete",
    600_000,
  );
  const usage = await database.client<
    { source: string; model: string; purpose: string; count: number }[]
  >`
    SELECT entry.source,operation.model,operation.purpose,count(*)::int AS count FROM kabiro.usage_operation operation
    JOIN kabiro.usage_entry entry ON entry.operation_id=operation.id
    WHERE operation.id='turn:'||(SELECT id FROM kabiro.agent_turn WHERE command_id=${command.commandId})
    GROUP BY entry.source,operation.model,operation.purpose`;
  expect(usage.some((row) => row.source === "step" && row.purpose === "coding")).toBe(true);
  expect(usage.every((row) => row.model === process.env["KABIRO_AGENT_MODEL_ID"])).toBe(true);
  const verified = await eventually(
    async () => {
      const delivery = deliveryViewSchema.parse(
        await serverCall(callFactoryFunction(base, "getDelivery", [change.id], { cookie: cookie })),
      );
      if (delivery.verificationState === "failed")
        throw new Error(`Starter Verification failed: ${delivery.verificationSummary}`);
      return delivery;
    },
    (value) => value.verificationState === "succeeded",
    "Starter fresh Verification did not complete",
    600_000,
  );
  if (!verified?.verificationCommitSha) throw new Error("Starter verified commit missing");
  const [fresh] = await database.client<
    { sha: string; revision: string; workspaceID: string | null }[]
  >`SELECT verification.commit_sha AS sha,attempt.revision,attempt.workspace_id AS "workspaceID" FROM kabiro.verification verification JOIN kabiro.runtime_attempt attempt ON attempt.id=verification.runtime_attempt_id WHERE verification.change_id=${change.id} AND verification.state='succeeded' ORDER BY verification.created_at DESC LIMIT 1`;
  expect(fresh).toEqual({
    sha: verified.verificationCommitSha,
    revision: verified.verificationCommitSha,
    workspaceID: null,
  });
  await approveStarterDelivery({
    database,
    base,
    cookie,
    changeID: change.id,
    commitSha: verified.verificationCommitSha,
  });
  const [completed] = await database.client<{ state: string; previewState: string }[]>`
    SELECT change.state,attempt.state AS "previewState" FROM kabiro.change change
    JOIN kabiro.operation preview ON preview.kind='delivery.staging_preview'
      AND preview.scope_type='project' AND preview.scope_id=change.project_id::text
    JOIN kabiro.runtime_attempt attempt ON attempt.id::text=preview.payload->>'runtimeAttemptId'
    WHERE change.id=${change.id}`;
  if (completed?.state === "delivered" && ["stopped", "failed"].includes(completed.previewState))
    await serverCall(callFactoryFunction(base, "ensureStaging", [projectID], { cookie }));
  const promoted = await eventually(
    async () => {
      const [row] = await database.client<
        {
          id: string;
          state: string;
          changeState: string;
          revision: string;
          promotionState: string | null;
          failure: string | null;
        }[]
      >`SELECT attempt.id,attempt.state,change.state AS "changeState",preview.payload->>'revision' AS revision,
        promotion.state AS "promotionState",promotion.error AS failure
        FROM kabiro.operation preview
        JOIN kabiro.runtime_attempt attempt ON attempt.id::text=preview.payload->>'runtimeAttemptId'
        JOIN kabiro.change change ON change.project_id::text=preview.scope_id
        LEFT JOIN kabiro.operation promotion ON promotion.kind='delivery.promotion' AND promotion.scope_type='change' AND promotion.scope_id=change.id::text
        WHERE preview.kind='delivery.staging_preview' AND preview.scope_type='project' AND change.id=${change.id}
        ORDER BY (promotion.payload->>'ordinal')::int DESC NULLS LAST LIMIT 1`;
      if (row?.promotionState === "failed")
        throw new Error(`Starter promotion failed: ${row.failure}`);
      return row;
    },
    (row) => row?.state === "ready" && row.changeState === "delivered",
    "Starter Delivery did not promote healthy Main-Preview",
    600_000,
  );
  expect(promoted?.revision).toBe(verified.verificationCommitSha);
  console.log(
    JSON.stringify({
      journey: "Starter native Build, fresh Verification and Delivery",
      elapsedMS: Math.round(performance.now() - started),
    }),
  );
  return { changeID: change.id, ticketID, previewID: promoted?.id };
}
