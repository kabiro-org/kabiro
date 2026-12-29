import { describe, expect, test } from "bun:test";
import * as PS from "./panel-state";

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

describe("review panel state & bridge message validation", () => {
  test.each([
    ["visible preview", true, true, true, true],
    ["recording", true, true, false, false],
    ["code or specification", true, false, true, false],
    ["inactive ticket", false, true, true, false],
  ])("live iframe lifetime: %s", async (_label, active, stageVisible, preview, mounted) => {
    const source = await Bun.file(`${import.meta.dir}/panel.tsx`).text();
    const expression = source.match(/const visibleLivePreview = \(\) =>\s*([\s\S]*?);/)?.[1];
    if (!expression) throw new Error("missing live preview visibility guard");
    const renderPreview = () => "iframe";
    const evaluate = new Function("props", "stageMode", `return (${expression});`);
    expect(
      Boolean(
        evaluate({ active, stageVisible, livePreview: renderPreview }, () =>
          preview ? "preview" : "recording",
        ),
      ),
    ).toBe(mounted);
    expect(
      evaluate({ active, stageVisible }, () => (preview ? "preview" : "recording")),
    ).toBeUndefined();
    expect(source).toContain("<Show when={visibleLivePreview()}>");
    // The visibility boundary wraps only the preview, not the feedback/capture owner.
    expect(source.indexOf("const [body, setBody]")).toBeLessThan(source.indexOf(expression));
    expect(source.indexOf("<ReviewComposer")).toBeGreaterThan(source.indexOf(expression));
  });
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

  test("playback chapters, speed, annotations, criteria, and bridge message parsing", () => {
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
        {
          id: crypto.randomUUID(),
          state: "open",
          authorId: "u1",
          author: "A",
          commitSha: sha,
          annotation: {
            source: "recording",
            mediaId: mediaID,
            recordingId: recID,
            timestampMs: 4200,
            page: "/health",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
          messages: [],
        },
        {
          feedback: [],
          recording: mkRec({ id: recID, format: "video", durationMs: 8000 }),
          scenarios: [],
        },
      ),
    ).toBe(true);
    expect(
      PS.buildCriteriaMatrix(["A", "B"], [{ criterion: 1, status: "passed", evidence: "ok" }]),
    ).toEqual([
      { index: 1, text: "A", status: "passed", evidence: "ok" },
      { index: 2, text: "B", status: "unverified", evidence: undefined },
    ]);

    const [docId, selId] = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    expect([
      PS.parseReviewBridgeMessage({
        type: "kabiro-review-ready",
        documentId: docId,
        page: "/app",
      }),
      PS.parseReviewBridgeMessage({
        type: "kabiro-review-ready",
        documentId: "bad",
        page: "/app",
      }),
    ]).toEqual([{ type: "ready", documentId: docId, page: "/app" }, null]);
    const sel = PS.parseReviewBridgeMessage({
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
  });
});

describe("parseUnifiedPatch & codeLanguageForPath", () => {
  test("parses hunks", () => {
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
