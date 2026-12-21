import { describe, expect, test } from "bun:test";
import type { ReviewCue } from "#domain/review";
import { loadLocaleDictionary, setLocalePreference, t } from "../../app/i18n/client";
import {
  evaluateFocusCamera,
  focusTransformStyle,
  hasFocusCues,
  IDENTITY_POSE,
  poseForRegion,
  projectFocusPoint,
  unprojectFocusPoint,
} from "./focus-camera";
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

  test("localized notices, playback chapters, speed, annotations, criteria, and focus", async () => {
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
    expect(([1, 1.5, 2, 0.75] as const).map(PS.nextPlaybackSpeed)).toEqual([1.5, 2, 0.75, 1]);
    expect([
      PS.resolveInitialPlayheadSeconds([
        mkScen("s1", "Boot", 2500, 3000),
        mkScen("s2", "Checkout", 6200, 7000, { status: "failed" }),
      ]),
      PS.resolveInitialPlayheadSeconds([mkScen("s1", "Boot", 2500, 3000)]),
      PS.resolveInitialPlayheadSeconds([mkScen("s1", "Boot", 400, 900)]),
    ]).toEqual([6.2, 2.5, 0]);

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

    expect(
      PS.buildCriteriaMatrix(["A", "B"], [{ criterion: 1, status: "passed", evidence: "ok" }]),
    ).toEqual([
      { index: 1, text: "A", status: "passed", evidence: "ok" },
      { index: 2, text: "B", status: "unverified", evidence: undefined },
    ]);
  });

  test("preview bridge session, message parsing, isolated script, and media routes", async () => {
    const session = createBridgeSession("/home");
    const fakeEl = {} as Element;
    expect(session.enterSelect("tok-1", "element", fakeEl)).toEqual({
      kind: "waiting",
      token: "tok-1",
      selected: fakeEl,
    });
    expect(session.choose(fakeEl, "sel-1")).toEqual({
      kind: "selected",
      token: "tok-1",
      selectionId: "sel-1",
      selected: fakeEl,
    });
    const prevDoc = session.documentId();
    expect([
      session.invalidate("/next"),
      session.documentId() !== prevDoc,
      session.page(),
      session.cancel(),
    ]).toEqual([true, true, "/next", { kind: "attached", token: "tok-1" }]);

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
        setAttribute: () => {},
        getAttribute: () => null,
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

describe("focus review camera", () => {
  const cues: ReviewCue[] = [
    {
      tMs: 2_000,
      kind: "click",
      region: { x: 0.45, y: 0.55, width: 0.14, height: 0.06 },
    },
    {
      tMs: 7_000,
      kind: "fill",
      region: { x: 0.02, y: 0.02, width: 0.2, height: 0.08 },
    },
    { tMs: 8_000, kind: "navigate", label: "/done" },
  ];

  test.each([
    ["before lead-in stays wide", 1_000, true, false, 1, false],
    ["mid lead-in ramps smoothly", 1_775, true, false, 1.5, false],
    ["on click cue holds zoom with ripple", 2_100, true, false, 2, true],
    ["reduced motion holds zoom without ripple", 2_100, true, true, 2, false],
    ["idle span relaxes back to full frame", 5_000, true, false, 1, false],
    ["edge region stays clamped within viewport", 7_100, true, false, 2, false],
    ["navigate cue relaxes back to wide view", 8_700, true, false, 1, false],
    ["full mode disables zoom and ripple", 2_100, false, false, 1, false],
  ] as const)("%s (tMs=%d)", (_label, tMs, enabled, reducedMotion, expectedScale, expectRipple) => {
    const frame = evaluateFocusCamera(cues, tMs, enabled, reducedMotion);
    expect(frame.pose.scale).toBeCloseTo(expectedScale, 2);
    expect(frame.pose.tx).toBeLessThanOrEqual(0);
    expect(frame.pose.tx).toBeGreaterThanOrEqual(1 - frame.pose.scale - 1e-9);
    expect(frame.pose.ty).toBeLessThanOrEqual(0);
    expect(frame.pose.ty).toBeGreaterThanOrEqual(1 - frame.pose.scale - 1e-9);
    expect(Boolean(frame.ripple)).toBe(expectRipple);
  });

  test("unprojects and projects coordinates accurately when zoomed in and skips oversized regions", () => {
    expect(hasFocusCues(cues)).toBe(true);
    expect(hasFocusCues([{ tMs: 100, kind: "navigate", label: "/" }])).toBe(false);
    expect(poseForRegion({ x: 0.05, y: 0.05, width: 0.9, height: 0.8 })).toEqual(IDENTITY_POSE);
    expect(focusTransformStyle(IDENTITY_POSE)).toBe("none");

    const zoomed = evaluateFocusCamera(cues, 2_100, true, false).pose;
    expect(focusTransformStyle(zoomed)).toMatch(
      /^translate\(-[\d.]+%, -[\d.]+%\) scale\(2\.0000\)$/,
    );
    const screen = projectFocusPoint(zoomed, 0.52, 0.58);
    const roundTrip = unprojectFocusPoint(zoomed, screen.x, screen.y);
    expect(roundTrip.x).toBeCloseTo(0.52, 5);
    expect(roundTrip.y).toBeCloseTo(0.58, 5);
  });
});
