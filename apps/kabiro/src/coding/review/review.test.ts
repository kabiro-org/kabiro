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
import * as PS from "./panel-state";
import { createBridgeSession, previewBridge } from "./preview-bridge";

const sha = "a".repeat(40);
const mkRec = (
  ov: Partial<
    NonNullable<Parameters<typeof PS.resolveReviewStagePresentation>[0]["recording"]>
  > = {},
) => ({
  id: crypto.randomUUID(),
  state: "complete" as const,
  commitSha: sha,
  durationMs: null,
  reason: null,
  ...ov,
});
const mkScen = (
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
const mkFb = (
  id: string,
  annotation: Parameters<typeof PS.isFeedbackSeekable>[0]["annotation"],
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
        scenarios: [mkScen("running", "Running", 0, null, { status: null })],
        hasLivePreview: true,
      },
    ],
    ["preview", "preview", { recording: null, scenarios: [], hasLivePreview: true }],
    [
      "collapsed",
      "recording",
      {
        recording: null,
        scenarios: [mkScen("s1", "API", 0, null, { observationKind: "source" })],
        hasLivePreview: false,
      },
    ],
  ])("adaptive stage presentation: %s", (expectedPres, expectedTab, input) => {
    const pres = PS.resolveReviewStagePresentation(input);
    expect([pres, PS.defaultReviewStageTab(pres, input.hasLivePreview)]).toEqual([
      expectedPres as typeof pres,
      expectedTab as "recording" | "preview",
    ]);
  });

  test("localized notices, playback chapters, annotations, findings, and focus", async () => {
    try {
      for (const locale of ["en", "de"] as const) {
        await loadLocaleDictionary(locale);
        await setLocalePreference(locale);
        expect([
          PS.resolveRecordingNotice(undefined),
          PS.resolveRecordingNotice(mkRec({ state: "complete" })),
          PS.resolveRecordingNotice(mkRec({ state: "deleted" })),
          PS.resolveRecordingNotice(mkRec({ state: "unavailable", reason: null })),
          PS.resolveRecordingNotice(mkRec({ state: "unavailable", reason: "Custom limit." })),
        ]).toEqual([
          undefined,
          undefined,
          t("workspace.recordingEmptyDeleted"),
          t("workspace.recordingEmptyUnavailable"),
          "Custom limit.",
        ]);
        if (locale === "de")
          expect(t("workspace.reviewFeedbackSavedNotice")).toContain("Gespeichert");
      }
    } finally {
      await setLocalePreference("en");
    }

    const chapters = [
      mkScen("save", "Save", 0, 5000),
      mkScen("empty", "Empty", 5000, 12000, { category: "error" }),
      mkScen("unknown", "No pos", 0, null, {
        category: "boundary",
        status: null,
        hasRecordingPosition: false,
      }),
      mkScen("src", "Source", 8000, 10000, { observationKind: "source" }),
      mkScen("retry", "Retry", 12000, 20000, { category: "boundary" }),
    ];
    expect([
      PS.scenarioAt(chapters, 0)?.id,
      PS.scenarioAt(chapters, 9)?.id,
      PS.scenarioAt(chapters, 12)?.id,
    ]).toEqual(["save", "empty", "retry"]);
    expect([
      PS.adjacentScenario(chapters, 5, 1)?.id,
      PS.adjacentScenario(chapters, 5, -1)?.id,
      PS.adjacentScenario(chapters, 0, -1)?.id,
    ]).toEqual(["retry", "save", undefined]);
    expect([
      PS.chapterBadgeAt(chapters, 0.4)?.index,
      PS.chapterBadgeAt(chapters, 0.4)?.total,
      PS.chapterBadgeAt(chapters, 3.5),
      PS.chapterBadgeAt(chapters, 5.2)?.scenario.id,
    ]).toEqual([1, 3, undefined, "empty"]);
    expect([
      PS.shouldPreservePausedScenario(chapters[3], 1),
      PS.shouldPreservePausedScenario(chapters[1], 5.02),
      PS.shouldPreservePausedScenario(chapters[1], 7),
    ]).toEqual([true, true, false]);
    expect([
      PS.reviewTime(Number.NaN),
      PS.reviewTime(94),
      PS.reviewTime(3661),
      PS.reviewTime(0.8, true),
    ]).toEqual(["0:00", "1:34", "1:01:01", "0:00.8"]);

    const [recID, mediaID] = [crypto.randomUUID(), crypto.randomUUID()];
    const cap: PS.PanelReviewCapture = {
      id: crypto.randomUUID(),
      context: { source: "recording", recordingId: recID, timestampMs: 4200 },
      page: "Video",
      timestampMs: 4200,
    };
    expect(PS.buildFeedbackAnnotation(cap, { id: mediaID, page: "/health" })).toEqual({
      source: "recording",
      mediaId: mediaID,
      timestampMs: 4200,
      page: "/health",
    });
    expect(
      PS.isFeedbackSeekable(
        mkFb(crypto.randomUUID(), {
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
    await PS.focusFeedbackEntry(
      mkFb("fb-1", null, "resolved"),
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
      PS.classifyReviewPath("apps/kabiro/src/a.ts"),
      PS.classifyReviewPath("test/a.spec.ts"),
      PS.classifyReviewPath("bun.lock"),
    ]).toEqual(["core", "test", "generated"]);
    expect(
      PS.buildCriteriaMatrix(["A", "B"], [{ criterion: 1, status: "passed", evidence: "ok" }]),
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
    expect(PS.summarizeFindingsScope(findings)).toEqual({
      totalFiles: 2,
      coreFiles: 1,
      testFiles: 1,
      generatedFiles: 0,
      blockingCount: 1,
      advisoryCount: 1,
    });
    expect([
      PS.filterReviewFindings(findings, "blocking").length,
      PS.filterReviewFindings(findings, "core").length,
    ]).toEqual([1, 1]);
  });

  test("preview bridge session, message parsing, pins, isolated script, and media routes", async () => {
    const session = createBridgeSession("/home");
    const fakeEl = {} as Element;
    expect(session.enterSelect("tok-1", "element", fakeEl)).toEqual({
      kind: "waiting",
      token: "tok-1",
      selected: fakeEl,
    });
    expect([
      session.matchesParent("tok-1", session.documentId()),
      session.choose(fakeEl, "sel-1"),
    ]).toEqual([
      true,
      { kind: "selected", token: "tok-1", selectionId: "sel-1", selected: fakeEl },
    ]);
    const prevDoc = session.documentId();
    session.setPins([
      { id: "fb-1", selector: "#btn", label: "1", element: "Save" },
      { id: 123, selector: "#bad" },
    ]);
    expect([
      session.pins().length,
      session.invalidate("/next"),
      session.documentId() !== prevDoc,
      session.page(),
      session.pins().length,
      session.cancel(),
    ]).toEqual([1, true, true, "/next", 0, { kind: "attached", token: "tok-1" }]);

    const [docId, selId] = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    expect([
      PS.parsePreviewBridgeMessage({
        type: "kabiro-review-ready",
        documentId: docId,
        page: "/app",
      }),
      PS.parsePreviewBridgeMessage({
        type: "kabiro-review-ready",
        documentId: "bad",
        page: "/app",
      }),
    ]).toEqual([{ type: "ready", documentId: docId, page: "/app" }, null]);
    const sel = PS.parsePreviewBridgeMessage({
      type: "kabiro-review-selection",
      selectionId: selId,
      documentId: docId,
      page: "/app",
      region: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
      element: "Submit",
      selector: "#submit",
    });
    expect(
      sel?.type === "selection" && PS.createPreviewCapture(sel.payload, "attempt-1"),
    ).toMatchObject({ id: selId, page: "/app", selector: "#submit" });
    expect(
      PS.buildPreviewPins(
        [
          mkFb("fb-1", {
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
        append: (...n: unknown[]) => children.push(...n),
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

    const [change, actor, id] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const routes = createReviewMediaRoutes({
      read: async () =>
        new Response("bytes", { status: 206, headers: { "content-range": "bytes 0-4/5" } }),
      still: async () => ({ id, page: "/invoice" }),
    });
    const read = await routes(
      new Request(`https://kabiro.test/api/changes/${change}/review/media/${id}`, {
        headers: { range: "bytes=0-4" },
      }),
      actor,
    );
    expect([read?.status, read?.headers.get("content-range")]).toEqual([206, "bytes 0-4/5"]);
    const mkForm = (bytes: number) => {
      const f = new FormData();
      f.set("id", id);
      f.set("context", JSON.stringify({ source: "preview", attemptId: crypto.randomUUID() }));
      f.set("frame", new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), "frame.jpg");
      return f;
    };
    expect([
      (
        await routes(
          new Request(`https://kabiro.test/api/changes/${change}/review/stills`, {
            method: "POST",
            body: mkForm(3),
          }),
          actor,
        )
      )?.status,
      (await routes(new Request(`https://kabiro.test/api/changes/${change}/review/stills`), actor))
        ?.status,
      await routes(new Request(`https://kabiro.test/api/changes/${change}/review/feedback`), actor),
    ]).toEqual([201, 405, undefined]);
    await expect(
      routes(
        new Request(`https://kabiro.test/api/changes/${change}/review/stills`, {
          method: "POST",
          body: mkForm(2_097_153),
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
      "single click",
      [clickCue(1000, box(0.1, 0.2, 0.12, 0.06), "Save")],
      1050,
      focus,
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: true },
    ],
    [
      "remote diff pan",
      [
        clickCue(1000, box(0.05, 0.1, 0.1, 0.05), "Save"),
        diffCue(1200, box(0.72, 0.75, 0.22, 0.1), 0.04),
      ],
      1900,
      focus,
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: false },
    ],
    [
      "large nav diff resets",
      [clickCue(1000, box(0.1, 0.1, 0.1, 0.05)), diffCue(1100, box(0, 0, 1, 1), 0.72)],
      2000,
      focus,
      { minScale: 1, maxScale: 1.01, hasRegion: false, hasRipple: false },
    ],
    [
      "narrow mobile viewport",
      [vpCue(500, box(0, 0.1, 0.32, 0.88))],
      1200,
      focus,
      { minScale: 1.05, maxScale: 2.0, hasRegion: false, hasRipple: false },
    ],
    [
      "reduced motion",
      [clickCue(1000, box(0.2, 0.2, 0.1, 0.06))],
      1050,
      { focusEnabled: true, reducedMotion: true },
      { minScale: 1, maxScale: 1, hasRegion: true, hasRipple: true },
    ],
    [
      "click without region pairs with diff",
      [clickCue(1000, undefined, "Save"), diffCue(1120, box(0.12, 0.22, 0.14, 0.06), 0.015)],
      1050,
      focus,
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: true },
    ],
    [
      "full mode",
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
    expect(ev.transform.ty).toBeLessThanOrEqual(0);
    expect([Boolean(ev.focusRegion), Boolean(ev.ripple)]).toEqual([want.hasRegion, want.hasRipple]);
  });

  test("camera unproject, continuity, unsorted cues, clustering, viewport zoom-out, and initial playhead", () => {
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

    const unsorted: ReviewCue[] = [
      clickCue(2000, box(0.6, 0.6, 0.1, 0.06), "Confirm"),
      { tMs: 2050, kind: "key", label: "Enter" },
      clickCue(1000, box(0.1, 0.1, 0.1, 0.06), "Open"),
    ];
    const ev = evaluateCameraAt(planCameraShots(unsorted, 5000), unsorted, 2100, focus);
    expect([ev.activeCue?.label, ev.keyLabel]).toEqual(["Enter", "Enter"]);
    expect(ev.ripple?.cx).toBeCloseTo(0.65, 3);

    const merged = planCameraShots(
      [
        clickCue(1000, box(0.2, 0.2, 0.08, 0.05), "First"),
        clickCue(1400, box(0.3, 0.25, 0.08, 0.05), "Second"),
      ],
      5000,
    );
    expect([merged.length, merged[0]?.startMs, merged[0]?.endMs]).toEqual([1, 550, 2800]);

    const vpCues: ReviewCue[] = [
      vpCue(500, box(0, 0.1, 0.4, 0.5)),
      vpCue(1500, box(0, 0, 1, 1)),
      vpCue(3000, box(0, 0.1, 0.45, 0.55)),
    ];
    const vpShots = planCameraShots(vpCues, 5000);
    const scaleAt = (ms: number) => evaluateCameraAt(vpShots, vpCues, ms, focus).transform.scale;
    expect([scaleAt(1500) > 1.5, scaleAt(1660) < scaleAt(1500) - 0.1, scaleAt(2200)]).toEqual([
      true,
      true,
      1,
    ]);

    const mk = (id: string, title: string, status: "passed" | "failed", startedMs: number) => ({
      id,
      title,
      category: "normal" as const,
      status,
      startedMs,
      endedMs: startedMs + 500,
    });
    expect([
      resolveInitialPlayheadSeconds(
        [mk("s1", "Boot", "passed", 2500), mk("s2", "Checkout", "failed", 6200)],
        false,
      ),
      resolveInitialPlayheadSeconds(
        [mk("s1", "Boot", "passed", 2500), mk("s2", "Checkout", "failed", 6200)],
        true,
      ),
      resolveInitialPlayheadSeconds([mk("s1", "Boot", "passed", 2500)], true),
      resolveInitialPlayheadSeconds([mk("s1", "Boot", "passed", 400)], true),
    ]).toEqual([0, 6.2, 2.5, 0]);
  });
});

describe("parseUnifiedPatch, formatCodeCommentBody & codeLanguageForPath", () => {
  test("parses hunks and formats file/line references", () => {
    expect(PS.parseUnifiedPatch("")).toEqual([]);
    const hunks = PS.parseUnifiedPatch(
      [
        "@@ -10,3 +10,4 @@ export function demo() {",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        "+const c = 4;",
        " return a;",
      ].join("\n"),
    );
    expect([hunks.length, hunks[0]?.context, hunks[0]?.lines.length]).toEqual([
      1,
      "export function demo() {",
      5,
    ]);
    expect([
      PS.formatCodeCommentBody("src/app.ts", "Check"),
      PS.formatCodeCommentBody("src/app.ts", "Check", 42),
    ]).toEqual(["`src/app.ts`: Check", "`src/app.ts:L42`: Check"]);
  });

  test.each([
    ["apps/kabiro/src/index.tsx", "typescript"],
    ["scripts/build.mjs", "javascript"],
    ["services/connector/main.go", "go"],
    ["deploy/chart/values.yaml", "yaml"],
    ["README.md", undefined],
    ["Makefile", undefined],
  ] as const)("codeLanguageForPath(%s) -> %s", (path, expected) => {
    expect(PS.codeLanguageForPath(path)).toBe(expected);
  });
});
