import { createHash } from "node:crypto";
import { and, eq, sql as expression } from "drizzle-orm";
import { candidateReviewResultInput } from "#conversation-domain/candidate-review";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  change,
  changeAgentSession,
  changeCommitOperation,
  changeWriter,
  conversationEntry,
  developmentWorkspace,
  epic,
  operation,
  project as projectTable,
  requirementApproval,
  runtimeAttempt,
  technicalDesignRevision,
  ticket,
  ticketConversation,
  ticketDependency,
} from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { canonicalRequirementContent, requirementDigest } from "#requirement-domain/requirement";
import { technicalDesignContentInput } from "#requirement-domain/technical-design";
import { insertInitialTicketIn } from "#ticket-authoring/authoring";

export const STARTER_DEMO_OPERATION_KIND = "setup.starter_demo";
export const STARTER_DEMO_REVIEW_KIND = "setup.starter_demo_review";

type Database = ReturnType<typeof createDatabase>;

function deterministicUUID(scope: string): string {
  const bytes = Buffer.from(createHash("sha256").update(scope).digest().subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function changeBranchName(changeID: string): string {
  return `factory/change-${changeID.replaceAll("-", "").slice(0, 12)}`;
}

const PASSWORD_LABEL_BLOCK = `        <label>
          Password
          <input
            name="password"
            type="password"
            minlength={12}
            maxlength={128}
            autocomplete={signup() ? "new-password" : "current-password"}
            required
            disabled={pending()}
          />
        </label>`;

const PASSWORD_LABEL_WITH_TOGGLE = `        <label>
          Password
          <div class="password-field">
            <input
              name="password"
              type={showPassword() ? "text" : "password"}
              minlength={12}
              maxlength={128}
              autocomplete={signup() ? "new-password" : "current-password"}
              required
              disabled={pending()}
            />
            <button
              type="button"
              class="password-toggle"
              aria-label={showPassword() ? "Hide password" : "Show password"}
              aria-pressed={showPassword() ? "true" : "false"}
              disabled={pending()}
              onClick={() => setShowPassword((visible) => !visible)}
            >
              {showPassword() ? "Hide" : "Show"}
            </button>
          </div>
        </label>`;

const PASSWORD_TOGGLE_CSS = `
.password-field {
  position: relative;
  display: flex;
  align-items: center;
}
.password-field input {
  padding-right: 4.5rem;
}
.password-toggle {
  position: absolute;
  right: 0.45rem;
  padding: 0.35rem 0.6rem;
  border-radius: 0.35rem;
  background: #edf0f7;
  color: #303b62;
  font-size: 0.8rem;
  font-weight: 500;
}
.password-toggle:hover:not(:disabled) {
  background: #e1e6f2;
}
`;

const PASSWORD_TOGGLE_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { startApplication } from "./application.ts";

test("Sign-in screen renders an accessible password visibility toggle", async () => {
  const application = await startApplication();
  try {
    const response = await fetch(application.base);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.ok(html.includes('class="password-field"'), "Password field wrapper must render");
    assert.ok(html.includes('class="password-toggle"'), "Password visibility button must render");
    assert.ok(html.includes('aria-label="Show password"'), "Default toggle label must offer Show");
    assert.ok(html.includes('aria-pressed="false"'), "Password must stay hidden by default");
  } finally {
    await application.close();
  }
});
`;

const DISPLAY_NAME_SERVER_FN = `import { createServerFn } from "@tanstack/solid-start";
import { getRequest } from "@tanstack/solid-start/server";
import { requestAuth } from "../services.server.ts";

// WIP scaffold for display-name updates. Waiting on validation rules (inline error vs email-prefix
// fallback for blank submissions) before persisting to the user table and adding end-to-end tests.
export const updateDisplayName = createServerFn({ method: "POST" })
  .validator((input: { name: string }) => ({ name: input.name.trim() }))
  .handler(async ({ data }) => {
    const request = getRequest();
    const session = await requestAuth(request).api.getSession({ headers: request.headers });
    if (!session) throw new Error("Sign in to update your display name.");
    return { name: data.name || session.user.name, saved: false };
  });
`;

export function buildPasswordToggleFiles(webTsx: string, webCss: string) {
  if (!webTsx.includes("const [signup, setSignup] = createSignal(false);")) {
    throw new Error("Starter web.tsx does not match the expected AuthForm state");
  }
  if (!webTsx.includes(PASSWORD_LABEL_BLOCK)) {
    throw new Error("Starter web.tsx does not match the expected password input");
  }
  const updatedWebTsx = webTsx
    .replace(
      "const [signup, setSignup] = createSignal(false);",
      "const [signup, setSignup] = createSignal(false);\n  const [showPassword, setShowPassword] = createSignal(false);",
    )
    .replace(PASSWORD_LABEL_BLOCK, PASSWORD_LABEL_WITH_TOGGLE)
    .replace(
      '          setSignup(!signup());\n          setError("");',
      '          setSignup(!signup());\n          setShowPassword(false);\n          setError("");',
    );
  const updatedWebCss = webCss.includes(".password-field")
    ? webCss
    : `${webCss.trimEnd()}\n${PASSWORD_TOGGLE_CSS}`;
  return [
    { path: "src/web.tsx", content: updatedWebTsx },
    { path: "src/web.css", content: updatedWebCss },
    { path: "test/password-toggle.test.ts", content: PASSWORD_TOGGLE_TEST },
  ] as const;
}

export function buildDisplayNameWipFiles(webTsx: string) {
  const homeHeading = `      <section>
        <h1>You're home.</h1>
      </section>`;
  if (!webTsx.includes(homeHeading)) {
    throw new Error("Starter web.tsx does not match the expected Home section");
  }
  const withImport = webTsx.replace(
    'import { getSession } from "./server-functions/session.ts";',
    'import { updateDisplayName } from "./server-functions/profile.ts";\nimport { getSession } from "./server-functions/session.ts";',
  );
  const withState = withImport.replace(
    "function Home(props: { name: string; onSignedOut(): Promise<unknown> }) {\n  const [pending, setPending] = createSignal(false);",
    `function Home(props: { name: string; onSignedOut(): Promise<unknown> }) {
  const [pending, setPending] = createSignal(false);
  const [displayName, setDisplayName] = createSignal(props.name);
  const [profileNotice, setProfileNotice] = createSignal("");`,
  );
  const withForm = withState.replace(
    homeHeading,
    `      <section>
        <h1>You're home.</h1>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            // TODO: Wire final validation and persistence once blank-name handling is confirmed.
            void updateDisplayName({ data: { name: displayName() } }).then(() =>
              setProfileNotice("Draft scaffold ready — awaiting validation rule confirmation."),
            );
          }}
        >
          <label>
            Display name
            <input
              name="displayName"
              value={displayName()}
              onInput={(event) => setDisplayName(event.currentTarget.value)}
            />
          </label>
          <Show when={profileNotice()}>
            <p role="status">{profileNotice()}</p>
          </Show>
          <button type="submit">Save display name</button>
        </form>
      </section>`,
  );
  return [
    { path: "src/server-functions/profile.ts", content: DISPLAY_NAME_SERVER_FN },
    { path: "src/web.tsx", content: withForm },
  ] as const;
}

const DEMO_REVIEW_RESULT = candidateReviewResultInput.parse({
  verdict: "passed",
  delivery: "human-required",
  summary:
    "Starter demo review: accessible Show/Hide password visibility toggle is scoped cleanly to AuthForm, resets when switching between sign-in and sign-up, and passes npm run check.",
  criteria: [
    {
      criterion: 1,
      status: "passed",
      evidence:
        "src/web.tsx renders an accessible Show/Hide button with aria-label and aria-pressed alongside the password input in both sign-in and sign-up modes.",
    },
    {
      criterion: 2,
      status: "passed",
      evidence:
        "Password visibility defaults to false and resets when toggling between sign-in and sign-up views.",
    },
    {
      criterion: 3,
      status: "passed",
      evidence:
        "test/password-toggle.test.ts verifies SSR output and passes under exact-commit npm run check verification.",
    },
  ],
  findings: [],
  ui: "checked",
});

export const STARTER_REQUIREMENTS_TECHNICAL_DESIGN = technicalDesignContentInput.parse({
  context:
    "AuthForm in src/web.tsx renders both sign-in and sign-up modes using the same password input. Once the password visibility toggle lands on main, sign-up needs live strength guidance directly beneath that field without altering Better Auth server validation.",
  proposedChanges:
    "Add a pure client helper src/password-strength.ts scoring Weak / Fair / Strong from length and character classes, bind a reactive password signal inside AuthForm when signup() is true, and render a compact aria-live='polite' meter in src/web.tsx + src/web.css.",
  decisions: [
    "Keep strength scoring strictly client-side and deterministic with zero external network calls.",
    "Mount the meter only inside <Show when={signup()}> so sign-in stays uncluttered.",
  ],
  assumptions: [
    "Better Auth continues to enforce the 12-character minimum password policy server-side.",
  ],
  risks: [
    "Over-strict feedback could discourage valid passphrases; score long passphrases (>=16 chars) as Strong even without symbols.",
  ],
  validation: [
    {
      criterion: 1,
      check:
        "Unit-test scorePasswordStrength for Weak, Fair, and Strong inputs and verify meter rendering during sign-up.",
    },
    {
      criterion: 2,
      check: "Confirm SSR and sign-in mode omit the strength meter element completely.",
    },
    {
      criterion: 3,
      check:
        "Verify aria-live='polite' region updates without blocking form submission once minlength=12 is met.",
    },
  ],
  diagrams: [],
});

export async function seedStarterDemo(options: {
  database: Database;
  forge: Pick<
    ReturnType<typeof createForgejoClient>,
    "getBranch" | "getDefaultBranch" | "getFile" | "ensureBranch" | "commitBranchFiles"
  >;
  projectID: string;
  userID: string;
  onReviewChangeReady?: ((changeID: string) => Promise<void>) | undefined;
}): Promise<{ reviewChangeID: string; implementationChangeID: string }> {
  const { database, forge, projectID, userID } = options;
  const db = database.db;
  const idempotencyKey = `${STARTER_DEMO_OPERATION_KIND}:${projectID}`;

  const [existingOp] = await db
    .select({ state: operation.state, result: operation.result })
    .from(operation)
    .where(
      and(
        eq(operation.kind, STARTER_DEMO_OPERATION_KIND),
        eq(operation.scopeType, "project"),
        eq(operation.idempotencyKey, idempotencyKey),
      ),
    );
  const ids = {
    epic: deterministicUUID(`starter-demo:${projectID}:epic`),
    ideaTicket: deterministicUUID(`starter-demo:${projectID}:ticket:idea`),
    requirementsTicket: deterministicUUID(`starter-demo:${projectID}:ticket:requirements`),
    requirementsRev: deterministicUUID(`starter-demo:${projectID}:req-rev:requirements`),
    requirementsDoc: deterministicUUID(`starter-demo:${projectID}:doc-rev:requirements`),
    requirementsDesign: deterministicUUID(`starter-demo:${projectID}:tech-design:requirements`),
    implTicket: deterministicUUID(`starter-demo:${projectID}:ticket:implementation`),
    implRev: deterministicUUID(`starter-demo:${projectID}:req-rev:implementation`),
    implDoc: deterministicUUID(`starter-demo:${projectID}:doc-rev:implementation`),
    implApproval: deterministicUUID(`starter-demo:${projectID}:approval:implementation`),
    implChange: deterministicUUID(`starter-demo:${projectID}:change:implementation`),
    implBranchOp: deterministicUUID(`starter-demo:${projectID}:branch-op:implementation`),
    implWorkspace: deterministicUUID(`starter-demo:${projectID}:workspace:implementation`),
    implAttempt: deterministicUUID(`starter-demo:${projectID}:attempt:implementation`),
    implCommitOp: deterministicUUID(`starter-demo:${projectID}:commit:implementation`),
    implConversation: deterministicUUID(`starter-demo:${projectID}:conversation:implementation`),
    implEntryUpdate: deterministicUUID(`starter-demo:${projectID}:entry:implementation:1`),
    implEntryQuestion: deterministicUUID(`starter-demo:${projectID}:entry:implementation:2`),
    reviewTicket: deterministicUUID(`starter-demo:${projectID}:ticket:review`),
    reviewRev: deterministicUUID(`starter-demo:${projectID}:req-rev:review`),
    reviewDoc: deterministicUUID(`starter-demo:${projectID}:doc-rev:review`),
    reviewApproval: deterministicUUID(`starter-demo:${projectID}:approval:review`),
    reviewChange: deterministicUUID(`starter-demo:${projectID}:change:review`),
    reviewBranchOp: deterministicUUID(`starter-demo:${projectID}:branch-op:review`),
    reviewWorkspace: deterministicUUID(`starter-demo:${projectID}:workspace:review`),
    reviewAttempt: deterministicUUID(`starter-demo:${projectID}:attempt:review`),
    reviewCommitOp: deterministicUUID(`starter-demo:${projectID}:commit:review`),
    reviewMarker: deterministicUUID(`starter-demo:${projectID}:review-marker`),
  };

  if (existingOp?.state === "ready") {
    return { reviewChangeID: ids.reviewChange, implementationChangeID: ids.implChange };
  }

  await db
    .insert(operation)
    .values({
      id: deterministicUUID(`starter-demo:${projectID}:operation`),
      kind: STARTER_DEMO_OPERATION_KIND,
      scopeType: "project",
      scopeId: projectID,
      idempotencyKey,
      state: "running",
      payload: { projectId: projectID },
      createdBy: userID,
    })
    .onConflictDoNothing({ target: operation.idempotencyKey });

  const [projectRow] = await db
    .select({
      id: projectTable.id,
      repositoryUrl: projectTable.repositoryUrl,
      defaultBranch: projectTable.defaultBranch,
    })
    .from(projectTable)
    .where(eq(projectTable.id, projectID));
  if (!projectRow) throw new Error("Starter demo project not found");

  const repository = forgeRepositoryFromURL(projectRow.repositoryUrl);
  const mainHead = await forge.getDefaultBranch(repository);
  const [baseWebTsx, baseWebCss] = await Promise.all([
    forge.getFile(repository, "src/web.tsx", mainHead.headSha),
    forge.getFile(repository, "src/web.css", mainHead.headSha),
  ]);

  const implBranch = changeBranchName(ids.implChange);
  const reviewBranch = changeBranchName(ids.reviewChange);
  const implFiles = buildDisplayNameWipFiles(baseWebTsx);
  const reviewFiles = buildPasswordToggleFiles(baseWebTsx, baseWebCss);

  if (!(await forge.getBranch(repository, implBranch))) {
    await forge.ensureBranch(repository, implBranch, mainHead.headSha);
  }
  const implCommit = await forge.commitBranchFiles({
    repository,
    branch: implBranch,
    expectedBranchSha: mainHead.headSha,
    message: "WIP: scaffold display-name editor on home screen",
    files: implFiles,
  });

  if (!(await forge.getBranch(repository, reviewBranch))) {
    await forge.ensureBranch(repository, reviewBranch, mainHead.headSha);
  }
  const reviewCommit = await forge.commitBranchFiles({
    repository,
    branch: reviewBranch,
    expectedBranchSha: mainHead.headSha,
    message: "Add accessible password visibility toggle to sign-in and sign-up",
    files: reviewFiles,
  });

  const requirementsCanonical = canonicalRequirementContent({
    summary:
      "Guide new users toward strong passwords during sign-up with live inline strength feedback directly beneath the password input.",
    acceptanceCriteria: [
      "Display a clear strength indicator (Weak, Fair, Strong) while typing in sign-up mode.",
      "Keep the indicator hidden in sign-in mode so returning users see a minimal login form.",
      "Announce strength guidance accessibly without blocking form submission once minimum length is met.",
    ],
    nonGoals: [
      "Do not add external password breach lookup APIs or change Better Auth password rules.",
    ],
  });

  const implCanonical = canonicalRequirementContent({
    summary:
      "Allow authenticated users to update their display name directly from the protected home screen.",
    acceptanceCriteria: [
      "Show an editable display-name input prefilled with the signed-in user's current name.",
      "Persist valid display-name updates through an authenticated server function and refresh the header.",
      "Handle blank or whitespace-only submissions cleanly according to confirmed validation rules.",
    ],
    nonGoals: ["Do not add avatar uploads or email address changes in this ticket."],
  });

  const reviewCanonical = canonicalRequirementContent({
    summary:
      "Add an accessible Show/Hide password visibility toggle to the sign-in and sign-up form so users can verify typed passwords without re-entering them.",
    acceptanceCriteria: [
      "Render a Show/Hide toggle button inside the password field with aria-label and aria-pressed.",
      "Default password visibility to hidden and reset it when switching between sign-in and sign-up.",
      "Cover the rendered toggle markup with an automated test that passes npm run check.",
    ],
    nonGoals: ["Do not persist password visibility preference across reloads."],
  });

  await database.client.begin(async (transaction) => {
    const tx = drizzleTransaction(transaction);

    // 1. Epic
    await tx
      .insert(epic)
      .values({
        id: ids.epic,
        projectId: projectID,
        title: "Sign-in & Account Experience",
        description:
          "Starter walkthrough epic showing how work flows from Ideas and Requirements through Implementation to verified Review and Delivery.",
        createdBy: userID,
      })
      .onConflictDoNothing({ target: epic.id });

    // 2. Ideas column ticket
    await insertInitialTicketIn(tx, {
      id: ids.ideaTicket,
      projectId: projectID,
      epicId: ids.epic,
      title: "Support magic-link sign-in for passwordless access",
      description:
        "Early idea in the Ideas column: let returning users request a one-time sign-in link by email instead of typing a password.\n\nUse Ideas for rough notes before writing a full spec — refine it manually or ask the assistant to turn it into structured requirements.",
      state: "inbox",
      createdBy: userID,
      ignoreExisting: true,
    });

    // 3. Review column ticket (inserted before Requirements so dependency FK is satisfied)
    const reviewTitle = "Add password visibility toggle to sign-in and sign-up";
    const reviewDescription =
      "Ready in Review: adds an accessible Show/Hide toggle to the starter password field with CSS styling and an SSR test.\n\nInspect the diff, open the Change Preview to try it live, verify the CI check, and click Deliver to merge it onto main.";
    await insertInitialTicketIn(tx, {
      id: ids.reviewTicket,
      projectId: projectID,
      title: reviewTitle,
      description: reviewDescription,
      state: "ready",
      createdBy: userID,
      ignoreExisting: true,
      authoring: {
        requirement: { id: ids.reviewRev, canonicalContent: reviewCanonical },
        document: {
          id: ids.reviewDoc,
          inputDigest: requirementDigest(
            JSON.stringify({ title: reviewTitle, description: reviewDescription, reviewCanonical }),
          ),
          authorKind: "human",
        },
      },
    });
    await tx
      .update(ticket)
      .set({ state: "in-progress" })
      .where(and(eq(ticket.id, ids.reviewTicket), eq(ticket.state, "ready")));

    await tx
      .insert(requirementApproval)
      .values({
        id: ids.reviewApproval,
        ticketId: ids.reviewTicket,
        requirementRevisionId: ids.reviewRev,
        approvedBy: userID,
      })
      .onConflictDoNothing({ target: requirementApproval.id });

    await tx
      .insert(change)
      .values({
        id: ids.reviewChange,
        projectId: projectID,
        ticketId: ids.reviewTicket,
        requirementApprovalId: ids.reviewApproval,
        branchName: reviewBranch,
        baseSha: mainHead.headSha,
        state: "active",
        createdBy: userID,
      })
      .onConflictDoNothing({ target: change.id });

    await tx
      .insert(operation)
      .values({
        id: ids.reviewBranchOp,
        kind: "delivery.branch_create",
        scopeType: "change",
        scopeId: ids.reviewChange,
        idempotencyKey: `delivery.branch_create:${ids.reviewChange}`,
        state: "succeeded",
        payload: {
          repositoryOwner: repository.owner,
          repositoryName: repository.name,
          branchName: reviewBranch,
          startSha: mainHead.headSha,
        },
        result: { observedHeadSha: reviewCommit.commitSha },
        createdBy: userID,
        completedAt: new Date(),
      })
      .onConflictDoNothing({ target: operation.idempotencyKey });

    await tx
      .insert(developmentWorkspace)
      .values({
        id: ids.reviewWorkspace,
        projectId: projectID,
        kind: "ticket",
        ticketId: ids.reviewTicket,
        changeId: ids.reviewChange,
        sourceBranch: reviewBranch,
        sourceRevision: reviewCommit.commitSha,
        createdBy: userID,
      })
      .onConflictDoNothing({ target: developmentWorkspace.id });

    await tx
      .insert(runtimeAttempt)
      .values({
        id: ids.reviewAttempt,
        projectId: projectID,
        changeId: ids.reviewChange,
        workspaceId: ids.reviewWorkspace,
        generation: 1,
        revision: mainHead.headSha,
        state: "stopped",
        parentConnectorTokenHash: sha256Hex(`starter-demo-token:${ids.reviewAttempt}`),
        createIntendedAt: new Date(),
        stopIntendedAt: new Date(),
        createdBy: userID,
      })
      .onConflictDoNothing({ target: runtimeAttempt.id });

    await tx
      .insert(changeCommitOperation)
      .values({
        id: ids.reviewCommitOp,
        changeId: ids.reviewChange,
        runtimeAttemptId: ids.reviewAttempt,
        sequence: 1,
        branchName: reviewBranch,
        expectedParentSha: mainHead.headSha,
        commitSha: reviewCommit.commitSha,
        observedRemoteSha: reviewCommit.commitSha,
        commitMessage: "Add accessible password visibility toggle to sign-in and sign-up",
        idempotencyKey: `starter-demo-commit:${ids.reviewChange}:1`,
        state: "succeeded",
        source: "workspace",
        createdBy: userID,
        completedAt: new Date(),
      })
      .onConflictDoNothing({ target: changeCommitOperation.idempotencyKey });

    await tx
      .insert(changeWriter)
      .values({
        changeId: ids.reviewChange,
        state: "unassigned",
      })
      .onConflictDoNothing({ target: changeWriter.changeId });

    await tx
      .insert(changeAgentSession)
      .values({
        changeId: ids.reviewChange,
        runtimeAttemptId: ids.reviewAttempt,
        state: "committed",
        createdBy: userID,
      })
      .onConflictDoNothing({ target: changeAgentSession.changeId });

    await tx
      .insert(operation)
      .values({
        id: ids.reviewMarker,
        kind: STARTER_DEMO_REVIEW_KIND,
        scopeType: "change",
        scopeId: ids.reviewChange,
        idempotencyKey: `${STARTER_DEMO_REVIEW_KIND}:${ids.reviewChange}`,
        state: "ready",
        payload: {
          commitSha: reviewCommit.commitSha,
          baseSha: mainHead.headSha,
          requirementRevisionId: ids.reviewRev,
          result: DEMO_REVIEW_RESULT,
        },
        createdBy: userID,
        completedAt: new Date(),
      })
      .onConflictDoNothing({ target: operation.idempotencyKey });

    // 4. Requirements column ticket (blocked by Review ticket)
    const requirementsTitle = "Show password strength guidance during sign-up";
    const requirementsDescription =
      "Structured requirements ready for implementation. Because this builds on the same password field, it is linked as blocked by the password visibility toggle in Review — once that lands, click Implement to start a coding branch.";
    await insertInitialTicketIn(tx, {
      id: ids.requirementsTicket,
      projectId: projectID,
      title: requirementsTitle,
      description: requirementsDescription,
      state: "ready",
      createdBy: userID,
      ignoreExisting: true,
      authoring: {
        requirement: { id: ids.requirementsRev, canonicalContent: requirementsCanonical },
        document: {
          id: ids.requirementsDoc,
          inputDigest: requirementDigest(
            JSON.stringify({
              title: requirementsTitle,
              description: requirementsDescription,
              requirementsCanonical,
            }),
          ),
          authorKind: "human",
        },
      },
    });

    const requirementsDesignCanonical = JSON.stringify(STARTER_REQUIREMENTS_TECHNICAL_DESIGN);
    await tx
      .insert(technicalDesignRevision)
      .values({
        id: ids.requirementsDesign,
        ticketId: ids.requirementsTicket,
        requirementRevisionId: ids.requirementsRev,
        ordinal: 1,
        sourceCommit: mainHead.headSha,
        canonicalContent: requirementsDesignCanonical,
        contentDigest: requirementDigest(requirementsDesignCanonical),
        citations: [],
        diagramRenders: [],
        rendererVersion: "starter-demo-v1",
        createdBy: userID,
        authorKind: "human",
      })
      .onConflictDoNothing({ target: technicalDesignRevision.id });

    await tx
      .insert(ticketDependency)
      .values({
        projectId: projectID,
        ticketId: ids.requirementsTicket,
        prerequisiteId: ids.reviewTicket,
        createdBy: userID,
      })
      .onConflictDoNothing();

    // 5. Implementation column ticket (WIP branch + commit + agent question -> Needs you "Reply ->")
    const implTitle = "Let signed-in users update their display name";
    const implDescription =
      "Active work-in-progress branch in Implementation with the home-screen form and server-function scaffold committed.\n\nOpen the IDE to inspect the branch directly, or reply to the agent's question in the ticket chat to finalize validation and persistence.";
    await insertInitialTicketIn(tx, {
      id: ids.implTicket,
      projectId: projectID,
      title: implTitle,
      description: implDescription,
      state: "ready",
      createdBy: userID,
      ignoreExisting: true,
      authoring: {
        requirement: { id: ids.implRev, canonicalContent: implCanonical },
        document: {
          id: ids.implDoc,
          inputDigest: requirementDigest(
            JSON.stringify({ title: implTitle, description: implDescription, implCanonical }),
          ),
          authorKind: "human",
        },
      },
    });
    await tx
      .update(ticket)
      .set({ state: "in-progress" })
      .where(and(eq(ticket.id, ids.implTicket), eq(ticket.state, "ready")));

    await tx
      .insert(requirementApproval)
      .values({
        id: ids.implApproval,
        ticketId: ids.implTicket,
        requirementRevisionId: ids.implRev,
        approvedBy: userID,
      })
      .onConflictDoNothing({ target: requirementApproval.id });

    await tx
      .insert(change)
      .values({
        id: ids.implChange,
        projectId: projectID,
        ticketId: ids.implTicket,
        requirementApprovalId: ids.implApproval,
        branchName: implBranch,
        baseSha: mainHead.headSha,
        state: "active",
        createdBy: userID,
      })
      .onConflictDoNothing({ target: change.id });

    await tx
      .insert(operation)
      .values({
        id: ids.implBranchOp,
        kind: "delivery.branch_create",
        scopeType: "change",
        scopeId: ids.implChange,
        idempotencyKey: `delivery.branch_create:${ids.implChange}`,
        state: "succeeded",
        payload: {
          repositoryOwner: repository.owner,
          repositoryName: repository.name,
          branchName: implBranch,
          startSha: mainHead.headSha,
        },
        result: { observedHeadSha: implCommit.commitSha },
        createdBy: userID,
        completedAt: new Date(),
      })
      .onConflictDoNothing({ target: operation.idempotencyKey });

    await tx
      .insert(developmentWorkspace)
      .values({
        id: ids.implWorkspace,
        projectId: projectID,
        kind: "ticket",
        ticketId: ids.implTicket,
        changeId: ids.implChange,
        sourceBranch: implBranch,
        sourceRevision: implCommit.commitSha,
        createdBy: userID,
      })
      .onConflictDoNothing({ target: developmentWorkspace.id });

    await tx
      .insert(runtimeAttempt)
      .values({
        id: ids.implAttempt,
        projectId: projectID,
        changeId: ids.implChange,
        workspaceId: ids.implWorkspace,
        generation: 1,
        revision: mainHead.headSha,
        state: "stopped",
        parentConnectorTokenHash: sha256Hex(`starter-demo-token:${ids.implAttempt}`),
        createIntendedAt: new Date(),
        stopIntendedAt: new Date(),
        createdBy: userID,
      })
      .onConflictDoNothing({ target: runtimeAttempt.id });

    await tx
      .insert(changeCommitOperation)
      .values({
        id: ids.implCommitOp,
        changeId: ids.implChange,
        runtimeAttemptId: ids.implAttempt,
        sequence: 1,
        branchName: implBranch,
        expectedParentSha: mainHead.headSha,
        commitSha: implCommit.commitSha,
        observedRemoteSha: implCommit.commitSha,
        commitMessage: "WIP: scaffold display-name editor on home screen",
        idempotencyKey: `starter-demo-commit:${ids.implChange}:1`,
        state: "succeeded",
        source: "agent",
        createdBy: userID,
        completedAt: new Date(),
      })
      .onConflictDoNothing({ target: changeCommitOperation.idempotencyKey });

    await tx
      .insert(changeWriter)
      .values({
        changeId: ids.implChange,
        state: "unassigned",
      })
      .onConflictDoNothing({ target: changeWriter.changeId });

    await tx
      .insert(changeAgentSession)
      .values({
        changeId: ids.implChange,
        runtimeAttemptId: ids.implAttempt,
        state: "waiting",
        createdBy: userID,
      })
      .onConflictDoNothing({ target: changeAgentSession.changeId });

    await tx
      .insert(ticketConversation)
      .values({
        id: ids.implConversation,
        projectId: projectID,
        ticketId: ids.implTicket,
        mode: "plan",
        createdBy: userID,
      })
      .onConflictDoNothing({ target: ticketConversation.id });

    await tx
      .insert(conversationEntry)
      .values([
        {
          id: ids.implEntryUpdate,
          conversationId: ids.implConversation,
          ordinal: 1,
          kind: "agent-message",
          actor: "change-agent",
          mode: "build",
          body: "I scaffolded the display-name form on the Home view (`src/web.tsx`) and added the authenticated `updateDisplayName` server function (`src/server-functions/profile.ts`) on this ticket's branch.",
          visibility: "all",
          payload: {},
          citations: [],
          createdBy: userID,
        },
        {
          id: ids.implEntryQuestion,
          conversationId: ids.implConversation,
          ordinal: 2,
          kind: "question",
          actor: "change-agent",
          mode: "plan",
          body: "Before I wire database persistence and tests: if a signed-in user submits an empty or whitespace-only display name, should the form show an inline validation error or fall back to their email prefix?",
          visibility: "all",
          payload: {},
          citations: [],
          createdBy: userID,
        },
      ])
      .onConflictDoNothing({ target: conversationEntry.id });

    await tx
      .update(operation)
      .set({
        state: "ready",
        result: {
          reviewChangeId: ids.reviewChange,
          implementationChangeId: ids.implChange,
        },
        error: null,
        completedAt: expression`now()`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(operation.kind, STARTER_DEMO_OPERATION_KIND),
          eq(operation.scopeType, "project"),
          eq(operation.idempotencyKey, idempotencyKey),
        ),
      );
  });

  if (options.onReviewChangeReady) {
    await options.onReviewChangeReady(ids.reviewChange);
  }

  return { reviewChangeID: ids.reviewChange, implementationChangeID: ids.implChange };
}
