import { describe, expect, test } from "bun:test";
import type { ReviewCue } from "#domain/review";
import { loadLocaleDictionary, setLocalePreference, t } from "../../app/i18n/client";
import {
  evaluateCameraAt,
  nextPlaybackSpeed,
  planCameraShots,
  resolveInitialPlayheadSeconds,
  unprojectCameraPoint,
} from "./camera";
import { createReviewMediaRoutes } from "./media-routes";
import {
  adjacentScenario,
  buildCriteriaMatrix,
  buildFeedbackAnnotation,
  buildPreviewPins,
  chapterBadgeAt,
  classifyReviewPath,
  codeLanguageForPath,
  createPreviewCapture,
  defaultReviewStageTab,
  filterReviewFindings,
  formatCodeCommentBody,
  parseUnifiedPatch,
  focusFeedbackEntry,
  isFeedbackSeekable,
  type PanelReviewCapture,
  parsePreviewBridgeMessage,
  resolveRecordingNotice,
  resolveReviewStagePresentation,
  reviewTime,
  scenarioAt,
  shouldPreservePausedScenario,
  summarizeFindingsScope,
} from "./panel-state";
import { createBridgeSession, previewBridge } from "./preview-bridge";

const sha = "a".repeat(40);
const mkRec = (
  overrides: Partial<
    NonNullable<Parameters<typeof resolveReviewStagePresentation>[0]["recording"]>
  >,
) => ({
  id: crypto.randomUUID(),
  state: "complete" as const,
  commitSha: sha,
  durationMs: null,
  reason: null,
  ...overrides,
});
const mkScenario = (
  id: string,
  title: string,
  startedMs: number,
  endedMs: number | null,
  extra: Partial<{
    category: "normal" | "error" | "boundary";
    observationKind: "source";
    status: "passed" | "failed" | null;
    hasRecordingPosition: boolean;
  }> = {},
) => ({
  id,
  title,
  category: extra.category ?? ("normal" as const),
  startedMs,
  endedMs,
  status: extra.status === undefined ? ("passed" as const) : extra.status,
  ...(extra.observationKind ? { observationKind: extra.observationKind } : {}),
  ...(extra.hasRecordingPosition !== undefined
    ? { hasRecordingPosition: extra.hasRecordingPosition }
    : {}),
});
const mkFeedback = (
  id: string,
  annotation: Parameters<typeof isFeedbackSeekable>[0]["annotation"],
  state: "open" | "resolved" = "open",
) => ({
  id,
  kind: "thread" as const,
  state,
  version: 1,
  authorId: "u1",
  author: "A",
  commitSha: sha,
  annotation,
  createdAt: "2026-01-01T00:00:00.000Z",
  messages: [],
});
const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const clickCue = (tMs: number, region?: ReturnType<typeof box>, label?: string): ReviewCue => ({
  tMs,
  kind: "click",
  ...(region ? { region } : {}),
  ...(label ? { label } : {}),
});
const diffCue = (tMs: number, region: ReturnType<typeof box>, changedRatio: number): ReviewCue => ({
  tMs,
  kind: "diff",
  region,
  changedRatio,
});
const vpCue = (tMs: number, region: ReturnType<typeof box>): ReviewCue => ({
  tMs,
  kind: "viewport",
  region,
});

describe("review panel state, preview bridge, and media routes", () => {
  test.each([
    [
      "video",
      "recording",
      {
        recording: mkRec({ format: "video", durationMs: 5000 }),
        scenarios: [],
        hasLivePreview: true,
      },
    ],
    [
      "live-progress",
      "recording",
      { recording: mkRec({ state: "recording" }), scenarios: [], hasLivePreview: true },
    ],
    [
      "live-progress",
      "recording",
      {
        recording: null,
        scenarios: [mkScenario("running", "Running flow", 0, null, { status: null })],
        hasLivePreview: true,
      },
    ],
    ["preview", "preview", { recording: null, scenarios: [], hasLivePreview: true }],
    [
      "collapsed",
      "recording",
      {
        recording: null,
        scenarios: [mkScenario("s1", "API", 0, null, { observationKind: "source" })],
        hasLivePreview: false,
      },
    ],
  ])("adaptive stage presentation: %s", (expectedPres, expectedTab, input) => {
    const pres = resolveReviewStagePresentation(input);
    expect(pres).toBe(expectedPres as typeof pres);
    expect(defaultReviewStageTab(pres, input.hasLivePreview)).toBe(
      expectedTab as "recording" | "preview",
    );
  });

  test("localizes recording notices in EN and DE and formats playback chapters", async () => {
    try {
      for (const locale of ["en", "de"] as const) {
        await loadLocaleDictionary(locale);
        await setLocalePreference(locale);
        expect(resolveRecordingNotice(undefined)).toBeUndefined();
        expect(resolveRecordingNotice(mkRec({ state: "complete" }))).toBeUndefined();
        expect(resolveRecordingNotice(mkRec({ state: "deleted" }))).toBe(
          t("workspace.recordingEmptyDeleted"),
        );
        expect(resolveRecordingNotice(mkRec({ state: "unavailable", reason: null }))).toBe(
          t("workspace.recordingEmptyUnavailable"),
        );
        expect(
          resolveRecordingNotice(mkRec({ state: "unavailable", reason: "Custom limit." })),
        ).toBe("Custom limit.");
        if (locale === "de") {
          expect(
            t("workspace.previewNoAnswer", { app: t("workspace.previewAppGeneric") }),
          ).toContain("von der App.");
          expect(t("workspace.reviewFeedbackSavedNotice")).toContain("Gespeichert");
        }
      }
    } finally {
      await setLocalePreference("en");
    }

    const chapters = [
      mkScenario("save", "Save", 0, 5000),
      mkScenario("empty", "Empty", 5000, 12000, { category: "error" }),
      mkScenario("unknown", "No pos", 0, null, {
        category: "boundary",
        status: null,
        hasRecordingPosition: false,
      }),
      mkScenario("src", "Source", 8000, 10000, { observationKind: "source" }),
      mkScenario("retry", "Retry", 12000, 20000, { category: "boundary" }),
    ];
    expect([
      scenarioAt(chapters, 0)?.id,
      scenarioAt(chapters, 9)?.id,
      scenarioAt(chapters, 12)?.id,
    ]).toEqual(["save", "empty", "retry"]);
    expect([
      adjacentScenario(chapters, 5, 1)?.id,
      adjacentScenario(chapters, 5, -1)?.id,
      adjacentScenario(chapters, 0, -1)?.id,
    ]).toEqual(["retry", "save", undefined]);
    expect([
      chapterBadgeAt(chapters, 0.4)?.scenario.id,
      chapterBadgeAt(chapters, 0.4)?.index,
      chapterBadgeAt(chapters, 0.4)?.total,
      chapterBadgeAt(chapters, 3.5),
      chapterBadgeAt(chapters, 5.2)?.scenario.id,
      chapterBadgeAt(chapters, 5.2)?.index,
    ]).toEqual(["save", 1, 3, undefined, "empty", 2]);
    expect([
      shouldPreservePausedScenario(chapters[3], 1),
      shouldPreservePausedScenario(chapters[1], 5.02),
      shouldPreservePausedScenario(chapters[1], 7),
    ]).toEqual([true, true, false]);
    expect([
      reviewTime(Number.NaN),
      reviewTime(94),
      reviewTime(3661),
      reviewTime(0.8, true),
    ]).toEqual(["0:00", "1:34", "1:01:01", "0:00.8"]);
  });

  test("annotations, seekability, focusFeedbackEntry, and change guide helpers", async () => {
    const [recID, mediaID] = [crypto.randomUUID(), crypto.randomUUID()];
    const capture: PanelReviewCapture = {
      id: crypto.randomUUID(),
      context: { source: "recording", recordingId: recID, timestampMs: 4200 },
      page: "Video",
      timestampMs: 4200,
    };
    expect(buildFeedbackAnnotation(capture, { id: mediaID, page: "/health" })).toEqual({
      source: "recording",
      mediaId: mediaID,
      timestampMs: 4200,
      page: "/health",
    });
    expect(
      isFeedbackSeekable(
        mkFeedback(crypto.randomUUID(), {
          source: "recording",
          mediaId: mediaID,
          recordingId: recID,
          timestampMs: 4200,
          page: "/health",
        }),
        {
          feedback: [],
          recording: mkRec({ id: recID, format: "video", durationMs: 8000 }),
          scenarios: [],
        },
      ),
    ).toBe(true);

    let [opened, scrolled, focused] = [0, 0, 0];
    const el = {
      scrollIntoView: () => scrolled++,
      focus: () => focused++,
    } as unknown as HTMLElement;
    await focusFeedbackEntry(
      mkFeedback("fb-1", null, "resolved"),
      undefined,
      undefined,
      {
        querySelector: <E extends HTMLElement>(s: string) =>
          s === "#review-feedback-fb-1" ? (el as E) : null,
      },
      () => opened++,
    );
    expect([opened, scrolled, focused]).toEqual([1, 1, 1]);

    expect([
      classifyReviewPath("apps/kabiro/src/a.ts"),
      classifyReviewPath("test/a.spec.ts"),
      classifyReviewPath("bun.lock"),
    ]).toEqual(["core", "test", "generated"]);
    expect(
      buildCriteriaMatrix(["A", "B"], [{ criterion: 1, status: "passed", evidence: "ok" }]),
    ).toEqual([
      { index: 1, text: "A", status: "passed", evidence: "ok" },
      { index: 2, text: "B", status: "unverified", evidence: undefined },
    ]);
    const findings = [
      {
        severity: "blocking" as const,
        title: "Auth",
        explanation: "Missing",
        path: "apps/kabiro/src/a.ts",
        reproduction: "POST",
      },
      {
        severity: "advisory" as const,
        title: "Rep",
        explanation: "Extract",
        path: "test/a.spec.ts",
        reproduction: "Read",
      },
    ];
    expect(summarizeFindingsScope(findings)).toEqual({
      totalFiles: 2,
      coreFiles: 1,
      testFiles: 1,
      generatedFiles: 0,
      blockingCount: 1,
      advisoryCount: 1,
    });
    expect([
      filterReviewFindings(findings, "blocking").length,
      filterReviewFindings(findings, "core").length,
    ]).toEqual([1, 1]);
  });

  test("preview bridge session, message parsing, pins, and isolated script", () => {
    const session = createBridgeSession("/home");
    const fakeEl = {} as Element;
    expect(session.enterSelect("tok-1", "element", fakeEl)).toEqual({
      kind: "waiting",
      token: "tok-1",
      selected: fakeEl,
    });
    expect(session.matchesParent("tok-1", session.documentId())).toBe(true);
    expect(session.choose(fakeEl, "sel-1")).toEqual({
      kind: "selected",
      token: "tok-1",
      selectionId: "sel-1",
      selected: fakeEl,
    });
    const prevDoc = session.documentId();
    session.setPins([
      { id: "fb-1", selector: "#btn", label: "1", element: "Save" },
      { id: 123, selector: "#bad" },
    ]);
    expect(session.pins()).toHaveLength(1);
    expect(session.invalidate("/next")).toBe(true);
    expect([session.documentId() !== prevDoc, session.page(), session.pins()]).toEqual([
      true,
      "/next",
      [],
    ]);
    expect(session.cancel()).toEqual({ kind: "attached", token: "tok-1" });

    const docId = "11111111-1111-4111-8111-111111111111";
    const selId = "22222222-2222-4222-8222-222222222222";
    expect(
      parsePreviewBridgeMessage({ type: "kabiro-review-ready", documentId: docId, page: "/app" }),
    ).toEqual({ type: "ready", documentId: docId, page: "/app" });
    expect(
      parsePreviewBridgeMessage({ type: "kabiro-review-ready", documentId: "bad", page: "/app" }),
    ).toBeNull();
    const sel = parsePreviewBridgeMessage({
      type: "kabiro-review-selection",
      selectionId: selId,
      documentId: docId,
      page: "/app",
      region: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
      element: "Submit",
      selector: "#submit",
    });
    expect(sel?.type).toBe("selection");
    if (sel?.type === "selection") {
      expect(createPreviewCapture(sel.payload, "attempt-1")).toMatchObject({
        id: selId,
        page: "/app",
        selector: "#submit",
      });
    }
    expect(
      buildPreviewPins(
        [
          mkFeedback("fb-1", {
            source: "preview",
            attemptId: "a1",
            documentId: docId,
            page: "/app",
            selector: "#submit",
            element: "Submit",
          }),
        ],
        "a1",
        { kind: "loaded", documentID: docId, page: "/app" },
        true,
      ),
    ).toEqual([{ id: "fb-1", selector: "#submit", label: "1", element: "Submit" }]);

    const messages: Array<{ data: Record<string, unknown>; origin: string }> = [];
    const windowTarget = new EventTarget();
    const makeEl = (tag: string) => {
      const children: unknown[] = [];
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        dataset: {},
        style: {},
        isConnected: false,
        children,
        append: (...nodes: unknown[]) => children.push(...nodes),
        replaceChildren: () => {
          children.length = 0;
        },
        setAttribute: () => {},
        getAttribute: () => null,
        contains: (n: unknown) => n === el || children.includes(n),
        matches: () => false,
        getBoundingClientRect: () => ({
          x: 10,
          y: 20,
          width: 100,
          height: 40,
          top: 20,
          right: 110,
          bottom: 60,
        }),
        querySelectorAll: () => [],
      };
      return el;
    };
    const fakeParent = {
      postMessage: (data: Record<string, unknown>, origin: string) =>
        messages.push({ data, origin }),
    };
    const fakeWindow = Object.assign(windowTarget, {
      parent: fakeParent,
      location: { pathname: "/app", origin: "https://app.invalid" },
      innerWidth: 1024,
      innerHeight: 768,
    });
    const fakeDoc = Object.assign(new EventTarget(), {
      hidden: false,
      currentScript: null,
      documentElement: makeEl("html"),
      body: makeEl("body"),
      createElement: makeEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
    });
    new Function(
      "window",
      "document",
      "parent",
      "location",
      "performance",
      "CSS",
      "innerWidth",
      "innerHeight",
      previewBridge("https://kabiro.invalid"),
    )(
      fakeWindow,
      fakeDoc,
      fakeParent,
      fakeWindow.location,
      { getEntriesByType: () => [{ responseStatus: 200 }] },
      { supports: () => true, escape: (v: string) => v },
      1024,
      768,
    );
    windowTarget.dispatchEvent(
      Object.assign(new Event("message"), {
        source: fakeParent,
        origin: "https://kabiro.invalid",
        data: { type: "kabiro-review-select", token: "tok-abc", mode: "element" },
      }),
    );
    expect(messages[0]).toEqual({
      data: { type: "kabiro-preview-document-ready", status: 200 },
      origin: "https://kabiro.invalid",
    });
    expect(messages[1]).toMatchObject({
      origin: "https://kabiro.invalid",
      data: { type: "kabiro-review-ready", token: "tok-abc", page: "/app" },
    });
  });

  test("media routes serve ranged media, enforce still bounds, and validate JPEG headers", async () => {
    const [change, actor, id] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const calls: unknown[][] = [];
    const routes = createReviewMediaRoutes({
      read: async (...args) => {
        calls.push(args);
        return new Response("bytes", { status: 206, headers: { "content-range": "bytes 0-4/5" } });
      },
      still: async (...args) => {
        calls.push(args);
        return { id, page: "/invoice" };
      },
    });
    const read = await routes(
      new Request(`https://kabiro.test/api/changes/${change}/review/media/${id}`, {
        headers: { range: "bytes=0-4" },
      }),
      actor,
    );
    expect([read?.status, read?.headers.get("content-range")]).toEqual([206, "bytes 0-4/5"]);

    const form = new FormData();
    form.set("id", id);
    form.set("context", JSON.stringify({ source: "preview", attemptId: crypto.randomUUID() }));
    form.set("frame", new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }), "frame.jpg");
    expect(
      (
        await routes(
          new Request(`https://kabiro.test/api/changes/${change}/review/stills`, {
            method: "POST",
            body: form,
          }),
          actor,
        )
      )?.status,
    ).toBe(201);
    expect(
      (await routes(new Request(`https://kabiro.test/api/changes/${change}/review/stills`), actor))
        ?.status,
    ).toBe(405);
    expect(
      await routes(new Request(`https://kabiro.test/api/changes/${change}/review/feedback`), actor),
    ).toBeUndefined();

    const bigForm = new FormData();
    bigForm.set("id", crypto.randomUUID());
    bigForm.set("context", JSON.stringify({ source: "preview", attemptId: crypto.randomUUID() }));
    bigForm.set("frame", new Blob([new Uint8Array(2_097_153)], { type: "image/jpeg" }), "big.jpg");
    await expect(
      routes(
        new Request(`https://kabiro.test/api/changes/${change}/review/stills`, {
          method: "POST",
          body: bigForm,
        }),
        actor,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("Focus Review Video camera director (1648fcb6)", () => {
  const focus = { focusEnabled: true, reducedMotion: false };
  test.each([
    [
      "single click focuses target with ripple",
      [clickCue(1000, box(0.1, 0.2, 0.12, 0.06), "Save")],
      1050,
      focus,
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: true },
    ],
    [
      "click followed by remote pixel diff pans to proof region",
      [
        clickCue(1000, box(0.05, 0.1, 0.1, 0.05), "Save"),
        diffCue(1200, box(0.72, 0.75, 0.22, 0.1), 0.04),
      ],
      1900,
      focus,
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: false },
    ],
    [
      "large navigation diff resets to wide 1x shot",
      [clickCue(1000, box(0.1, 0.1, 0.1, 0.05)), diffCue(1100, box(0, 0, 1, 1), 0.72)],
      2000,
      focus,
      { minScale: 1, maxScale: 1.01, hasRegion: false, hasRipple: false },
    ],
    [
      "narrow mobile viewport resize frames app window",
      [vpCue(500, box(0, 0.1, 0.32, 0.88))],
      1200,
      focus,
      { minScale: 1.05, maxScale: 2.0, hasRegion: false, hasRipple: false },
    ],
    [
      "reduced motion disables zoom while keeping subtle focus ring",
      [clickCue(1000, box(0.2, 0.2, 0.1, 0.06))],
      1050,
      { focusEnabled: true, reducedMotion: true },
      { minScale: 1, maxScale: 1, hasRegion: true, hasRipple: true },
    ],
    [
      "browser click without explicit region pairs with immediate pixel diff and ripple",
      [clickCue(1000, undefined, "Save"), diffCue(1120, box(0.12, 0.22, 0.14, 0.06), 0.015)],
      1050,
      focus,
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: true },
    ],
    [
      "full mode disables zoom and focus ring",
      [clickCue(1000, box(0.2, 0.2, 0.1, 0.06))],
      1050,
      { focusEnabled: false, reducedMotion: false },
      { minScale: 1, maxScale: 1, hasRegion: false, hasRipple: false },
    ],
  ])("focus camera director: %s", (_name, cues: ReviewCue[], timeMs, opts, want) => {
    const ev = evaluateCameraAt(planCameraShots(cues, 5000), cues, timeMs, opts);
    expect(ev.transform.scale).toBeGreaterThanOrEqual(want.minScale);
    expect(ev.transform.scale).toBeLessThanOrEqual(want.maxScale);
    expect(ev.transform.tx).toBeLessThanOrEqual(0);
    expect(ev.transform.tx).toBeGreaterThanOrEqual(1 - ev.transform.scale - 0.0001);
    expect(ev.transform.ty).toBeLessThanOrEqual(0);
    expect(ev.transform.ty).toBeGreaterThanOrEqual(1 - ev.transform.scale - 0.0001);
    expect([Boolean(ev.focusRegion), Boolean(ev.ripple)]).toEqual([want.hasRegion, want.hasRipple]);
  });

  test("camera unproject math, speed cycle, and smooth continuity", () => {
    const tZoom = { scale: 1.8, tx: -0.4, ty: -0.25 };
    const back = unprojectCameraPoint(
      0.5 * tZoom.scale + tZoom.tx,
      0.4 * tZoom.scale + tZoom.ty,
      tZoom,
    );
    expect([back.x, back.y]).toEqual([expect.closeTo(0.5, 5), expect.closeTo(0.4, 5)]);
    expect(([1, 1.5, 2, 0.75] as const).map(nextPlaybackSpeed)).toEqual([1.5, 2, 0.75, 1]);

    const cues: ReviewCue[] = [
      clickCue(1000, box(0.08, 0.12, 0.1, 0.05), "Save"),
      diffCue(1200, box(0.72, 0.74, 0.2, 0.1), 0.04),
    ];
    const shots = planCameraShots(cues, 5000);
    let prevScale = 1;
    for (let tMs = 0; tMs <= 4000; tMs += 10) {
      const { scale } = evaluateCameraAt(shots, cues, tMs, focus).transform;
      expect(Math.abs(scale - prevScale)).toBeLessThan(0.08);
      prevScale = scale;
    }
  });

  test("camera handles unsorted cues, clustered action merge, and smooth viewport zoom-out", () => {
    const unsorted: ReviewCue[] = [
      clickCue(2000, box(0.6, 0.6, 0.1, 0.06), "Confirm"),
      { tMs: 2050, kind: "key", label: "Enter" },
      clickCue(1000, box(0.1, 0.1, 0.1, 0.06), "Open"),
    ];
    const order = unsorted.map((c) => c.tMs);
    const ev = evaluateCameraAt(planCameraShots(unsorted, 5000), unsorted, 2100, focus);
    expect(unsorted.map((c) => c.tMs)).toEqual(order);
    expect([ev.activeCue?.label, ev.keyLabel]).toEqual(["Enter", "Enter"]);
    expect(ev.ripple?.cx).toBeCloseTo(0.65, 3);

    const merged = planCameraShots(
      [
        clickCue(1000, box(0.2, 0.2, 0.08, 0.05), "First"),
        clickCue(1400, box(0.3, 0.25, 0.08, 0.05), "Second"),
      ],
      5000,
    );
    expect(merged).toHaveLength(1);
    expect([merged[0]?.startMs, merged[0]?.endMs]).toEqual([550, 2800]);
    expect(merged[0]?.region?.width).toBeCloseTo(0.18, 5);

    const vpCues: ReviewCue[] = [
      vpCue(500, box(0, 0.1, 0.4, 0.5)),
      vpCue(1500, box(0, 0, 1, 1)),
      vpCue(3000, box(0, 0.1, 0.45, 0.55)),
    ];
    const vpShots = planCameraShots(vpCues, 5000);
    const scaleAt = (ms: number) => evaluateCameraAt(vpShots, vpCues, ms, focus).transform.scale;
    expect(scaleAt(1500)).toBeGreaterThan(1.5);
    expect(scaleAt(1660)).toBeLessThan(scaleAt(1500) - 0.1);
    expect(scaleAt(2200)).toBe(1);
  });

  test("resolveInitialPlayheadSeconds seeks to first failure or skips >1s lead-in in focus mode", () => {
    const mk = (id: string, title: string, status: "passed" | "failed", startedMs: number) => ({
      id,
      title,
      category: "normal" as const,
      status,
      startedMs,
      endedMs: startedMs + 500,
    });
    const scenarios = [mk("s1", "Boot", "passed", 2500), mk("s2", "Checkout", "failed", 6200)];
    expect(resolveInitialPlayheadSeconds(scenarios, false)).toBe(0);
    expect(resolveInitialPlayheadSeconds(scenarios, true)).toBe(6.2);
    expect(resolveInitialPlayheadSeconds([mk("s1", "Boot", "passed", 2500)], true)).toBe(2.5);
    expect(resolveInitialPlayheadSeconds([mk("s1", "Boot", "passed", 400)], true)).toBe(0);
  });
});

describe("parseUnifiedPatch & formatCodeCommentBody", () => {
  test.each([
    {
      name: "empty patch returns no hunks",
      patch: "",
      expectedCount: 0,
      firstLines: [],
    },
    {
      name: "parses hunk context and old/new line numbers",
      patch: [
        "@@ -10,3 +10,4 @@ export function demo() {",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        "+const c = 4;",
        " return a;",
      ].join("\n"),
      expectedCount: 1,
      firstLines: [
        { kind: "context", content: "const a = 1;", oldLine: 10, newLine: 10 },
        { kind: "del", content: "const b = 2;", oldLine: 11 },
        { kind: "add", content: "const b = 3;", newLine: 11 },
        { kind: "add", content: "const c = 4;", newLine: 12 },
        { kind: "context", content: "return a;", oldLine: 12, newLine: 13 },
      ],
    },
  ])("$name", ({ patch, expectedCount, firstLines }) => {
    const hunks = parseUnifiedPatch(patch);
    expect(hunks).toHaveLength(expectedCount);
    if (expectedCount > 0) {
      expect(hunks[0]?.context).toBe("export function demo() {");
      expect(hunks[0]?.lines).toEqual(firstLines);
    }
  });

  test("formatCodeCommentBody formats file and line references", () => {
    expect(formatCodeCommentBody("src/app.ts", "Check edge case")).toBe(
      "`src/app.ts`: Check edge case",
    );
    expect(formatCodeCommentBody("src/app.ts", "Check edge case", 42)).toBe(
      "`src/app.ts:L42`: Check edge case",
    );
  });

  test.each([
    { path: "apps/kabiro/src/index.tsx", expected: "typescript" },
    { path: "scripts/build.mjs", expected: "javascript" },
    { path: "services/connector/main.go", expected: "go" },
    { path: "deploy/chart/values.yaml", expected: "yaml" },
    { path: "README.md", expected: undefined },
    { path: "Makefile", expected: undefined },
  ])("codeLanguageForPath($path) -> $expected", ({ path, expected }) => {
    expect(codeLanguageForPath(path)).toBe(expected);
  });
});
