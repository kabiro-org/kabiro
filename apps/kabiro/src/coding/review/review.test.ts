import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush } from "solid-js";
import {
  formatPreviewElementPrompt,
  type PreviewPickedElement,
} from "../runtime/runtime-workspace-state";
import * as FC from "./focus-camera";
import * as PS from "./panel-state";

const sha = "a".repeat(40);

describe("preview element prompts", () => {
  test.each<[string, PreviewPickedElement, string]>([
    [
      "selector",
      { page: "/settings", element: "Save changes", selector: "button.save" },
      'Update the selected UI element on `/settings` (`button.save`, "Save changes"): ',
    ],
    [
      "no selector",
      { page: "/", element: "Welcome", selector: "   ", channel: "app" },
      'Update the selected UI element on `/` ("Welcome"): ',
    ],
    [
      "long label",
      { page: "/settings", element: "x".repeat(200) },
      `Update the selected UI element on \`/settings\` ("${"x".repeat(119)}…"): `,
    ],
    [
      "special characters and whitespace",
      {
        page: "/search?q=`name`",
        element: '  Save "draft" \\ copy\n now  ',
        selector: 'button[data-label="Save"]',
      },
      'Update the selected UI element on `` /search?q=`name` `` (`button[data-label="Save"]`, "Save \\"draft\\" \\\\ copy now"): ',
    ],
    [
      "ad-hoc port channel",
      { page: "/dashboard", element: "Chart", channel: "app-port-5173" },
      'Update the selected UI element on `/dashboard` in preview channel `app-port-5173` ("Chart"): ',
    ],
    [
      "preserves exact selector whitespace",
      { page: "/settings", element: "Save changes", selector: '[data-label="Save  changes"]' },
      'Update the selected UI element on `/settings` (`[data-label="Save  changes"]`, "Save changes"): ',
    ],
    [
      "empty label and page",
      { page: "  ", element: "\n\t" },
      'Update the selected UI element on `/` ("Selected element"): ',
    ],
  ])("formats %s", (_label, picked, expected) => {
    expect(formatPreviewElementPrompt(picked)).toBe(expected);
  });
});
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
  test.each(["attempt", "change", "user"])(
    "Preview → Recording → Preview retains text and capture, but a new %s clears them",
    async (changedScope) => {
      const panel = await Bun.file(`${import.meta.dir}/panel.tsx`).text();
      const preview = await Bun.file(`${import.meta.dir}/preview.tsx`).text();
      const transpiler = new Bun.Transpiler({ loader: "ts" });
      const factory = transpiler
        .transformSync(
          panel.slice(
            panel.indexOf("type PreviewFeedbackDraft ="),
            panel.indexOf("export const PreviewFeedbackDraftContext"),
          ),
        )
        .replace("export ", "");
      const bind = transpiler.transformSync(
        preview.slice(
          preview.indexOf("  const [composerOpen, setComposerOpen]"),
          preview.indexOf("  const [error, setError]"),
        ),
      );
      const visibility = panel.match(/const visibleLivePreview = \(\) =>\s*([\s\S]*?);/)?.[1];
      if (!visibility) throw new Error("missing preview visibility guard");
      const makeOwner = new Function(
        "createSignal",
        `${factory}; return createPreviewFeedbackDraft;`,
      )(createSignal);
      const mountPreview = new Function(
        "props",
        "owner",
        "createSignal",
        "createChangeEffect",
        `
        const PreviewFeedbackDraftContext = {};
        const useContext = () => owner;
        ${bind}
        return { body, capture, setBody, setCapture, composerOpen };
      `,
      );
      const visible = new Function("props", "stageMode", `return (${visibility});`);
      createRoot((dispose) => {
        try {
          const owner = makeOwner();
          const props = { userID: "u", changeID: "c", attemptID: "a", livePreview: () => "iframe" };
          let mounted:
            | {
                body(): string;
                capture(): unknown;
                setBody(value: string): void;
                setCapture(value: unknown): void;
                composerOpen(): boolean;
              }
            | undefined;
          let iframeCount = 0;
          let listenerCount = 0;
          let cleanup: (() => void) | undefined;
          // Drive the production visibility boundary and preview mount scope explicitly;
          // Bun's default Solid server condition does not execute browser effects.
          const setMode = (mode: string) => {
            cleanup?.();
            cleanup = undefined;
            if (!visible(props, () => mode)) return;
            cleanup = createRoot((unmount) => {
              mounted = mountPreview(
                props,
                owner,
                createSignal,
                (source: () => string, effect: (scope: string) => void) => effect(source()),
              );
              iframeCount++;
              listenerCount++;
              return () => {
                mounted = undefined;
                iframeCount--;
                listenerCount--;
                unmount();
              };
            });
          };
          setMode("preview");
          flush();
          const capture = {
            id: "capture",
            context: { source: "preview", attemptId: "a" },
            page: "/app",
            element: "Submit",
          };
          mounted?.setCapture(capture);
          mounted?.setBody("Unsent comment");
          flush();
          setMode("recording");
          flush();
          expect([iframeCount, listenerCount, mounted]).toEqual([0, 0, undefined]);
          setMode("preview");
          flush();
          expect([iframeCount, listenerCount]).toEqual([1, 1]);
          expect(mounted?.body()).toBe("Unsent comment");
          expect(mounted?.capture()).toBe(capture);
          expect(mounted?.composerOpen()).toBe(true);
          setMode("recording");
          flush();
          props[
            changedScope === "attempt"
              ? "attemptID"
              : changedScope === "change"
                ? "changeID"
                : "userID"
          ] = "new";
          setMode("preview");
          flush();
          expect(mounted?.body()).toBe("");
          expect(mounted?.capture()).toBeUndefined();
          expect(mounted?.composerOpen()).toBe(false);
          expect(panel).toContain("<Show when={visibleLivePreview()}>");
          expect(panel).toContain("<PreviewFeedbackDraftContext value={previewDraft}>");
          expect(preview).toContain("const unsub = props.bridge.subscribe(receive)");
          expect(preview).toContain("unsub();");
          cleanup?.();
        } finally {
          dispose();
        }
      });
    },
  );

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
        recordingCurrent: true,
        scenarios: [],
        hasLivePreview: true,
      },
    ],
    [
      "stale-video",
      "recording",
      {
        recording: mkRec({ format: "video", durationMs: 5000 }),
        recordingCurrent: false,
        scenarios: [mkScen("s1", "Done", 0, 2000)],
        hasLivePreview: true,
      },
    ],
    [
      "live-progress",
      "recording",
      {
        recording: mkRec({ format: "video", durationMs: 5000 }),
        recordingCurrent: false,
        scenarios: [mkScen("running", "Running", 0, null, { status: null })],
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

describe("focus-camera v3", () => {
  const cues = FC.prepareFocusCues([
    { tMs: 4200, kind: "navigate" },
    { tMs: 1500, kind: "click", region: { x: 0.72, y: 0.18, width: 0.12, height: 0.08 } },
    { tMs: 2600, kind: "fill", region: { x: 0.1, y: 0.6, width: 0.25, height: 0.06 } },
  ]);

  test("prepares sorted cues, zooms into element box, shows click ripple, and relaxes on navigate", () => {
    expect(FC.hasFocusCues(cues)).toBe(true);
    expect(FC.hasFocusCues([{ tMs: 100, kind: "navigate" }])).toBe(false);
    expect(FC.evaluateFocusCamera(cues, 200, true).pose).toEqual(FC.IDENTITY_POSE);

    const active = FC.evaluateFocusCamera(cues, 1600, true);
    expect(active.pose.scale).toBeGreaterThanOrEqual(1.25);
    expect(active.pose.scale).toBeLessThanOrEqual(1.65);
    expect(active.ripple).not.toBeNull();
    expect(FC.focusTransformStyle(active.pose)).toContain("scale(");

    // Project / unproject roundtrip stays exact while zoomed
    const screen = FC.projectFocusPoint(active.pose, 0.78, 0.22);
    const orig = FC.unprojectFocusPoint(active.pose, screen.x, screen.y);
    expect(orig.x).toBeCloseTo(0.78, 3);
    expect(orig.y).toBeCloseTo(0.22, 3);

    // Navigate relaxes smoothly back to 1x; disabled or reduced motion suppresses ripple/transform
    expect(FC.evaluateFocusCamera(cues, 5200, true).pose).toEqual(FC.IDENTITY_POSE);
    expect(FC.evaluateFocusCamera(cues, 1600, false).pose).toEqual(FC.IDENTITY_POSE);
    expect(FC.evaluateFocusCamera(cues, 1600, true, true).ripple).toBeNull();
  });

  test("handles navigate immediately preceding a click without scale jump", () => {
    const seq = FC.prepareFocusCues([
      { tMs: 1000, kind: "click", region: { x: 0.72, y: 0.18, width: 0.12, height: 0.08 } },
      { tMs: 2000, kind: "navigate" },
      { tMs: 2500, kind: "click", region: { x: 0.2, y: 0.5, width: 0.1, height: 0.08 } },
    ]);
    const before = FC.evaluateFocusCamera(seq, 2049, true).pose;
    const after = FC.evaluateFocusCamera(seq, 2050, true).pose;
    expect(Math.abs(after.scale - before.scale)).toBeLessThan(0.05);
  });
});
