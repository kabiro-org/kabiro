import { createHash } from "node:crypto";
import type postgres from "postgres";
import { createDatabase } from "#db/client";
import { baselineDigest, readMigration, shippedMigrations } from "#db/migrations";
import { ownedPostgresServer } from "../../test/fixtures/postgres-server";

const owned = await ownedPostgresServer();
const previousURL = process.env["DATABASE_URL"];
let database: ReturnType<typeof createDatabase>;
try {
  process.env["DATABASE_URL"] = owned.identity.url;
  database = createDatabase(2);
} catch (cause) {
  await owned.dispose();
  throw cause;
} finally {
  if (previousURL === undefined) delete process.env["DATABASE_URL"];
  else process.env["DATABASE_URL"] = previousURL;
}
const { client } = database;
const suffix = crypto.randomUUID().slice(0, 8);
const userID = crypto.randomUUID();
const otherUserID = crypto.randomUUID();
const projectID = crypto.randomUUID();
const personalWorkspaceID = crypto.randomUUID();
const otherPersonalWorkspaceID = crypto.randomUUID();
const firstAttempt = crypto.randomUUID();
const secondAttempt = crypto.randomUUID();
const otherPersonalAttempt = crypto.randomUUID();

async function expectRejected(
  transaction: postgres.TransactionSql,
  operation: (savepoint: postgres.TransactionSql) => Promise<void>,
  matches: (cause: Error & { code?: string }) => boolean,
  message: string,
) {
  try {
    await transaction.savepoint(operation);
  } catch (cause) {
    if (cause instanceof Error && matches(cause)) return;
    throw cause;
  }
  throw new Error(message);
}

try {
  const migrations = await client<Array<{ version: number; digest: string }>>`
    SELECT version,source_digest AS digest FROM kabiro.schema_migration ORDER BY version`;
  const file = (await shippedMigrations())[0];
  if (
    !file ||
    migrations.length !== 1 ||
    migrations[0]?.version !== 1 ||
    migrations[0]?.digest !== baselineDigest(await readMigration(file))
  ) {
    throw new Error("PostgreSQL clean baseline is not applied exactly once");
  }
  await client`INSERT INTO auth."user"(id, name, email, email_verified)
    VALUES (${userID}, 'Owned database probe', ${`probe-${suffix}@factory.invalid`}, true)`;
  await client.begin(async (transaction) => {
    await transaction`
      INSERT INTO auth."user"(id, name, email, email_verified)
      VALUES (${otherUserID}, 'Other Developer', ${`other-${suffix}@kabiro.local`}, true)
    `;
    await transaction`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, created_by
      )
      VALUES
        (
          ${crypto.randomUUID()}, 'user.ui_preference', 'user', ${userID},
          ${`user.ui_preference:${userID}`}, NULL, 'saved',
          jsonb_build_object('userId', ${userID}::text, 'desktopBackgroundKey', 'the-harvesters'),
          ${userID}
        ),
        (
          ${crypto.randomUUID()}, 'user.ui_preference', 'user', ${otherUserID},
          ${`user.ui_preference:${otherUserID}`}, NULL, 'saved',
          jsonb_build_object('userId', ${otherUserID}::text, 'desktopBackgroundKey', 'vesuvius-from-portici'),
          ${otherUserID}
        )
      ON CONFLICT (idempotency_key) DO UPDATE SET
        payload = EXCLUDED.payload,
        updated_at = now()
    `;
    await transaction`
      UPDATE kabiro.operation
      SET payload = jsonb_set(payload, '{desktopBackgroundKey}', '"seaport-at-sunrise"'::jsonb, true),
        updated_at = now()
      WHERE kind = 'user.ui_preference' AND idempotency_key = ${`user.ui_preference:${userID}`}
    `;
    const preferences = await transaction<Array<{ userID: string; desktopBackgroundKey: string }>>`
      SELECT
        scope_id AS "userID",
        payload->>'desktopBackgroundKey' AS "desktopBackgroundKey"
      FROM kabiro.operation
      WHERE kind = 'user.ui_preference' AND scope_type = 'user'
        AND scope_id IN (${userID}, ${otherUserID})
      ORDER BY scope_id
    `;
    const otherPreference = preferences.find((preference) => preference.userID === otherUserID);
    if (otherPreference?.desktopBackgroundKey !== "vesuvius-from-portici") {
      throw new Error("PostgreSQL did not isolate Desktop Background preferences by user");
    }
    await transaction`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by
      ) VALUES (
        ${projectID}, ${`integration-${suffix}`}, 'Integration Project',
        'https://example.invalid/project.git', 'main', '.kabiro/actor-template.json', ${userID}
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          UPDATE kabiro.project
          SET desktop_background_key = 'https://example.invalid/background.jpg'
          WHERE id = ${projectID}
        `;
      },
      (cause) => cause.code === "23514",
      "PostgreSQL allowed an arbitrary Desktop Background URL",
    );
    await transaction`
      INSERT INTO kabiro.development_workspace(
        id, project_id, kind, owner_user_id, source_branch, source_revision, created_by
      ) VALUES
        (
          ${personalWorkspaceID}, ${projectID}, 'personal', ${userID}, 'main', ${"9".repeat(40)}, ${userID}
        ),
        (
          ${otherPersonalWorkspaceID}, ${projectID}, 'personal', ${otherUserID}, 'main',
          ${"9".repeat(40)}, ${otherUserID}
        )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.development_workspace(
            id, project_id, kind, owner_user_id, source_branch, source_revision, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${projectID}, 'personal', ${userID}, 'main',
            ${"9".repeat(40)}, ${userID}
          )
        `;
      },
      (cause) => cause.code === "23505",
      "PostgreSQL allowed two Personal Development Workspaces for one developer and Project",
    );
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,
            parent_connector_token_hash,create_intended_at,created_by,
            atespace,actor_name,binding_intent)
          VALUES(${crypto.randomUUID()},${projectID},${personalWorkspaceID},1,${"9".repeat(40)},
            'create-intended',${"a".repeat(64)},now(),${userID},
            'fa-wrong','runtime-wrong','{}')`;
      },
      (cause) => cause.message.includes("deterministic active Attempt intent"),
      "PostgreSQL allowed a native Runtime Attempt without deterministic owner binding",
    );
    await transaction`
      INSERT INTO kabiro.runtime_attempt(
        id, project_id, workspace_id, generation, revision, state, parent_connector_token_hash,
        create_intended_at, created_by, atespace, actor_name, binding_intent
      ) VALUES (
        ${firstAttempt}, ${projectID}, ${personalWorkspaceID}, 1, ${"9".repeat(40)}, 'create-intended', ${"a".repeat(64)},
        now(), ${userID}, ${`fa-${firstAttempt.replaceAll("-", "")}`}, ${`runtime-${firstAttempt.replaceAll("-", "")}`}, '{}'
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`UPDATE kabiro.runtime_attempt SET generation=generation+1 WHERE id=${firstAttempt}`;
      },
      (cause) => cause.message.includes("Runtime Attempt identity"),
      "PostgreSQL allowed an existing Runtime Attempt to change its native identity",
    );
    await transaction`
      UPDATE kabiro.runtime_attempt SET state = 'cleanup-failed' WHERE id = ${firstAttempt}
    `;
    await transaction`
      UPDATE kabiro.runtime_attempt SET
        state = 'stopping',
        stop_intended_at = now()
      WHERE id = ${firstAttempt}
    `;
    for (const state of ["stop-intended", "cleanup-failed", "starting", "ready", "paused"])
      await expectRejected(
        transaction,
        async (savepoint) => {
          await savepoint`UPDATE kabiro.runtime_attempt
            SET state=${state}::factory.runtime_attempt_state WHERE id=${firstAttempt}`;
        },
        (cause) =>
          cause.message.includes("Final Stop intent cannot be cleared or reopen execution"),
        `PostgreSQL allowed Final Stop to reopen execution through ${state}`,
      );
    let revisionRewriteRejected = false;
    try {
      await transaction.savepoint(async (savepoint) => {
        await savepoint`
          UPDATE kabiro.runtime_attempt SET revision = ${"f".repeat(40)} WHERE id = ${firstAttempt}
        `;
      });
    } catch (cause) {
      revisionRewriteRejected =
        cause instanceof Error && cause.message.includes("create intent are immutable");
    }
    if (!revisionRewriteRejected)
      throw new Error("PostgreSQL allowed Runtime Attempt revision drift");
    let duplicateRejected = false;
    try {
      await transaction.savepoint(async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, workspace_id, generation, revision, state, parent_connector_token_hash,
            create_intended_at, created_by
          ) VALUES (
            ${secondAttempt}, ${projectID}, ${personalWorkspaceID}, 2, ${"9".repeat(40)}, 'starting', ${"b".repeat(64)},
            now(), ${userID}
          )
        `;
      });
    } catch (cause) {
      duplicateRejected = cause instanceof Error && "code" in cause && cause.code === "23505";
    }
    if (!duplicateRejected)
      throw new Error("PostgreSQL allowed two active Runtime Attempts for one Workspace");
    await transaction`
      INSERT INTO kabiro.runtime_attempt(
        id, project_id, workspace_id, generation, revision, state, parent_connector_token_hash,
        create_intended_at, created_by, atespace, actor_name, binding_intent
      ) VALUES (
        ${otherPersonalAttempt}, ${projectID}, ${otherPersonalWorkspaceID}, 1,
        ${"9".repeat(40)}, 'create-intended',
        ${"7".repeat(64)}, now(), ${otherUserID},
        ${`fa-${otherPersonalAttempt.replaceAll("-", "")}`}, ${`runtime-${otherPersonalAttempt.replaceAll("-", "")}`}, '{}'
      )
    `;
    const secondProjectID = crypto.randomUUID();
    const ticketID = crypto.randomUUID();
    const otherTicketID = crypto.randomUUID();
    const revisionID = crypto.randomUUID();
    const otherRevisionID = crypto.randomUUID();
    const mismatchedRevisionID = crypto.randomUUID();
    const approvalID = crypto.randomUUID();
    const otherApprovalID = crypto.randomUUID();
    const changeID = crypto.randomUUID();
    const ticketWorkspaceID = crypto.randomUUID();
    const branchOperationID = crypto.randomUUID();
    const changeAttemptID = crypto.randomUUID();
    const canonicalContent = JSON.stringify({ summary: "PostgreSQL integration requirement" });
    const otherCanonicalContent = JSON.stringify({ summary: "Other requirement" });
    const mismatchedCanonicalContent = JSON.stringify({ summary: "Mismatched requirement" });
    const contentDigest = createHash("sha256").update(canonicalContent).digest("hex");
    const otherContentDigest = createHash("sha256").update(otherCanonicalContent).digest("hex");
    const mismatchedContentDigest = createHash("sha256")
      .update(mismatchedCanonicalContent)
      .digest("hex");
    const baseSHA = "e".repeat(40);
    const branchName = `factory/change-${suffix.padEnd(12, "0")}`;

    await transaction`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by
      ) VALUES (
        ${secondProjectID}, ${`integration-other-${suffix}`}, 'Other Integration Project',
        'https://example.invalid/other.git', 'main', '.kabiro/actor-template.json', ${userID}
      )
    `;
    await transaction`
      INSERT INTO kabiro.ticket(id, project_id, title, created_by)
      VALUES
        (${ticketID}, ${projectID}, 'Integration Ticket', ${userID}),
        (${otherTicketID}, ${secondProjectID}, 'Other Integration Ticket', ${userID})
    `;
    await transaction`
      INSERT INTO kabiro.requirement_revision(
        id, ticket_id, ordinal, canonical_content, content_digest, created_by
      ) VALUES
        (${revisionID}, ${ticketID}, 1, ${canonicalContent}, ${contentDigest}, ${userID}),
        (${otherRevisionID}, ${otherTicketID}, 1, ${otherCanonicalContent}, ${otherContentDigest}, ${userID}),
        (${mismatchedRevisionID}, ${otherTicketID}, 2, ${mismatchedCanonicalContent}, ${mismatchedContentDigest}, ${userID})
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          UPDATE kabiro.requirement_revision SET canonical_content = '{"summary":"rewritten"}'
          WHERE id = ${revisionID}
        `;
      },
      (cause) => cause.message.includes("requirement_revision is immutable"),
      "PostgreSQL allowed Requirement Revision mutation",
    );
    await transaction`
      INSERT INTO kabiro.requirement_approval(
        id, ticket_id, requirement_revision_id, approved_by
      ) VALUES (${otherApprovalID}, ${otherTicketID}, ${otherRevisionID}, ${userID})
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.requirement_approval(
            id, ticket_id, requirement_revision_id, approved_by
          ) VALUES (${crypto.randomUUID()}, ${ticketID}, ${mismatchedRevisionID}, ${userID})
        `;
      },
      (cause) => cause.code === "23503",
      "PostgreSQL allowed Approval and Requirement Revision from different Tickets",
    );
    await transaction`
      INSERT INTO kabiro.requirement_approval(
        id, ticket_id, requirement_revision_id, approved_by
      ) VALUES (${approvalID}, ${ticketID}, ${revisionID}, ${userID})
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          DELETE FROM kabiro.requirement_approval WHERE id = ${approvalID}
        `;
      },
      (cause) => cause.message.includes("requirement_approval is immutable"),
      "PostgreSQL allowed Requirement Approval deletion",
    );
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.change(
            id, project_id, ticket_id, requirement_approval_id, branch_name, base_sha,
            state, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${secondProjectID}, ${ticketID}, ${approvalID},
            'factory/change-111111111111', ${baseSHA}, 'branch-pending', ${userID}
          )
        `;
      },
      (cause) => cause.code === "23503",
      "PostgreSQL allowed Change and Ticket from different Projects",
    );
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.change(
            id, project_id, ticket_id, requirement_approval_id, branch_name, base_sha,
            state, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${projectID}, ${ticketID}, ${otherApprovalID},
            'factory/change-222222222222', ${baseSHA}, 'branch-pending', ${userID}
          )
        `;
      },
      (cause) => cause.code === "23503",
      "PostgreSQL allowed Change and Approval from different Tickets",
    );
    await transaction`
      INSERT INTO kabiro.change(
        id, project_id, ticket_id, requirement_approval_id, branch_name, base_sha,
        state, created_by
      ) VALUES (
        ${changeID}, ${projectID}, ${ticketID}, ${approvalID}, ${branchName}, ${baseSHA},
        'branch-pending', ${userID}
      )
    `;
    await transaction`
      INSERT INTO kabiro.development_workspace(
        id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
      ) VALUES (
        ${ticketWorkspaceID}, ${projectID}, 'ticket', ${ticketID}, ${changeID}, ${branchName},
        ${baseSHA}, ${userID}
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.development_workspace(
            id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${projectID}, 'ticket', ${ticketID}, ${changeID},
            ${branchName}, ${baseSHA}, ${userID}
          )
        `;
      },
      (cause) => cause.code === "23505",
      "PostgreSQL allowed two Ticket Workspaces for one Ticket",
    );
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.change(
            id, project_id, ticket_id, requirement_approval_id, branch_name, base_sha,
            state, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${projectID}, ${ticketID}, ${approvalID},
            'factory/change-333333333333', ${baseSHA}, 'branch-pending', ${userID}
          )
        `;
      },
      (cause) => cause.code === "23505",
      "PostgreSQL allowed a second active Change for one Ticket",
    );
    await transaction`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, active_key, state,
        payload, created_by, lease_owner, lease_expires_at
      ) VALUES (
        ${branchOperationID}, 'delivery.branch_create', 'change', ${changeID},
        ${`delivery.branch_create:change:${changeID}:create-branch`},
        ${`delivery.branch_create:${changeID}`}, 'executing',
        jsonb_build_object(
          'changeId', ${changeID}::text, 'repositoryOwner', 'factory', 'repositoryName', 'fixture',
          'branchName', ${branchName}::text, 'startSha', ${baseSHA}::text,
          'attemptCount', 1, 'leaseGeneration', 1, 'reconcileAfter', NULL
        ),
        ${userID}, 'stale-worker', now() - interval '1 second'
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.operation(
            id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, created_by
          ) VALUES (
            ${crypto.randomUUID()}, 'delivery.branch_create', 'change', ${changeID},
            ${`delivery.branch_create:change:${changeID}:duplicate-active`},
            ${`delivery.branch_create:${changeID}`}, 'pending',
            jsonb_build_object(
              'changeId', ${changeID}::text, 'repositoryOwner', 'factory', 'repositoryName', 'fixture',
              'branchName', ${branchName}::text, 'startSha', ${baseSHA}::text,
              'attemptCount', 0, 'leaseGeneration', 0, 'reconcileAfter', NULL
            ),
            ${userID}
          )
        `;
      },
      (cause) => cause.code === "23505",
      "PostgreSQL allowed two active branch operations for one Change",
    );
    const reclaimed = await transaction`
      UPDATE kabiro.operation
      SET lease_owner = 'recovery-worker',
        payload = jsonb_set(
          payload,
          '{leaseGeneration}',
          to_jsonb(COALESCE((payload->>'leaseGeneration')::integer, 0) + 1)
        ),
        lease_expires_at = now() + interval '30 seconds',
        updated_at = now()
      WHERE id = ${branchOperationID} AND kind = 'delivery.branch_create'
        AND state = 'executing' AND lease_expires_at < now()
      RETURNING id
    `;
    if (reclaimed.length !== 1)
      throw new Error("PostgreSQL did not reclaim an expired branch lease");
    await transaction`
      UPDATE kabiro.operation
      SET state = 'succeeded', active_key = NULL,
        result = jsonb_build_object('observedHeadSha', ${baseSHA}::text),
        lease_owner = NULL, lease_expires_at = NULL, completed_at = now(), updated_at = now()
      WHERE id = ${branchOperationID} AND kind = 'delivery.branch_create'
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.operation(
            id, kind, scope_type, scope_id, idempotency_key, state, payload, created_by
          ) VALUES (
            ${crypto.randomUUID()}, 'delivery.branch_create', 'change', ${changeID},
            ${`delivery.branch_create:change:${changeID}:create-branch`}, 'pending',
            jsonb_build_object(
              'changeId', ${changeID}::text, 'repositoryOwner', 'factory', 'repositoryName', 'fixture',
              'branchName', ${branchName}::text, 'startSha', ${baseSHA}::text,
              'attemptCount', 0, 'leaseGeneration', 0, 'reconcileAfter', NULL
            ),
            ${userID}
          )
        `;
      },
      (cause) => cause.code === "23505",
      "PostgreSQL allowed a duplicate branch operation idempotency key",
    );
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, change_id, workspace_id, generation, revision, state, parent_connector_token_hash,
            create_intended_at, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${secondProjectID}, ${changeID}, ${ticketWorkspaceID}, 1,
            ${baseSHA}, 'create-intended', ${"1".repeat(64)},
            now(), ${userID}
          )
        `;
      },
      (cause) => cause.code === "23503",
      "PostgreSQL allowed a Change Runtime Attempt in another Project",
    );
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, change_id, workspace_id, generation, revision, state, parent_connector_token_hash,
            create_intended_at, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${projectID}, ${changeID}, ${ticketWorkspaceID}, 1,
            ${"f".repeat(40)},
            'create-intended',
            ${"1".repeat(64)}, now(), ${userID}
          )
        `;
      },
      (cause) =>
        cause.code === "23514" && cause.message.includes("Ticket execution revision must match"),
      "PostgreSQL allowed a Change Runtime Attempt at a different revision",
    );
    await transaction`
      INSERT INTO kabiro.runtime_attempt(
        id, project_id, change_id, workspace_id, generation, revision, state, parent_connector_token_hash,
        create_intended_at, created_by, atespace, actor_name, binding_intent
      ) VALUES (
        ${changeAttemptID}, ${projectID}, ${changeID}, ${ticketWorkspaceID}, 1, ${baseSHA},
        'create-intended', ${"3".repeat(64)},
        now(), ${userID}, ${`fa-${changeAttemptID.replaceAll("-", "")}`}, ${`runtime-${changeAttemptID.replaceAll("-", "")}`}, '{}'
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, change_id, workspace_id, generation, revision, state, parent_connector_token_hash,
            create_intended_at, created_by
          ) VALUES (
            ${crypto.randomUUID()}, ${projectID}, ${changeID}, ${ticketWorkspaceID}, 2, ${baseSHA},
            'starting', ${"5".repeat(64)},
            now(), ${userID}
          )
        `;
      },
      (cause) => cause.code === "23505",
      "PostgreSQL allowed two active Runtime Attempts for one Change",
    );
    const candidateSHA = "d".repeat(40);
    const verificationID = crypto.randomUUID();
    await transaction`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, active_key, state,
        payload, result, created_by, completed_at
      ) VALUES (
        ${crypto.randomUUID()}, 'delivery.pull_request', 'change', ${changeID},
        ${`delivery.pull_request:change:${changeID}:pull-request`}, NULL, 'succeeded',
        jsonb_build_object(
          'changeId', ${changeID}::text, 'repositoryOwner', 'factory', 'repositoryName', 'fixture',
          'baseBranch', 'main', 'headBranch', ${branchName}::text, 'commitSha', ${candidateSHA}::text,
          'firstHeadSha', ${candidateSHA}::text, 'title', 'Integration Ticket', 'body', ''
        ),
        jsonb_build_object('number', 1, 'url', 'https://example.invalid/pr/1'),
        ${userID}, now()
      )
    `;
    await transaction`
      INSERT INTO kabiro.verification(
        id, change_id, commit_sha, pull_request_number, action_run_id, action_run_url,
        state, summary, completed_at, created_by
      ) VALUES (
        ${verificationID}, ${changeID}, ${candidateSHA}, 1, 9,
        'https://example.invalid/actions/9', 'succeeded',
        'passed', now(), ${userID}
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          INSERT INTO kabiro.delivery_approval(
            id, change_id, verification_id, commit_sha, approved_by
          ) VALUES (
            ${crypto.randomUUID()}, ${changeID}, ${verificationID}, ${"c".repeat(40)}, ${userID}
          )
        `;
      },
      (cause) => cause.code === "23503",
      "PostgreSQL allowed Delivery Approval to name a different commit",
    );
    const deliveryApprovalID = crypto.randomUUID();
    await transaction`
      INSERT INTO kabiro.delivery_approval(
        id, change_id, verification_id, commit_sha, approved_by
      ) VALUES (
        ${deliveryApprovalID}, ${changeID}, ${verificationID}, ${candidateSHA}, ${userID}
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          DELETE FROM kabiro.delivery_approval WHERE id = ${deliveryApprovalID}
        `;
      },
      (cause) => cause.message.includes("delivery_approval is immutable"),
      "PostgreSQL allowed Delivery Approval deletion",
    );

    const generationID = crypto.randomUUID();
    const pageID = crypto.randomUUID();
    const knowledgeRevisionID = crypto.randomUUID();
    const sourceCommitSHA = "a".repeat(40);
    const citations = JSON.stringify([{ path: "README.md", commitSha: sourceCommitSHA }]);
    await transaction`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, created_by, completed_at
      ) VALUES (
        ${generationID}, 'knowledge.generation', 'project', ${projectID},
        ${`knowledge.generation:${generationID}`}, NULL, 'succeeded',
        ${JSON.stringify({ id: generationID, projectId: projectID, sourceCommitSha: sourceCommitSHA, pageCount: 1, conflictCount: 0, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::text::jsonb,
        ${userID}, now()
      )
    `;
    await transaction`
      INSERT INTO kabiro.knowledge_page(
        id, project_id, slug, title, current_body, generated_body,
        source_commit_sha, citations, created_by
      ) VALUES (
        ${pageID}, ${projectID}, 'overview', 'Overview', '# Overview', '# Overview',
        ${sourceCommitSHA}, ${citations}::jsonb, ${userID}
      )
    `;
    await transaction`
      INSERT INTO kabiro.knowledge_revision(
        id, page_id, ordinal, kind, title, body, generated_body,
        source_commit_sha, citations, generation_id, created_by
      ) VALUES (
        ${knowledgeRevisionID}, ${pageID}, 1, 'generated', 'Overview', '# Overview',
        '# Overview', ${sourceCommitSHA}, ${citations}::jsonb, ${generationID}, ${userID}
      )
    `;
    await transaction`
      UPDATE kabiro.knowledge_page SET current_revision_id = ${knowledgeRevisionID}
      WHERE id = ${pageID}
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          UPDATE kabiro.knowledge_revision SET body = '# Rewritten'
          WHERE id = ${knowledgeRevisionID}
        `;
      },
      (cause) => cause.message.includes("knowledge_revision is immutable"),
      "PostgreSQL allowed Knowledge Revision mutation",
    );
    const activeGenerationID = crypto.randomUUID();
    await transaction`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, created_by
      ) VALUES (
        ${activeGenerationID}, 'knowledge.generation', 'project', ${projectID},
        ${`knowledge.generation:${activeGenerationID}`}, ${`knowledge.generation:${projectID}`}, 'pending',
        ${JSON.stringify({ id: activeGenerationID, projectId: projectID, sourceCommitSha: sourceCommitSHA, pageCount: null, conflictCount: null, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::text::jsonb,
        ${userID}
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        const duplicateID = crypto.randomUUID();
        await savepoint`
          INSERT INTO kabiro.operation(
            id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, created_by
          ) VALUES (
            ${duplicateID}, 'knowledge.generation', 'project', ${projectID},
            ${`knowledge.generation:${duplicateID}`}, ${`knowledge.generation:${projectID}`}, 'pending',
            ${JSON.stringify({ id: duplicateID, projectId: projectID, sourceCommitSha: sourceCommitSHA, pageCount: null, conflictCount: null, failure: null, createdBy: userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::text::jsonb,
            ${userID}
          )
        `;
      },
      (cause) => cause.code === "23505",
      "PostgreSQL allowed two active Knowledge Generations for one Project",
    );
    const conversationProjectID = crypto.randomUUID();
    const conversationID = crypto.randomUUID();
    const conversationEntryID = crypto.randomUUID();
    await transaction`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by
      ) VALUES (
        ${conversationProjectID}, ${`integration-conversation-${suffix}`},
        'Conversation Project', 'https://example.invalid/conversation.git', 'main',
        '.kabiro/actor-template.json', ${userID}
      )
    `;
    await transaction`
      INSERT INTO kabiro.ticket_conversation(id, project_id, created_by)
      VALUES (${conversationID}, ${conversationProjectID}, ${userID})
    `;
    await transaction`
      INSERT INTO kabiro.conversation_entry(
        id, conversation_id, ordinal, kind, actor, mode, body, created_by
      ) VALUES (
        ${conversationEntryID}, ${conversationID}, 1, 'user-message', 'user', 'investigate',
        'Immutable conversation entry', ${userID}
      )
    `;
    await expectRejected(
      transaction,
      async (savepoint) => {
        await savepoint`
          UPDATE kabiro.conversation_entry SET body = 'Rewritten'
          WHERE id = ${conversationEntryID}
        `;
      },
      (cause) => cause.message.includes("Conversation Entries are immutable"),
      "PostgreSQL allowed Conversation Entry mutation",
    );
    await transaction`DELETE FROM kabiro.project WHERE id = ${conversationProjectID}`;
    const deletedEntries = await transaction<Array<{ count: number }>>`
      SELECT count(*)::integer AS count FROM kabiro.conversation_entry
      WHERE id = ${conversationEntryID}
    `;
    if (deletedEntries[0]?.count !== 0) {
      throw new Error("PostgreSQL did not cascade Project Conversation cleanup");
    }
    await transaction`SET CONSTRAINTS ALL IMMEDIATE`;
    throw new Error("ROLLBACK_INTEGRATION_PROBE");
  });
} catch (cause) {
  if (!(cause instanceof Error) || cause.message !== "ROLLBACK_INTEGRATION_PROBE") throw cause;
  const concurrencyProjectID = crypto.randomUUID();
  const concurrencyTicketID = crypto.randomUUID();
  try {
    await client`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by
      ) VALUES (
        ${concurrencyProjectID}, ${`integration-cas-${suffix}`}, 'Concurrency Project',
        'https://example.invalid/concurrency.git', 'main', '.kabiro/actor-template.json',
        ${userID}
      )
    `;
    await client`
      INSERT INTO kabiro.ticket(id, project_id, title, created_by)
      VALUES (${concurrencyTicketID}, ${concurrencyProjectID}, 'Concurrent Ticket', ${userID})
    `;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const firstUpdate = client.begin(async (sql) => {
      const [session] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const changed = await sql`
        UPDATE kabiro.ticket SET description = 'first', version = version + 1
        WHERE id = ${concurrencyTicketID} AND project_id = ${concurrencyProjectID} AND version = 1
        RETURNING id
      `;
      entered.resolve();
      await release.promise;
      return { changed, pid: session?.pid };
    });
    await entered.promise;
    const secondEntered = Promise.withResolvers<number>();
    const secondUpdate = client.begin(async (sql) => {
      const [session] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      if (!session) throw new Error("The competing SQL session did not identify itself");
      secondEntered.resolve(session.pid);
      return sql`
        UPDATE kabiro.ticket SET description = 'second', version = version + 1
        WHERE id = ${concurrencyTicketID} AND project_id = ${concurrencyProjectID} AND version = 1
        RETURNING id
      `;
    });
    const secondPID = await secondEntered.promise;
    const observer = database.coordination();
    try {
      const deadline = Date.now() + 3_000;
      let contended = false;
      while (Date.now() < deadline) {
        const [activity] = await observer<{ waiting: boolean }[]>`
          SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=${secondPID}`;
        if (activity?.waiting) {
          contended = true;
          break;
        }
        await Bun.sleep(10);
      }
      if (!contended) throw new Error("Ticket CAS proof did not create real lock contention");
    } finally {
      release.resolve();
      await observer.end();
    }
    const [first, second] = await Promise.all([firstUpdate, secondUpdate]);
    if (first.pid === secondPID || first.changed.length + second.length !== 1) {
      throw new Error("PostgreSQL did not serialize concurrent Ticket compare-and-swap updates");
    }
  } finally {
    await client`DELETE FROM kabiro.ticket WHERE id = ${concurrencyTicketID}`;
    await client`DELETE FROM kabiro.project WHERE id = ${concurrencyProjectID}`;
  }
} finally {
  try {
    await client.end();
  } finally {
    await owned.dispose();
  }
}

console.log("PostgreSQL clean baseline invariants passed");
