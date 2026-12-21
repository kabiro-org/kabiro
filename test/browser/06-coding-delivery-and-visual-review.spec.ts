import { expect } from "@playwright/test";
import { canonicalRequirementContent } from "#domain/requirement";
import { test } from "../fixtures/browser-test";
import { approveTicketRequirement } from "../fixtures/integration-helpers";
import { mockKabiroRpc } from "../fixtures/rpc";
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

test("Coding ticket opens Code Review diff with inline comments & Checks drawer, and Visual Review playback with Scenario Chapters", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Checkout Delivery Proof",
    slugPrefix: "checkout-review",
    membership: { role: "developer", manageProject: true },
  });

  const ticketID = crypto.randomUUID();
  const reqRevID = crypto.randomUUID();
  const changeID = ticketID;
  const verificationID = crypto.randomUUID();
  const reviewID = crypto.randomUUID();
  const recordingID = crypto.randomUUID();
  const browserSessionID = crypto.randomUUID();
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
    UPDATE kabiro.ticket SET
      branch_name = ${`kabiro/change-${changeID.replace(/-/g, "").slice(0, 12)}`},
      base_sha = ${baseSha},
      head_sha = ${headSha},
      delivery_state = 'ready',
      pr_number = 7,
      pr_url = 'https://forge.invalid/owned/repo/pulls/7'
    WHERE id = ${ticketID}`;
  await sql`
    INSERT INTO kabiro.verification (
      id, ticket_id, commit_sha, pr_number, state, summary, diagnosis, created_by, completed_at,
      review_id, review_state, review_result, review_scenarios
    ) VALUES (
      ${verificationID}, ${ticketID}, ${headSha}, 7, 'succeeded', 'All 18 checks passed.',
      ${JSON.stringify({
        receipt: {
          jobs: [
            {
              id: 3,
              name: "verify",
              status: "success",
              steps: [
                { number: 0, name: "Set up job", status: "success" },
                { number: 1, name: "Run checkout checks", status: "success" },
              ],
            },
          ],
        },
      })}::text::jsonb,
      ${session.userID}, now(),
      ${reviewID}, 'passed',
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
      ${JSON.stringify([
        {
          id: "checkout-replay",
          title: "Replay checkout with same idempotency key",
          category: "normal",
          observationKind: "app",
          startedAt: "2026-12-21T10:00:01Z",
          mediaStartedMs: 1_500,
          mediaSessionId: browserSessionID,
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
          mediaStartedMs: 7_000,
          mediaSessionId: browserSessionID,
          status: "passed",
          expected: "Shows 400 validation error.",
          observed: "Validation banner shown.",
        },
        {
          id: "keyboard-submit",
          title: "Keyboard submit keeps button focus intact",
          category: "boundary",
          observationKind: "app",
          startedAt: "2026-12-21T10:00:09Z",
          mediaStartedMs: 9_000,
          mediaSessionId: browserSessionID,
          status: "passed",
          expected: "Enter submits without losing focus.",
          observed: "Focus remained on submit button.",
        },
        {
          id: "reload-receipt",
          title: "Reload preserves saved checkout receipt",
          category: "normal",
          observationKind: "app",
          startedAt: "2026-12-21T10:00:10Z",
          mediaStartedMs: 10_000,
          mediaSessionId: browserSessionID,
          status: "passed",
          expected: "Reload shows persisted receipt.",
          observed: "Receipt #42 stayed visible.",
        },
      ])}::text::jsonb
    )`;
  await sql`
    INSERT INTO kabiro.review_media (
      id, ticket_id, review_id, browser_session_id, kind, state,
      commit_sha, duration_ms, source_context
    ) VALUES (
      ${recordingID}, ${ticketID}, ${reviewID}, ${browserSessionID},
      'recording', 'complete', ${headSha}, 12000,
      ${JSON.stringify({
        cues: [
          {
            tMs: 2_000,
            kind: "click",
            label: "Submit checkout",
            region: { x: 0.45, y: 0.55, width: 0.14, height: 0.06 },
          },
          {
            tMs: 8_000,
            kind: "fill",
            label: "Idempotency key",
            region: { x: 0.3, y: 0.35, width: 0.4, height: 0.1 },
          },
        ],
      })}::text::jsonb
    )`;

  await mockKabiroRpc(page, {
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
  });

  await page.route(/\/api\/changes\/[^/]+\/review\/stills$/, async (route) => {
    const stillID = crypto.randomUUID();
    const rawBody = route.request().postData() ?? "";
    const ctxMatch = /name="context"\r?\n\r?\n([^\r\n]+)/.exec(rawBody);
    const parsedCtx = ctxMatch?.[1]
      ? (JSON.parse(ctxMatch[1]) as Record<string, unknown>)
      : { source: "recording", recordingId: recordingID, timestampMs: 2000, page: "/checkout" };
    await sql`
      INSERT INTO kabiro.review_media (
        id, ticket_id, review_id, kind, state, commit_sha, source_context, created_by
      ) VALUES (
        ${stillID}, ${ticketID}, ${reviewID}, 'still', 'complete', ${headSha},
        ${JSON.stringify({ ...parsedCtx, recordingId: recordingID, page: "/checkout" })}::text::jsonb,
        ${session.userID}
      )`;
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ id: stillID, page: "/checkout" }),
    });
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

  // 1. Visual Review + Scenario Chapters + Playback Speed + General Feedback.
  const reviewPanel = page.getByRole("region", { name: "Visual review" });
  await expect(reviewPanel).toBeVisible();
  await expect(
    reviewPanel.getByRole("button", { name: /Replay checkout with same idempotency key/ }),
  ).toBeVisible();
  await expect(
    reviewPanel.getByRole("button", { name: /Reject missing idempotency key/ }),
  ).toBeVisible();

  // Verify Focus camera activates zoom on a cue with real region and toggles cleanly to Full.
  const timeline = reviewPanel.getByRole("slider", { name: "QA timeline" });
  const focusBtn = reviewPanel.getByRole("button", { name: "Toggle focus camera zoom" });
  const cameraViewport = reviewPanel.locator(".review-camera-viewport");
  await expect(focusBtn).toBeEnabled();
  // Verify <video> actually loaded metadata cleanly (guards against Solid template-clone URL safety rejection)
  // and player transport controls stay strictly inside .review-recording with zero horizontal overflow.
  const mediaAndLayout = await reviewPanel.evaluate((el) => {
    const v = el.querySelector("video");
    const rec = el.querySelector(".review-recording");
    const tr = el.querySelector(".review-transport");
    const cm = el.querySelector(".review-comment-fab");
    const [rr, tRect, cRect] = [rec, tr, cm].map((n) => n?.getBoundingClientRect());
    return {
      error: v?.error?.message ?? null,
      readyState: v?.readyState ?? 0,
      width: v?.videoWidth ?? 0,
      duration: v && Number.isFinite(v.duration) ? v.duration : 0,
      recOverflow: rec ? rec.scrollWidth - rec.clientWidth : 999,
      transportDelta: rr && tRect ? Math.round(tRect.right - rr.right) : 999,
      commentDelta: rr && cRect ? Math.round(cRect.right - rr.right) : 999,
    };
  });
  expect(mediaAndLayout.error).toBeNull();
  expect(mediaAndLayout.readyState).toBeGreaterThanOrEqual(1);
  expect(mediaAndLayout.width).toBeGreaterThan(0);
  expect(mediaAndLayout.duration).toBeGreaterThan(0);
  expect(mediaAndLayout.recOverflow).toBeLessThanOrEqual(2);
  expect(mediaAndLayout.transportDelta).toBeLessThanOrEqual(2);
  expect(mediaAndLayout.commentDelta).toBeLessThanOrEqual(2);
  await expect(focusBtn).toHaveAttribute("aria-pressed", "true");
  await expect(focusBtn).toHaveText("Focus");
  await timeline.fill("2");
  await expect(cameraViewport).toHaveAttribute("data-camera-mode", "focus");
  await expect
    .poll(async () => Number(await cameraViewport.getAttribute("data-camera-scale")))
    .toBeGreaterThan(1.2);
  await expect(cameraViewport).toHaveCSS("transform", /^matrix\(/);

  await focusBtn.click();
  await expect(focusBtn).toHaveAttribute("aria-pressed", "false");
  await expect(focusBtn).toHaveText("Full");
  await expect(cameraViewport).toHaveAttribute("data-camera-mode", "full");
  await expect(cameraViewport).toHaveAttribute("data-camera-scale", "1.000");
  await expect(cameraViewport).toHaveCSS("transform", "none");

  await focusBtn.click();
  await expect(focusBtn).toHaveAttribute("aria-pressed", "true");
  await expect(focusBtn).toHaveText("Focus");
  await expect
    .poll(async () => Number(await cameraViewport.getAttribute("data-camera-scale")))
    .toBeGreaterThan(1.2);

  // Pin a frame comment while zoomed in and verify screen -> frame coordinate unprojection + popover placement.
  await reviewPanel.getByRole("button", { name: "Comment", exact: true }).click();
  const markOverlay = reviewPanel.getByRole("button", {
    name: "Choose a point on the paused QA frame",
  });
  await expect(markOverlay).toBeVisible();
  const overlayBox = await markOverlay.boundingBox();
  expect(overlayBox).not.toBeNull();
  await markOverlay.click({
    position: {
      x: Math.round((overlayBox?.width ?? 400) * 0.25),
      y: Math.round((overlayBox?.height ?? 225) * 0.25),
    },
  });
  const floatingComposer = reviewPanel.locator(".review-composer-placement.is-floating");
  await expect(floatingComposer).toBeVisible();
  const popoverBox = await floatingComposer.boundingBox();
  const stageBox = await reviewPanel.locator(".review-stage-shell").boundingBox();
  expect(popoverBox && stageBox && popoverBox.x >= stageBox.x).toBe(true);
  await floatingComposer.getByRole("textbox").fill("Pinned while zoomed in.");
  await floatingComposer.getByRole("button", { name: "Post comment", exact: true }).click();
  await expect(floatingComposer).toHaveCount(0);
  await expect(reviewPanel.getByText("Pinned while zoomed in.")).toBeVisible();
  const pinnedRows = await sql<Array<{ annotation: { region?: { x: number; y: number } } | null }>>`
    SELECT annotation FROM kabiro.review_feedback WHERE ticket_id = ${ticketID}`;
  const pinnedRegion = pinnedRows.find((r) => r.annotation?.region)?.annotation?.region;
  expect(pinnedRegion).toBeDefined();
  // At t=2s (cue region x=0.45,y=0.55,w=0.14,h=0.06 -> scale=2, tx=-0.54, ty=-0.66), screen (0.25,0.25) unprojects to (0.395,0.455).
  expect(pinnedRegion?.x).toBeCloseTo(0.395, 1);
  expect(pinnedRegion?.y).toBeCloseTo(0.455, 1);

  // Cycle playback speed.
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
  await expect(codePanel.getByText("Cap key length at 128 chars.")).toBeVisible();
  const persistedFeedback = await sql<Array<{ messages: Array<{ body: string }> }>>`
    SELECT messages FROM kabiro.review_feedback WHERE ticket_id = ${ticketID}`;
  expect(persistedFeedback.flatMap((r) => r.messages.map((m) => m.body))).toEqual(
    expect.arrayContaining([
      "Looks great — focus zoom cleanly highlighted the validation alert.",
      "`src/checkout.ts:L11`: Cap key length at 128 chars.",
    ]),
  );
  // Test file must stay expanded after posting comment (no SSE reset regression).
  await expect(codePanel.getByText("replays return original receipt")).toBeVisible();

  // Open Checks drawer and verify verification jobs, steps, and verified criteria.
  await codePanel.getByRole("button", { name: /1 check passed|CI passed/ }).click();
  const checksDrawer = page.getByRole("complementary", { name: "CI checks and verification" });
  await expect(checksDrawer).toBeVisible();
  await expect(checksDrawer.getByText("All 18 checks passed.")).toBeVisible();
  await checksDrawer.getByRole("button", { name: /verify/ }).click();
  await expect(checksDrawer.getByText("Run checkout checks")).toBeVisible();
  await codePanel.getByRole("button", { name: "1/1 criteria verified" }).click();
  await expect(
    checksDrawer.getByText("Duplicate checkout requests return the original receipt."),
  ).toBeVisible();
  await checksDrawer.getByRole("button", { name: "Evidence" }).click();
  await expect(
    checksDrawer.getByText("Replaying POST /checkout returned the saved receipt ID."),
  ).toBeVisible();
});
