import { expect } from "@playwright/test";
import { canonicalRequirementContent } from "#domain/requirement";
import type { VisualReview } from "#domain/review";
import { test } from "../fixtures/browser-test";
import { approveTicketRequirement } from "../fixtures/integration-helpers";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import { createBrowserSession, mockUnavailableWorkspaceRuntime } from "./support/browser-seed";
import { SAMPLE_QA_WEBM } from "./support/qa-sample-webm";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;

test.beforeEach(async ({ page }) => {
  await mockUnavailableWorkspaceRuntime(page, "Compute is outside this UI fixture.");
  session = await createBrowserSession(page, {
    projectDefaults: {
      repositoryUrl: "https://example.invalid/coding-review.git",
      desktopBackgroundKey: "the-harvesters",
    },
  });
});

test.afterEach(async ({ page }) => {
  await session?.dispose(page);
});

test("Coding ticket opens Code Review diff with inline comments & Checks drawer, and Visual Review with Cinematic Auto-Zoom Camera controls", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Checkout Delivery Proof",
    slugPrefix: "checkout-review",
    membership: { role: "developer", manageProject: true },
  });

  const ticketID = crypto.randomUUID();
  const reqRevID = crypto.randomUUID();
  const changeID = crypto.randomUUID();
  const verificationID = crypto.randomUUID();
  const reviewID = crypto.randomUUID();
  const baseSha = "1".repeat(40);
  const headSha = "2".repeat(40);
  const sql = session.database.client;

  await sql`
    INSERT INTO kabiro.ticket (id, project_id, title, description, state, created_by)
    VALUES (${ticketID}, ${projectID}, 'Prevent duplicate checkout charges', 'Add idempotency key validation.', 'ready', ${session.userID})`;
  await approveTicketRequirement(
    sql,
    ticketID,
    session.userID,
    canonicalRequirementContent({
      summary: "Validate idempotency key on checkout POST.",
      acceptanceCriteria: ["Duplicate checkout requests return the original receipt."],
      nonGoals: ["No billing provider migration."],
    }),
    1,
    reqRevID,
  );
  await sql`
    INSERT INTO kabiro.change (
      id, project_id, ticket_id, state, branch_name, base_sha, head_sha, submitted_commit_sha,
      session_state, session_updated_at, approved_requirement_revision_id, created_by, meta
    ) VALUES (
      ${changeID}, ${projectID}, ${ticketID}, 'active', ${`kabiro/change-${changeID.replace(/-/g, "").slice(0, 12)}`}, ${baseSha}, ${headSha}, ${headSha},
      'committed', now(), ${reqRevID}, ${session.userID},
      ${JSON.stringify({ pullRequest: { number: 7, url: "https://forge.invalid/owned/repo/pulls/7", state: "open" } })}::text::jsonb
    )`;
  await sql`
    INSERT INTO kabiro.verification (id, change_id, commit_sha, pull_request_number, state, summary, created_by, completed_at)
    VALUES (${verificationID}, ${changeID}, ${headSha}, 7, 'succeeded', 'All 18 checks passed.', ${session.userID}, now())`;
  await sql`
    INSERT INTO kabiro.candidate_review (id, verification_id, ordinal, change_id, commit_sha, base_sha, state, result, created_by, completed_at)
    VALUES (
      ${reviewID}, ${verificationID}, 1, ${changeID}, ${headSha}, ${baseSha}, 'passed',
      ${JSON.stringify({
        verdict: "passed",
        summary: "Idempotency check verified across unit and UI checkout flows.",
        ui: "checked",
        criteria: [
          {
            criterion: 1,
            status: "passed",
            evidence: "Replaying POST /checkout returned the saved receipt ID.",
          },
        ],
        findings: [
          {
            severity: "advisory",
            title: "Consider bounding header length",
            explanation: "Long idempotency keys should be capped at 128 chars.",
            path: "src/checkout.ts",
            line: 11,
            reproduction: "Send a 512-byte Idempotency-Key header.",
          },
        ],
      })}::text::jsonb,
      ${session.userID}, now()
    )`;

  const feedbackList: VisualReview["feedback"] = [];
  const reviewState: VisualReview = {
    feedback: feedbackList,
    readOnly: false,
    currentCommitSha: headSha,
    canSendCorrections: true,
    recordingCurrent: true,
    recording: {
      id: crypto.randomUUID(),
      state: "complete",
      format: "video",
      commitSha: headSha,
      durationMs: 12_000,
      reason: null,
    },
    scenarios: [
      {
        id: "checkout-replay",
        title: "Replay checkout with same idempotency key",
        category: "normal",
        observationKind: "app",
        startedMs: 1_500,
        endedMs: 6_500,
        status: "passed",
        expected: "Returns original receipt without charging twice.",
        observed: "Receipt #42 returned on replay.",
        hasRecordingPosition: true,
      },
      {
        id: "missing-key-error",
        title: "Reject missing idempotency key",
        category: "error",
        observationKind: "app",
        startedMs: 7_000,
        endedMs: 11_000,
        status: "passed",
        expected: "Shows 400 validation error.",
        observed: "Validation banner shown.",
        hasRecordingPosition: true,
      },
    ],
    cues: [
      {
        tMs: 2_000,
        kind: "click",
        label: "Submit checkout",
        region: { x: 0.45, y: 0.55, width: 0.14, height: 0.06 },
      },
      {
        tMs: 8_000,
        kind: "diff",
        label: "Validation alert",
        region: { x: 0.3, y: 0.35, width: 0.4, height: 0.1 },
      },
    ],
  };

  const postedComments: string[] = [];
  await mockKabiroFunctions(page, {
    delivery: {
      diff: async () => ({
        baseBranch: "main",
        headBranch: `kabiro/change-${changeID.replace(/-/g, "").slice(0, 12)}`,
        headSha,
        pullRequestNumber: 7,
        pullRequestUrl: "https://forge.invalid/owned/repo/pulls/7",
        totalAdditions: 5,
        totalDeletions: 1,
        truncated: false,
        files: [
          {
            filename: "src/checkout.ts",
            status: "modified" as const,
            additions: 3,
            deletions: 1,
            changes: 4,
            truncated: false,
            patch: [
              "@@ -9,4 +9,6 @@ export async function submitCheckout(req: Request) {",
              "   const body = await req.json();",
              "-  return chargeCard(body);",
              "+  const key = req.headers.get('idempotency-key')?.trim();",
              "+  if (!key) return Response.json({ error: 'Key required' }, { status: 400 });",
              "+  return chargeCardOnce(key, body);",
              " }",
            ].join("\n"),
          },
          {
            filename: "src/checkout.test.ts",
            status: "added" as const,
            additions: 2,
            deletions: 0,
            changes: 2,
            truncated: false,
            patch: [
              "@@ -0,0 +1,2 @@",
              "+test('replays return original receipt', () => expect(true).toBe(true));",
              "+test('rejects empty key', () => expect(400).toBe(400));",
            ].join("\n"),
          },
        ],
      }),
    },
    review: {
      get: async () => structuredClone(reviewState),
      create: async (_cid, _actor, input) => {
        const body =
          typeof input === "object" && input && "body" in input ? String(input.body) : "";
        postedComments.push(body);
        const feedbackId = crypto.randomUUID();
        const created: VisualReview["feedback"][number] = {
          id: feedbackId,
          kind: "comment",
          state: "open",
          version: 1,
          authorId: session.userID,
          author: "QA Reviewer",
          commitSha: headSha,
          annotation: null,
          createdAt: new Date().toISOString(),
          messages: [
            {
              id: crypto.randomUUID(),
              author: "QA Reviewer",
              body,
              createdAt: new Date().toISOString(),
            },
          ],
        };
        feedbackList.push(created);
        return { feedbackId };
      },
      update: async () => {
        const first = feedbackList[0];
        if (!first) throw new Error("No feedback item to update");
        return { feedbackId: first.id };
      },
      send: async () => ({ turnId: crypto.randomUUID() }),
    },
  });

  await page.route(/\/api\/changes\/[^/]+\/review\/media\/[^/]+/, async (route) => {
    const range = route.request().headers()["range"];
    const total = SAMPLE_QA_WEBM.length;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m?.[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      const chunk = SAMPLE_QA_WEBM.subarray(start, end + 1);
      await route.fulfill({
        status: 206,
        contentType: "video/webm",
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Content-Length": String(chunk.length),
        },
        body: chunk,
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "video/webm",
      headers: { "Accept-Ranges": "bytes", "Content-Length": String(total) },
      body: SAMPLE_QA_WEBM,
    });
  });

  await page.goto(`/projects/${projectID}/tickets/${ticketID}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("tab", { name: "Review" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Code" })).toBeVisible();

  // 1. Visual Review + Cinematic Auto-Zoom Camera controls + Scenario Chapters + General Feedback.
  const reviewPanel = page.getByRole("region", { name: "Visual review" });
  await expect(reviewPanel).toBeVisible();
  await expect(
    reviewPanel.getByRole("button", { name: /Replay checkout with same idempotency key/ }),
  ).toBeVisible();
  await expect(
    reviewPanel.getByRole("button", { name: /Reject missing idempotency key/ }),
  ).toBeVisible();

  // Toggle Cinematic Auto-Zoom Camera Focus <-> Full mode and cycle playback speed.
  const focusBtn = reviewPanel.getByRole("button", { name: "Toggle focus camera zoom" });
  await expect(focusBtn).toBeEnabled();
  await expect(focusBtn).toHaveAttribute("aria-pressed", "true");
  await focusBtn.click();
  await expect(focusBtn).toHaveAttribute("aria-pressed", "false");
  await expect(focusBtn).toHaveText("Full");
  await focusBtn.click();
  await expect(focusBtn).toHaveAttribute("aria-pressed", "true");
  await expect(focusBtn).toHaveText("Focus");

  const speedBtn = reviewPanel.getByRole("button", { name: /Playback speed/i });
  await expect(speedBtn).toBeEnabled();
  await speedBtn.click();
  await expect(speedBtn).toHaveAttribute("aria-label", /1\.25|1\.5/);

  // Post general review feedback and verify it renders in the review thread list.
  const generalInput = reviewPanel.getByRole("textbox", { name: "Review comment" });
  await generalInput.fill("Looks great — focus zoom cleanly highlighted the validation alert.");
  await reviewPanel.getByRole("button", { name: "Post comment", exact: true }).click();
  await expect(
    reviewPanel.getByText("Looks great — focus zoom cleanly highlighted the validation alert."),
  ).toBeVisible();

  // 2. Code Review: verify core file auto-expanded, test file expandable, inline comment & Checks drawer.
  await page.getByRole("tab", { name: "Code" }).click();
  const codePanel = page.getByRole("region", { name: "Code changes" });
  await expect(codePanel).toBeVisible();
  await expect(codePanel.getByText("chargeCardOnce(key, body);")).toBeVisible();
  await expect(codePanel.getByText("Consider bounding header length")).toBeVisible();

  // Expand the test file and post an inline comment on src/checkout.ts line 11.
  await codePanel.getByRole("button", { name: /^A checkout\.test\.ts/ }).click();
  await expect(codePanel.getByText("replays return original receipt")).toBeVisible();
  const lineBtn = codePanel.getByRole("button", { name: "Comment on line 11", exact: true });
  await lineBtn.click({ force: true });
  const inlineInput = codePanel.locator("textarea").first();
  await inlineInput.fill("Cap key length at 128 chars.");
  await codePanel.getByRole("button", { name: "Post comment", exact: true }).click();
  await expect.poll(() => postedComments.some((c) => c.includes("Cap key length"))).toBe(true);
  // Test file must stay expanded after posting comment (no SSE reset regression).
  await expect(codePanel.getByText("replays return original receipt")).toBeVisible();

  // Open Checks drawer and verify verification details and verified criteria.
  await codePanel.getByRole("button", { name: "CI passed" }).click();
  const checksDrawer = page.getByRole("complementary", { name: "CI checks and verification" });
  await expect(checksDrawer).toBeVisible();
  await expect(checksDrawer.getByText("All 18 checks passed.")).toBeVisible();
  await codePanel.getByRole("button", { name: "1/1 criteria verified" }).click();
  await expect(
    checksDrawer.getByText("Duplicate checkout requests return the original receipt."),
  ).toBeVisible();
  await checksDrawer.getByRole("button", { name: "Evidence" }).click();
  await expect(
    checksDrawer.getByText("Replaying POST /checkout returned the saved receipt ID."),
  ).toBeVisible();
});
