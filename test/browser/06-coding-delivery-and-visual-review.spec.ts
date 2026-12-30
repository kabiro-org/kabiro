import { createCanvas } from "@napi-rs/canvas";
import { expect } from "@playwright/test";
import { canonicalRequirementContent } from "#domain/requirement";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { test } from "../fixtures/browser-test";
import { approveTicketRequirement, mockForge } from "../fixtures/integration-helpers";
import { mockKabiroRpc } from "../fixtures/rpc";
import { createBrowserSession } from "./support/browser-seed";

function renderMockAppScreenshot(variant: "before" | "after" | "error"): Buffer {
  const c = createCanvas(1280, 720);
  const ctx = c.getContext("2d");
  // Subtle light app canvas
  ctx.fillStyle = "#f7f7f5";
  ctx.fillRect(0, 0, 1280, 720);
  // Top nav bar
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 1280, 64);
  ctx.fillStyle = "#e5e5e0";
  ctx.fillRect(0, 63, 1280, 1);
  ctx.fillStyle = "#18181b";
  ctx.font = "600 20px sans-serif";
  ctx.fillText("Acorn Store · Checkout", 48, 40);

  // Main card
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(260, 120, 760, 480);
  ctx.strokeStyle = "#e4e4e7";
  ctx.lineWidth = 2;
  ctx.strokeRect(260, 120, 760, 480);

  ctx.fillStyle = "#18181b";
  ctx.font = "600 26px sans-serif";
  ctx.fillText(
    variant === "after"
      ? "Order confirmed · Receipt #42"
      : variant === "error"
        ? "Checkout validation failed"
        : "Complete your purchase",
    308,
    184,
  );

  // Status banner
  if (variant === "after") {
    ctx.fillStyle = "#ecfdf5";
    ctx.fillRect(308, 214, 664, 68);
    ctx.strokeStyle = "#10b981";
    ctx.strokeRect(308, 214, 664, 68);
    ctx.fillStyle = "#065f46";
    ctx.font = "600 18px sans-serif";
    ctx.fillText("✓ Idempotent replay matched — original Receipt #42 returned ($48.00)", 330, 255);
  } else if (variant === "error") {
    ctx.fillStyle = "#fef2f2";
    ctx.fillRect(308, 214, 664, 68);
    ctx.strokeStyle = "#ef4444";
    ctx.strokeRect(308, 214, 664, 68);
    ctx.fillStyle = "#991b1b";
    ctx.font = "600 18px sans-serif";
    ctx.fillText("✕ 400 Bad Request — Idempotency-Key header is required", 330, 255);
  } else {
    ctx.fillStyle = "#f4f4f5";
    ctx.fillRect(308, 214, 664, 68);
    ctx.fillStyle = "#52525b";
    ctx.font = "500 17px sans-serif";
    ctx.fillText("Everyday Tote ($32.00) + Stoneware Mug ($16.00) · Total $48.00", 330, 255);
  }

  // Form fields / Receipt details
  ctx.fillStyle = "#fafafa";
  ctx.fillRect(308, 316, 664, 150);
  ctx.strokeStyle = "#e4e4e7";
  ctx.strokeRect(308, 316, 664, 150);
  ctx.fillStyle = "#3f3f46";
  ctx.font = "500 16px monospace";
  ctx.fillText(
    variant === "after"
      ? "Idempotency-Key: chk_9f31a8c2  →  status: 200 (replayed)"
      : variant === "error"
        ? "Idempotency-Key: <missing>     →  status: 400"
        : "Idempotency-Key: chk_9f31a8c2  →  ready to submit",
    330,
    364,
  );
  ctx.fillStyle = "#71717a";
  ctx.font = "400 16px sans-serif";
  ctx.fillText(
    variant === "after"
      ? "Card charged once (Visa •••• 4242). Safe to refresh or retry."
      : "Submitting twice with the same key will return the original receipt.",
    330,
    414,
  );

  // Action button
  ctx.fillStyle = variant === "after" ? "#059669" : variant === "error" ? "#dc2626" : "#18181b";
  ctx.fillRect(308, 504, 240, 48);
  ctx.fillStyle = "#ffffff";
  ctx.font = "600 16px sans-serif";
  ctx.fillText(
    variant === "after"
      ? "View Receipt #42"
      : variant === "error"
        ? "Retry with Key"
        : "Pay $48.00",
    356,
    534,
  );
  return c.toBuffer("image/jpeg", 85);
}

const SHOT_BEFORE = renderMockAppScreenshot("before");
const SHOT_AFTER = renderMockAppScreenshot("after");
const SHOT_ERROR = renderMockAppScreenshot("error");

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;
let checks: ReturnType<typeof createDeliveryController> | undefined;

test.beforeEach(async ({ page }) => {
  session = await createBrowserSession(page, {
    projectDefaults: {
      repositoryUrl: "https://forge.invalid/owned/coding-review.git",
      desktopBackgroundKey: "the-harvesters",
    },
  });
});

test.afterEach(async ({ page }) => {
  await checks?.close();
  await session?.dispose(page);
});

test("Coding ticket opens Evidence Deck horizontal gallery, Safety Proof, Run Receipt, Split-Button Decision CTA, and lazy Code Review", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Checkout Delivery Proof",
    slugPrefix: "checkout-review",
    membership: { role: "developer", manageProject: true },
  });

  const ticketID = crypto.randomUUID();
  const changeID = ticketID;
  const verificationID = crypto.randomUUID();
  const reviewID = crypto.randomUUID();
  const beforeMediaID = crypto.randomUUID();
  const afterMediaID = crypto.randomUUID();
  const errMediaID = crypto.randomUUID();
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
  );
  await sql`
    UPDATE kabiro.ticket SET
      branch_name = ${`kabiro/change-${changeID.replace(/-/g, "").slice(0, 12)}`},
      base_sha = ${baseSha},
      head_sha = ${headSha},
      pr_number = 7
    WHERE id = ${ticketID}`;
  await sql`
    INSERT INTO kabiro.usage_operation (
      id, project_id, ticket_id, user_id, purpose, provider, model,
      input_tokens, output_tokens, cache_read_tokens, duration_ms
    ) VALUES (
      ${`turn:${crypto.randomUUID()}`}, ${projectID}, ${ticketID}, ${session.userID},
      'coding', 'anthropic', 'claude-sonnet-4-5', 100000, 10000, 80000, 192000
    )`;
  await sql`
    INSERT INTO kabiro.verification (
      id, ticket_id, commit_sha, created_by, completed_at,
      review_id, review_state, review_result, review_scenarios
    ) VALUES (
      ${verificationID}, ${ticketID}, ${headSha},
      ${session.userID}, now(),
      ${reviewID}, 'passed',
      ${JSON.stringify({
        verdict: "passed",
        delivery: "ordinary",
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
        safetyProof: {
          fact: "Duplicate checkout requests never charge a customer twice.",
          level: 4,
          proof:
            "Verified by replaying a checkout request twice in the test suite and confirming only one payment was processed.",
          risks: [
            {
              title: "Very long request keys could use extra memory",
              path: "src/checkout.ts",
              line: 11,
              likelihood: "low",
              impact: "medium",
              detail: "Keys are stored as-is in memory; capping their length is a nice follow-up.",
            },
          ],
          cleared: ["Login and checkout permissions are unchanged"],
        },
      })}::text::jsonb,
      ${JSON.stringify([
        {
          id: "checkout-replay",
          title: "Replay checkout with same idempotency key",
          category: "normal",
          observationKind: "app",
          startedAt: "2026-12-21T10:00:01Z",
          beforeMediaId: beforeMediaID,
          afterMediaId: afterMediaID,
          page: "/checkout",
          status: "passed",
          expected: "Returns original receipt without charging twice.",
          observed: "Receipt #42 returned on replay.",
        },
        {
          id: "missing-key-error",
          title: "Reject missing idempotency key",
          category: "error",
          observationKind: "app",
          startedAt: "2026-12-21T10:00:07Z",
          afterMediaId: errMediaID,
          page: "/checkout",
          status: "passed",
          expected: "Shows 400 validation error.",
          observed: "Validation banner shown.",
        },
      ])}::text::jsonb
    )`;
  for (const [mid, scenarioId, phase, buf] of [
    [beforeMediaID, "checkout-replay", "before", SHOT_BEFORE],
    [afterMediaID, "checkout-replay", "after", SHOT_AFTER],
    [errMediaID, "missing-key-error", "after", SHOT_ERROR],
  ] as const) {
    await sql`
      INSERT INTO kabiro.review_media (
        id, ticket_id, review_id, kind, state, commit_sha, byte_length, source_context
      ) VALUES (
        ${mid}, ${ticketID}, ${reviewID}, 'still', 'complete', ${headSha}, ${buf.length},
        ${JSON.stringify({ source: "scenario", scenarioId, phase, page: "/checkout", mediaType: "image/jpeg" })}::text::jsonb
      )`;
  }

  let diffRequests = 0;
  checks = createDeliveryController(
    session.database,
    {
      startVerification: async () => null,
      pause: async () => null,
      stop: async () => null,
    },
    { prompt: async () => {} },
    async () => {},
    {
      owner: "owned",
      client: mockForge({
        getPullRequest: async () => ({
          number: 7,
          headSha,
          url: "https://forge.invalid/owned/repo/pulls/7",
          merged: false,
        }),
        listActionRuns: async () => [
          {
            id: 3,
            commitSha: headSha,
            url: "https://forge.invalid/actions/runs/3",
            workflowID: "kabiro-verification.yml",
            event: "pull_request",
            status: "success",
          },
        ],
        readVerificationEvidence: async () => ({
          receipt: {
            status: "success",
            complete: true,
            jobs: [
              {
                id: 3,
                name: "lint & typecheck",
                status: "success",
                steps: [
                  { number: 0, name: "Biome lint", status: "success" },
                  { number: 1, name: "TypeScript check", status: "success" },
                ],
              },
              {
                id: 4,
                name: "checkout tests",
                status: "success",
                steps: [
                  { number: 0, name: "Set up job", status: "success" },
                  { number: 1, name: "Run checkout tests", status: "success" },
                ],
              },
            ],
          },
          diagnosis: null,
        }),
      }),
    },
  );
  const delivery = checks;
  await mockKabiroRpc(page, {
    delivery: {
      view: (_userID, id) => delivery.view(session.userID, id),
      diff: async () => {
        diffRequests++;
        return {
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
        };
      },
    },
  });

  const mediaById = new Map<string, Buffer>([
    [beforeMediaID, SHOT_BEFORE],
    [afterMediaID, SHOT_AFTER],
    [errMediaID, SHOT_ERROR],
  ]);
  await page.route(/\/api\/changes\/[^/]+\/review\/media\/([^/?]+)/, async (route) => {
    const match = /\/review\/media\/([^/?]+)/.exec(route.request().url());
    const body = (match?.[1] ? mediaById.get(match[1]) : undefined) ?? SHOT_AFTER;
    await route.fulfill({
      status: 200,
      contentType: "image/jpeg",
      headers: { "Content-Length": String(body.length) },
      body,
    });
  });

  await page.goto(`/projects/${projectID}/tickets/${ticketID}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("tab", { name: "Review" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Code" })).toBeVisible();

  // Verify Code diff is NOT fetched eagerly while reviewing the Evidence Deck.
  expect(diffRequests).toBe(0);

  // 1. Minimalist Run Receipt & plain-language Safety verdict visible right away.
  await expect(page.locator(".ticket-run-receipt")).toContainText("~$0.23 · 3m 12s");
  await expect(page.getByRole("button", { name: "Safe to merge · 1 note" })).toBeVisible();

  // 2. Evidence Deck: clean Outcome Screenshot + Show before toggle + Gallery arrows + 1-line outcome for passed.
  const reviewPanel = page.getByRole("region", { name: "Visual review" });
  await expect(reviewPanel).toBeVisible();
  await expect(reviewPanel.getByText("Receipt #42 returned on replay.")).toBeVisible();
  await expect(reviewPanel.getByRole("button", { name: "Show before", exact: true })).toBeVisible();
  await expect(
    reviewPanel.getByRole("button", { name: "Next scenario", exact: true }),
  ).toBeVisible();
  await expect(reviewPanel.getByRole("textbox", { name: "Review comment" })).toHaveCount(0);
  await expect(page.getByPlaceholder("Ask about this change…")).toBeVisible();

  // Toggle Show before -> Show after cleanly.
  await reviewPanel.getByRole("button", { name: "Show before", exact: true }).click();
  await expect(reviewPanel.getByRole("button", { name: "Show after", exact: true })).toBeVisible();
  await reviewPanel.getByRole("button", { name: "Show after", exact: true }).click();

  // Open each UI-SDK Popover (Checks, Criteria, Safety) without shifting the screenshot vertically.
  await page.getByRole("button", { name: /2 CI checks passed/ }).click();
  await expect(page.getByText("lint & typecheck")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /1\/1 criteria verified/ }).click();
  await expect(page.getByText("Spec →")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Safe to merge · 1 note" }).click();
  await expect(
    page.getByText("Duplicate checkout requests never charge a customer twice."),
  ).toBeVisible();
  await expect(page.getByText("Very long request keys could use extra memory")).toBeVisible();
  await expect(page.getByText("Login and checkout permissions are unchanged")).toBeVisible();
  await page.keyboard.press("Escape");

  // Step via Gallery Next arrow to scenario 2 (single outcome screenshot — no Show before button).
  await reviewPanel.getByRole("button", { name: "Next scenario", exact: true }).click();
  await expect(reviewPanel.getByText("Validation banner shown.")).toBeVisible();
  await expect(reviewPanel.getByRole("button", { name: "Show before", exact: true })).toHaveCount(
    0,
  );

  // Pin a comment directly on the evidence screenshot (homogenized 2-row Kabiro composer).
  await reviewPanel.getByRole("button", { name: /^Comment/ }).click();
  const markOverlay = reviewPanel.getByRole("button", {
    name: "Choose a point on the evidence screenshot",
  });
  await expect(markOverlay).toBeVisible();
  await markOverlay.click({ position: { x: 240, y: 120 } });
  const floatingComposer = reviewPanel.locator(".review-composer-placement.is-floating");
  await expect(floatingComposer).toBeVisible();
  await floatingComposer
    .getByRole("textbox")
    .fill("Make the 400 banner text shorter so it fits cleanly on one line.");
  await floatingComposer.getByRole("button", { name: "Post comment", exact: true }).click();
  await expect(floatingComposer).toHaveCount(0);
  await expect(
    reviewPanel.getByText("Make the 400 banner text shorter so it fits cleanly on one line."),
  ).toBeVisible();

  // Add 2 replies to verify 100% pure SVG thread tree + inline edit & delete.
  await reviewPanel.getByRole("button", { name: "Reply", exact: true }).click();
  await reviewPanel
    .locator(".review-feedback textarea")
    .fill("Good catch — let's keep it to one line with just the missing header name.");
  await reviewPanel.locator(".review-feedback button[type='submit']").click();
  await expect(reviewPanel.getByText("Good catch — let's keep it to one line")).toBeVisible();
  await reviewPanel.getByRole("button", { name: "Reply", exact: true }).click();
  await reviewPanel
    .locator(".review-feedback textarea")
    .fill("Agreed, also omit the raw HTTP status code from the user banner.");
  await reviewPanel.locator(".review-feedback button[type='submit']").click();
  await expect(reviewPanel.getByText("Agreed, also omit the raw HTTP status code")).toBeVisible();

  const feedbackThread = reviewPanel.locator(".review-feedback").first();
  await feedbackThread.scrollIntoViewIfNeeded();

  // Inline edit the root comment with the full attachment-capable composer, then delete a reply.
  await feedbackThread.hover();
  await feedbackThread.locator("header").getByRole("button", { name: "Edit", exact: true }).click();
  const editTextarea = feedbackThread.locator("textarea").first();
  await expect(editTextarea).toBeVisible();
  await editTextarea.fill("Shorten the 400 banner to one crisp line without the raw status code.");
  await feedbackThread.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    feedbackThread.getByText(
      "Shorten the 400 banner to one crisp line without the raw status code.",
    ),
  ).toBeVisible();

  const secondReply = feedbackThread.locator(".group\\/reply").nth(1);
  await secondReply.hover();
  await secondReply.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(reviewPanel.getByText("Agreed, also omit the raw HTTP status code")).toHaveCount(0);

  // Split-Button appears in WindowChromeBar with Fix & auto-deliver option.
  const moreBtn = page.getByRole("button", { name: "More change request options" });
  await expect(moreBtn).toBeVisible();
  await moreBtn.click();
  await expect(page.getByRole("menuitem", { name: /Fix & auto-deliver/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // 3. Code Review: lazy diff loads on first Code tab click + inline comment + Checks/Safety drawer.
  await page.getByRole("tab", { name: "Code" }).click();
  const codePanel = page.getByRole("region", { name: "Code changes" });
  await expect(codePanel).toBeVisible();
  await expect(codePanel.getByText("chargeCardOnce(key, body);")).toBeVisible();
  expect(diffRequests).toBeGreaterThanOrEqual(1);
  await expect(codePanel.getByText("Consider bounding header length")).toBeVisible();

  await codePanel.getByRole("button", { name: /^A checkout\.test\.ts/ }).click();
  await expect(codePanel.getByText("replays return original receipt")).toBeVisible();
  const lineBtn = codePanel.getByRole("button", { name: "Comment on line 11", exact: true });
  await lineBtn.click({ force: true });
  const inlineInput = codePanel.locator("textarea").first();
  await inlineInput.fill("Cap key length at 128 chars.");
  await codePanel.getByRole("button", { name: "Post comment", exact: true }).click();
  await expect(codePanel.getByText("Cap key length at 128 chars.")).toBeVisible();

  await codePanel.getByRole("button", { name: /2 CI checks passed|CI passed/ }).click();
  const checksDrawer = page.getByRole("complementary", { name: "CI checks and verification" });
  await expect(checksDrawer).toBeVisible();
  await expect(checksDrawer.getByText("lint & typecheck", { exact: true })).toBeVisible();
  await checksDrawer.getByRole("button", { name: "Safety", exact: true }).click();
  await expect(
    checksDrawer.getByText("Very long request keys could use extra memory"),
  ).toBeVisible();
  await codePanel.getByRole("button", { name: "1/1 criteria verified" }).click();
  await expect(
    checksDrawer.getByText("Duplicate checkout requests return the original receipt."),
  ).toBeVisible();
});

test("Board renders Merge Queue position, Blast Radius, Scope Overlap pills, Dequeue action, and Epic Run waves", async ({
  page,
}) => {
  const { projectId: projectID, projectSlug } = await session.addProject({
    name: "Parallel Factory",
    slugPrefix: "parallel-factory",
    membership: { role: "developer", manageProject: true },
  });
  const sql = session.database.client;
  const baseSha = "1".repeat(40);
  const shaA = "2".repeat(40);
  const shaB = "3".repeat(40);
  const epicID = crypto.randomUUID();
  const [ticketA, ticketB, wave1Ticket, wave2Ticket] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];

  // Seed 2 queued Changes with overlapping files & high blast radius on B.
  for (const [id, title, head, prNum, queuedOffsetSec, blast, files] of [
    [ticketA, "Primary checkout merge", shaA, 11, 20, "low", ["src/checkout.ts", "src/a.ts"]],
    [ticketB, "Billing auth migration", shaB, 12, 10, "high", ["src/checkout.ts", "src/auth.ts"]],
  ] as const) {
    await sql`
      INSERT INTO kabiro.ticket (
        id, project_id, title, description, state, created_by,
        branch_name, base_sha, head_sha, pr_number,
        delivery_approval, delivery_queued_at
      ) VALUES (
        ${id}, ${projectID}, ${title}, 'Verified delivery candidate.', 'in-progress', ${session.userID},
        ${`kabiro/change-${id.slice(0, 8)}`}, ${baseSha}, ${head}, ${prNum},
        ${JSON.stringify({
          commitSha: head,
          baseSha,
          approvedBy: session.userID,
          approvedAt: new Date().toISOString(),
        })}::text::jsonb,
        now() - (${queuedOffsetSec}::int * interval '1 second')
      )`;
    await sql`
      INSERT INTO kabiro.verification (
        id, ticket_id, commit_sha, created_by, completed_at,
        review_id, review_state, review_result, changed_files, blast_radius
      ) VALUES (
        ${crypto.randomUUID()}, ${id}, ${head}, ${session.userID}, now(),
        ${crypto.randomUUID()}, 'passed',
        ${JSON.stringify({
          verdict: "passed",
          blastRadius: blast,
          summary: "All checks passed.",
          ui: "not-applicable",
          criteria: [{ criterion: 1, status: "passed", evidence: "Verified" }],
          findings: [],
        })}::text::jsonb,
        ${JSON.stringify(files)}::text::jsonb,
        ${blast}
      )`;
  }

  // Seed an Epic with Wave 1 -> Wave 2 dependency.
  await sql`
    INSERT INTO kabiro.epic (id, project_id, title, description, created_by)
    VALUES (${epicID}, ${projectID}, 'Checkout Wave Sprint', 'Multi-wave epic execution.', ${session.userID})`;
  await sql`
    INSERT INTO kabiro.ticket (id, project_id, epic_id, title, description, state, created_by)
    VALUES
      (${wave1Ticket}, ${projectID}, ${epicID}, 'API schema foundation', 'Add checkout receipt columns and typed validation rules for downstream consumers.', 'ready', ${session.userID}),
      (${wave2Ticket}, ${projectID}, ${epicID}, 'Checkout receipt UI', 'Render saved receipt summary and download button once API schema lands.', 'ready', ${session.userID})`;
  await sql`
    INSERT INTO kabiro.ticket_dependency (project_id, ticket_id, prerequisite_id, created_by)
    VALUES (${projectID}, ${wave2Ticket}, ${wave1Ticket}, ${session.userID})`;

  const epicRunCalls: Array<{ epicId: string; action: string }> = [];
  await mockKabiroRpc(page, {
    delivery: {
      dequeueView: async (_userID, id) => {
        await sql`UPDATE kabiro.ticket SET delivery_approval = NULL, delivery_queued_at = NULL WHERE id = ${id}`;
        return { openReviewThreads: 0, verificationState: "succeeded", reviewState: "passed" };
      },
    },
    epicRun: {
      setEpicRun: async (_userID, input) => {
        epicRunCalls.push({ epicId: input.epicId, action: input.action });
        const next = input.action === "start" ? "running" : "paused";
        await sql`UPDATE kabiro.epic SET run_state = ${next} WHERE id = ${input.epicId}`;
        return { epicId: input.epicId, runState: next };
      },
    },
  });

  await page.goto(`/projects/${projectSlug}`);
  await expect(page.getByText("Billing auth migration")).toBeVisible();
  await expect(page.getByText("Queue #2")).toBeVisible();
  await expect(page.getByText("High blast")).toBeVisible();
  await expect(page.getByText("Overlap · 1").first()).toBeVisible();
  const cardMetaOverflow = await page
    .locator(".ticket-card")
    .filter({ hasText: "Billing auth migration" })
    .evaluate((el) => {
      const meta = el.querySelector(".ticket-card-meta, .flex.min-w-0.flex-nowrap");
      return meta ? meta.scrollWidth - meta.clientWidth : 0;
    });
  expect(cardMetaOverflow).toBeLessThanOrEqual(2);

  // Open the Epic dialog, verify Wave 1 & Wave 2 sections, and toggle Start / Pause Epic optimistically.
  await page
    .getByRole("button", { name: /Checkout Wave Sprint/i })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Wave 1")).toBeVisible();
  await expect(dialog.getByText("Wave 2")).toBeVisible();

  await dialog.getByRole("button", { name: "Start Epic", exact: true }).click();
  await expect(dialog.getByText("Running")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Pause Epic", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Pause Epic", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Start Epic", exact: true })).toBeVisible();
  expect(epicRunCalls).toEqual([
    { epicId: epicID, action: "start" },
    { epicId: epicID, action: "pause" },
  ]);
});
