import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush } from "solid-js";
import {
  formatPreviewElementPrompt,
  type PreviewPickedElement,
} from "../runtime/runtime-workspace-state";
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
const mkScen = (
  id: string,
  title: string,
  extra: Partial<{
    category: "normal" | "error" | "boundary";
    observationKind: "app" | "source";
    status: "passed" | "failed" | "unverified" | null;
    expected: string;
    observed: string | null;
    beforeMediaId: string | null;
    afterMediaId: string | null;
  }> = {},
) => ({
  id,
  title,
  category: extra.category ?? ("normal" as const),
  status: extra.status === undefined ? ("passed" as const) : extra.status,
  expected: extra.expected ?? "Expected behavior.",
  observed: extra.observed === undefined ? "Observed behavior." : extra.observed,
  ...(extra.observationKind ? { observationKind: extra.observationKind } : {}),
  ...(extra.beforeMediaId !== undefined ? { beforeMediaId: extra.beforeMediaId } : {}),
  ...(extra.afterMediaId !== undefined ? { afterMediaId: extra.afterMediaId } : {}),
});

describe("review panel state & bridge message validation", () => {
  test.each(["attempt", "change", "user"])(
    "Preview → Evidence → Preview retains text and capture, but a new %s clears them",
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
          setMode("evidence");
          flush();
          expect([iframeCount, listenerCount, mounted]).toEqual([0, 0, undefined]);
          setMode("preview");
          flush();
          expect([iframeCount, listenerCount]).toEqual([1, 1]);
          expect(mounted?.body()).toBe("Unsent comment");
          expect(mounted?.capture()).toBe(capture);
          expect(mounted?.composerOpen()).toBe(true);
          setMode("evidence");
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
    ["evidence", true, true, false, false],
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
          preview ? "preview" : "evidence",
        ),
      ),
    ).toBe(mounted);
    expect(
      evaluate({ active, stageVisible }, () => (preview ? "preview" : "evidence")),
    ).toBeUndefined();
    expect(source).toContain("<Show when={visibleLivePreview()}>");
    expect(source.indexOf("const [body, setBody]")).toBeLessThan(source.indexOf(expression));
    expect(source.indexOf("<ReviewComposer")).toBeGreaterThan(source.indexOf(expression));
  });

  test.each([
    [
      "deck",
      "evidence",
      {
        evidenceCurrent: true,
        capturing: false,
        scenarios: [mkScen("s1", "Done")],
        hasLivePreview: true,
      },
    ],
    [
      "stale-deck",
      "evidence",
      {
        evidenceCurrent: false,
        capturing: false,
        scenarios: [mkScen("s1", "Done")],
        hasLivePreview: true,
      },
    ],
    [
      "live-progress",
      "evidence",
      {
        evidenceCurrent: false,
        capturing: false,
        scenarios: [mkScen("running", "Running", { status: null })],
        hasLivePreview: true,
      },
    ],
    [
      "live-progress",
      "evidence",
      { evidenceCurrent: false, capturing: true, scenarios: [], hasLivePreview: true },
    ],
    [
      "preview",
      "preview",
      { evidenceCurrent: true, capturing: false, scenarios: [], hasLivePreview: true },
    ],
    [
      "collapsed",
      "evidence",
      { evidenceCurrent: true, capturing: false, scenarios: [], hasLivePreview: false },
    ],
  ])("adaptive evidence presentation: %s", (expectedPres, expectedTab, input) => {
    const pres = PS.resolveEvidencePresentation(input);
    expect([pres, PS.defaultReviewStageTab(pres, input.hasLivePreview)]).toEqual([
      expectedPres as typeof pres,
      expectedTab as "evidence" | "preview",
    ]);
  });

  test("scenario selection, stepping, evidence annotations, criteria, and bridge message parsing", () => {
    const scenarios = [
      mkScen("save", "Save"),
      mkScen("empty", "Empty", { category: "error", status: "failed" }),
      mkScen("retry", "Retry", { category: "boundary" }),
    ];
    expect(PS.resolveInitialScenarioId(scenarios)).toBe("empty");
    expect(PS.resolveInitialScenarioId([mkScen("ok", "OK")])).toBe("ok");
    expect([
      PS.stepScenarioId(scenarios, "save", 1),
      PS.stepScenarioId(scenarios, "save", -1),
      PS.stepScenarioId(scenarios, "retry", 1),
    ]).toEqual(["empty", "retry", "save"]);

    const mediaID = crypto.randomUUID();
    const cap: PS.PanelReviewCapture = {
      id: crypto.randomUUID(),
      context: { source: "evidence", scenarioId: "save", mediaId: mediaID, phase: "after" },
      page: "/health",
      region: { x: 0.4, y: 0.25, width: 0.001, height: 0.001 },
    };
    expect(PS.buildFeedbackAnnotation(cap)).toEqual({
      source: "evidence",
      scenarioId: "save",
      mediaId: mediaID,
      phase: "after",
      page: "/health",
      region: { x: 0.4, y: 0.25, width: 0.001, height: 0.001 },
    });
    expect(
      PS.isFeedbackJumpable(
        {
          id: crypto.randomUUID(),
          state: "open",
          authorId: "u1",
          author: "A",
          commitSha: sha,
          annotation: {
            source: "evidence",
            scenarioId: "save",
            mediaId: mediaID,
            phase: "after",
            page: "/health",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
          messages: [],
        },
        { feedback: [], scenarios },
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
