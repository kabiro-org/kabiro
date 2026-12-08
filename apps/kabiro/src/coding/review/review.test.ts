import { describe, expect, test } from "bun:test";
import {
  buildCriteriaMatrix,
  classifyReviewPath,
  filterReviewFindings,
  summarizeFindingsScope,
} from "./change-guide-model";
import { reviewRequestBody } from "./http";
import { jpegDimensions } from "./media";
import { createReviewMediaRoutes } from "./media-routes";
import {
  cancelComposer,
  cancelVideoMarking,
  createReviewSessionTracker,
  dismissComposer,
  initialComposerPhase,
  initialMediaState,
  isCommandBusy,
  isCommandLocked,
  isSendingRevision,
  markMediaFailed,
  markMediaLoaded,
  markReviewLoadFailed,
  openComposerAt,
  openComposerWithCapture,
  pendingRetryCommand,
  resetComposerAfterSave,
  resetMediaForRecording,
  restoreComposerPhase,
  reviewViewOf,
  selectVideoFramePoint,
  setMediaPaused,
  setMediaPlayhead,
  startVideoMarking,
  updateMediaMetadata,
} from "./panel-machine";
import {
  buildFeedbackAnnotation,
  composerSourceLabel,
  isFeedbackSeekable,
  type PanelReviewCapture,
} from "./panel-state";
import { adjacentScenario, reviewTime, scenarioAt } from "./playback";
import { previewBridge } from "./preview-bridge";
import { createBridgeSession } from "./preview-bridge-state";
import {
  activeFeedbackID,
  attachPreviewContextImage,
  buildPreviewPins,
  createPreviewCapture,
  ensurePopoverMounted,
  hasPreviewDraft,
  isPopoverMounted,
  isPopoverOpen,
  parsePreviewBridgeMessage,
  previewHintMessage,
  previewToggleLabel,
} from "./preview-state";
import { defaultReviewStageTab, resolveReviewStagePresentation } from "./stage-mode";

const sha = "a".repeat(40);
const recordingCapture: PanelReviewCapture = {
  id: "cap-1",
  context: { source: "recording", recordingId: "rec-1", timestampMs: 1200 },
  timestampMs: 1200,
  page: "QA abcdef12",
};

describe("panel machine, stage presentation, and terminal capture", () => {
  test("composer, media, command state, and session tracker transitions", async () => {
    const closed = initialComposerPhase(false);
    expect(closed.kind).toBe("closed");
    const marking = startVideoMarking(closed, recordingCapture);
    expect(marking).toMatchObject({ kind: "marking", capture: { id: "cap-1" } });
    const cancelledMark = cancelVideoMarking(marking);
    expect(cancelledMark.kind).toBe("closed");
    expect(cancelledMark.capture).toBeUndefined();
    const selected = selectVideoFramePoint(marking, 0.25, 0.75, { x: 40, y: 80 });
    expect(selected).toMatchObject({
      kind: "open",
      position: { x: 40, y: 80 },
      capture: { region: { x: 0.25, y: 0.75, width: 0.001, height: 0.001 } },
    });
    const dismissed = dismissComposer(selected);
    expect(dismissed).toMatchObject({ kind: "closed", capture: { id: "cap-1" } });
    const cancelled = cancelComposer(dismissed);
    expect(cancelled.kind).toBe("closed");
    expect(cancelled.capture).toBeUndefined();
    const opened = openComposerWithCapture(cancelled, recordingCapture);
    expect(opened.kind).toBe("open");
    expect(resetComposerAfterSave(opened, true)).toEqual({
      kind: "open",
      position: { x: 40, y: 80 },
    });
    expect(openComposerAt(opened, { x: 100, y: 12 }, false).capture).toBeUndefined();
    expect(
      restoreComposerPhase({
        body: "",
        kind: "comment",
        capture: recordingCapture,
        time: 1,
        scenario: "",
        composing: false,
        marking: true,
        position: { x: 20, y: 30 },
        replies: {},
      }).kind,
    ).toBe("marking");

    const initMedia = initialMediaState();
    expect(initMedia).toEqual({ kind: "loading", playhead: 0, duration: 0, ratio: 16 / 9 });
    const withMeta = updateMediaMetadata(initMedia, 12.5, 4 / 3);
    const ready = markMediaLoaded(withMeta, 1.5, 12.5, undefined);
    expect(ready).toEqual({
      kind: "ready",
      paused: true,
      playhead: 1.5,
      duration: 12.5,
      ratio: 4 / 3,
    });
    const playing = setMediaPaused(ready, false);
    expect(playing.kind === "ready" && playing.paused).toBe(false);
    const scrubbed = setMediaPlayhead(playing, 4.2);
    expect(scrubbed.playhead).toBe(4.2);
    const failed = markMediaFailed(scrubbed);
    expect(failed.kind).toBe("failed");
    expect(resetMediaForRecording(failed)).toEqual({
      kind: "loading",
      playhead: 4.2,
      duration: 0,
      ratio: 4 / 3,
    });

    expect(reviewViewOf({ kind: "loading" })).toBeUndefined();
    expect(markReviewLoadFailed({ kind: "loading" })).toEqual({ kind: "failed" });
    expect(isCommandBusy({ kind: "idle" })).toBe(false);
    expect(isCommandBusy({ kind: "uploading" })).toBe(true);
    expect(isCommandLocked({ kind: "idle" })).toBe(false);
    const sendCmd = {
      action: "send" as const,
      input: { commandId: "11111111-1111-4111-8111-111111111111", feedback: [] },
    };
    expect(isSendingRevision({ kind: "submitting", command: sendCmd })).toBe(true);
    expect(pendingRetryCommand({ kind: "unconfirmed", command: sendCmd })).toEqual(sendCmd);

    const tracker = createReviewSessionTracker();
    const epoch = tracker.advanceScope();
    expect(tracker.isCurrent(epoch)).toBe(true);
    expect(tracker.beginFlight()).toBe(true);
    expect(tracker.beginFlight()).toBe(false);
    tracker.endFlight(epoch);
    expect(tracker.isInFlight()).toBe(false);
    let published = 0;
    const deferred = Promise.withResolvers<never>();
    const stale = tracker.runRead(
      false,
      () => deferred.promise,
      () => void published++,
      () => {},
    );
    tracker.advanceScope();
    deferred.reject(new Error("stale"));
    await stale.catch(() => {});
    expect(published).toBe(0);
  });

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

  test.each([
    [
      "live-vnc",
      "recording",
      {
        recording: mkRec({
          state: "recording",
          format: "video",
          liveVncSessionId: crypto.randomUUID(),
        }),
        scenarios: [],
        hasLivePreview: true,
      },
    ],
    [
      "video",
      "recording",
      {
        recording: mkRec({ format: "video", liveVncSessionId: null, durationMs: 5000 }),
        scenarios: [],
        hasLivePreview: true,
      },
    ],
    [
      "terminal",
      "recording",
      {
        recording: mkRec({ format: "terminal", liveVncSessionId: null, durationMs: 3200 }),
        scenarios: [],
        hasLivePreview: false,
      },
    ],
    [
      "live-progress",
      "recording",
      { recording: mkRec({ state: "intended" }), scenarios: [], hasLivePreview: true },
    ],
    ["preview", "preview", { recording: null, scenarios: [], hasLivePreview: true }],
    [
      "collapsed",
      "recording",
      {
        recording: null,
        scenarios: [
          {
            id: "source-check",
            title: "Verify API contract",
            category: "normal" as const,
            observationKind: "source" as const,
            startedMs: 0,
            endedMs: null,
            status: "passed" as const,
          },
        ],
        hasLivePreview: false,
      },
    ],
  ])("adaptive review stage presentation: %s", (expectedPres, expectedTab, input) => {
    const pres = resolveReviewStagePresentation(input);
    expect(pres).toBe(expectedPres as typeof pres);
    expect(defaultReviewStageTab(pres, input.hasLivePreview)).toBe(
      expectedTab as "recording" | "preview",
    );
  });

  test("terminal capture annotation, label, and seekability", () => {
    const recID = crypto.randomUUID();
    const capture: PanelReviewCapture = {
      id: crypto.randomUUID(),
      context: {
        source: "terminal",
        recordingId: recID,
        timestampMs: 4200,
        excerpt: "HTTP/1.1 200 OK",
        scenarioId: "health-check",
      },
      page: "Terminal · Health check",
      timestampMs: 4200,
    };
    expect(composerSourceLabel(capture)).toBe("Terminal · 0:04.2");
    expect(buildFeedbackAnnotation(capture, undefined)).toEqual({
      source: "terminal",
      recordingId: recID,
      timestampMs: 4200,
      page: "Terminal · Health check",
      excerpt: "HTTP/1.1 200 OK",
      scenarioId: "health-check",
    });
    expect(
      isFeedbackSeekable(
        {
          id: crypto.randomUUID(),
          kind: "thread",
          state: "open",
          version: 1,
          authorId: "u1",
          author: "Alex",
          commitSha: "b".repeat(40),
          annotation: {
            source: "terminal",
            recordingId: recID,
            timestampMs: 4200,
            page: "Terminal · Health check",
          },
          createdAt: new Date().toISOString(),
          messages: [],
        },
        {
          feedback: [],
          recording: {
            id: recID,
            state: "complete",
            format: "terminal",
            commitSha: "b".repeat(40),
            durationMs: 8000,
            reason: null,
          },
          scenarios: [],
        },
      ),
    ).toBe(true);
  });
});

describe("preview bridge and preview state", () => {
  test("bridge session state machine and isolated serialized previewBridge script", () => {
    const session = createBridgeSession("/home");
    expect(session.phase()).toEqual({ kind: "disconnected" });
    expect(session.isActive()).toBe(false);
    expect(session.token()).toBe("");

    const fakeEl = {} as Element;
    expect(session.enterSelect("tok-1", "element", fakeEl)).toEqual({
      kind: "waiting",
      token: "tok-1",
      selected: fakeEl,
    });
    expect(session.isActive()).toBe(true);
    expect(session.isWaiting()).toBe(true);
    expect(session.matchesParent("tok-1", session.documentId())).toBe(true);
    expect(session.matchesParent("wrong", session.documentId())).toBe(false);

    expect(session.choose(fakeEl, "sel-1")).toEqual({
      kind: "selected",
      token: "tok-1",
      selectionId: "sel-1",
      selected: fakeEl,
    });
    expect(session.isWaiting()).toBe(false);
    expect(session.isSelectionCurrent("sel-1", "tok-1")).toBe(true);

    const prevDoc = session.documentId();
    session.setPins([
      { id: "fb-1", selector: "#btn", label: "1", element: "Save button" },
      { id: 123, selector: "#bad" },
    ]);
    expect(session.pins()).toHaveLength(1);
    expect(session.invalidate("/next")).toBe(true);
    expect(session.documentId()).not.toBe(prevDoc);
    expect(session.page()).toBe("/next");
    expect(session.pins()).toEqual([]);
    expect(session.isSelectionCurrent("sel-1", "tok-1")).toBe(false);
    expect(session.cancel()).toEqual({ kind: "attached", token: "tok-1" });
    expect(session.isActive()).toBe(false);
    expect(session.fail("renderer blocked")).toEqual({
      kind: "failed",
      token: "tok-1",
      reason: "renderer blocked",
    });
    expect(session.dispose()).toEqual({ kind: "disposed" });
    expect(session.token()).toBe("");
    expect(session.enterSelect("tok-2", "element", fakeEl)).toEqual({ kind: "disposed" });

    const messages: Array<{ data: Record<string, unknown>; origin: string }> = [];
    const windowTarget = new EventTarget();
    const documentTarget = new EventTarget();
    const makeEl = (tag: string) => {
      const children: unknown[] = [];
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        dataset: {},
        style: {},
        tabIndex: 0,
        isConnected: false,
        textContent: "",
        children,
        append: (...nodes: unknown[]) => {
          for (const node of nodes) {
            children.push(node);
            if (node && typeof node === "object")
              (node as Record<string, unknown>)["isConnected"] = true;
          }
        },
        replaceChildren() {
          children.length = 0;
        },
        setAttribute: () => {},
        getAttribute: () => null,
        contains: (node: unknown) => node === el || children.includes(node),
        focus: () => {},
        matches: () => false,
        closest: () => null,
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
    const fakeDocument = Object.assign(documentTarget, {
      hidden: false,
      currentScript: null,
      documentElement: makeEl("html"),
      body: makeEl("body"),
      head: makeEl("head"),
      createElement: makeEl,
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
    });
    class FakeMutationObserver {
      observe() {}
    }
    new Function(
      "window",
      "document",
      "parent",
      "location",
      "performance",
      "MutationObserver",
      "CSS",
      "innerWidth",
      "innerHeight",
      previewBridge("https://kabiro.invalid"),
    )(
      fakeWindow,
      fakeDocument,
      fakeParent,
      fakeWindow.location,
      { getEntriesByType: () => [{ responseStatus: 200 }] },
      FakeMutationObserver,
      { supports: () => true, escape: (v: string) => v },
      1024,
      768,
    );
    expect(messages).toEqual([
      {
        data: { type: "kabiro-preview-document-ready", status: 200 },
        origin: "https://kabiro.invalid",
      },
    ]);
    windowTarget.dispatchEvent(
      Object.assign(new Event("message"), {
        source: fakeParent,
        origin: "https://kabiro.invalid",
        data: { type: "kabiro-review-select", token: "tok-abc", mode: "element" },
      }),
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      origin: "https://kabiro.invalid",
      data: { type: "kabiro-review-ready", token: "tok-abc", page: "/app" },
    });
  });

  test("preview popover helpers, bridge message parsing, context image attachment, and pins", () => {
    const docId = "11111111-1111-4111-8111-111111111111";
    const selectionId = "22222222-2222-4222-8222-222222222222";
    expect(isPopoverMounted({ kind: "unmounted" })).toBe(false);
    expect(ensurePopoverMounted({ kind: "unmounted" })).toEqual({ kind: "closed" });
    expect(ensurePopoverMounted({ kind: "composer" })).toEqual({ kind: "composer" });
    expect(isPopoverOpen({ kind: "closed" })).toBe(false);
    expect(isPopoverOpen({ kind: "composer" })).toBe(true);
    expect(activeFeedbackID({ kind: "feedback", feedbackID: "fb-1" })).toBe("fb-1");
    expect(activeFeedbackID({ kind: "composer" })).toBeUndefined();
    expect(previewHintMessage({ kind: "connecting" })).toBe("Opening comment mode…");
    expect(previewHintMessage({ kind: "selecting" })).toContain("Hover an element");
    expect(previewToggleLabel({ kind: "idle" }, { capture: undefined, dirty: false })).toBe(
      "Comment",
    );
    expect(previewToggleLabel({ kind: "idle" }, { capture: undefined, dirty: true })).toBe(
      "Continue feedback",
    );
    expect(previewToggleLabel({ kind: "selecting" }, { capture: undefined, dirty: false })).toBe(
      "Done commenting",
    );

    expect(
      parsePreviewBridgeMessage({ type: "kabiro-review-ready", documentId: docId, page: "/app" }),
    ).toEqual({
      type: "ready",
      documentId: docId,
      page: "/app",
    });
    expect(
      parsePreviewBridgeMessage({ type: "kabiro-review-ready", documentId: "bad", page: "/app" }),
    ).toBeNull();
    expect(parsePreviewBridgeMessage({ type: "kabiro-review-cancel" })).toEqual({ type: "cancel" });

    const sel = parsePreviewBridgeMessage({
      type: "kabiro-review-selection",
      selectionId,
      documentId: docId,
      page: "/app",
      region: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
      element: "Submit button",
      selector: "#submit",
    });
    if (sel?.type !== "selection") throw new Error("expected selection");
    const capture = createPreviewCapture(sel.payload, "attempt-1");
    expect(hasPreviewDraft({ capture, dirty: false })).toBe(true);

    const img = parsePreviewBridgeMessage({
      type: "kabiro-review-context-image",
      selectionId,
      documentId: docId,
      image: `data:image/jpeg;base64,${btoa("hello")}`,
    });
    if (img?.type !== "context-image") throw new Error("expected context-image");
    expect(
      attachPreviewContextImage({ capture, dirty: false }, selectionId, docId, img.frame).capture
        ?.frame,
    ).toBeInstanceOf(Blob);

    expect(
      buildPreviewPins(
        [
          {
            id: "fb-1",
            kind: "thread",
            state: "open",
            authorId: "u1",
            author: "Alex",
            commitSha: "abcdef12",
            createdAt: "2026-01-01T00:00:00.000Z",
            version: 1,
            messages: [],
            annotation: {
              source: "preview",
              attemptId: "attempt-1",
              documentId: docId,
              page: "/app",
              selector: "#submit",
              element: "Submit button",
            },
          },
        ],
        "attempt-1",
        { kind: "loaded", documentID: docId, page: "/app" },
        true,
      ),
    ).toEqual([{ id: "fb-1", selector: "#submit", label: "1", element: "Submit button" }]);
  });
});

describe("media routes, HTTP upload bounds, playback, and change guide", () => {
  test("media routes serve ranged media + bounded stills and reject retired paths and >2MiB uploads", async () => {
    const change = crypto.randomUUID();
    const actor = crypto.randomUUID();
    const id = crypto.randomUUID();
    const calls: unknown[][] = [];
    const routes = createReviewMediaRoutes({
      read: async (...args) => {
        calls.push(args);
        return new Response("bytes", {
          status: 206,
          headers: { "content-range": "bytes 0-4/5", "cache-control": "no-store" },
        });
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
    expect(read?.status).toBe(206);
    expect(read?.headers.get("content-range")).toBe("bytes 0-4/5");
    expect(calls).toEqual([[change, actor, id, "bytes=0-4"]]);

    const context = {
      source: "preview",
      attemptId: crypto.randomUUID(),
      representation: "dom-reconstruction",
    };
    const form = new FormData();
    form.set("id", id);
    form.set("context", JSON.stringify(context));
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
    expect(calls[1]).toEqual([change, actor, context, new Uint8Array([1, 2, 3]), id]);
    for (const suffix of ["", "/feedback", "/update", "/send"])
      expect(
        await routes(
          new Request(`https://kabiro.test/api/changes/${change}/review${suffix}`),
          actor,
        ),
      ).toBeUndefined();
    expect(
      (await routes(new Request(`https://kabiro.test/api/changes/${change}/review/stills`), actor))
        ?.status,
    ).toBe(405);

    let stored = false;
    const bounded = createReviewMediaRoutes({
      read: async () => new Response(),
      still: async () => {
        stored = true;
        return { id: crypto.randomUUID() };
      },
    });
    const bigForm = new FormData();
    bigForm.set("id", crypto.randomUUID());
    bigForm.set("context", JSON.stringify({ source: "preview", attemptId: crypto.randomUUID() }));
    bigForm.set(
      "frame",
      new Blob([new Uint8Array(2_097_153)], { type: "image/jpeg" }),
      "too-large.jpg",
    );
    await expect(
      bounded(
        new Request(`https://kabiro.test/api/changes/${crypto.randomUUID()}/review/stills`, {
          method: "POST",
          body: bigForm,
        }),
        crypto.randomUUID(),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(stored).toBe(false);

    let cancelled = false;
    const req = new Request("https://kabiro.invalid", {
      method: "POST",
      body: new ReadableStream({
        start: (c) => c.enqueue(new Uint8Array(20)),
        cancel: () => {
          cancelled = true;
        },
      }),
    });
    await expect(reviewRequestBody(req, 10)).rejects.toThrow("size limit");
    expect(cancelled).toBe(true);
    expect(
      (
        await reviewRequestBody(
          new Request("https://kabiro.invalid", { method: "POST", body: "small" }),
          10,
        )
      ).toString(),
    ).toBe("small");
    expect(jpegDimensions(Buffer.from("<script>not an image</script>"))).toBeNull();
    expect(jpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0xff, 0xff]))).toBeNull();
  });

  test("playback chapters, source checks, clock formatting, and Change Guide classification/matrix/scope", () => {
    const chapters = [
      {
        id: "save",
        title: "Save",
        category: "normal" as const,
        startedMs: 0,
        endedMs: 5000,
        status: "passed" as const,
      },
      {
        id: "empty",
        title: "Empty",
        category: "error" as const,
        startedMs: 5000,
        endedMs: 12000,
        status: "passed" as const,
      },
      {
        id: "unknown",
        title: "Missing timing",
        category: "boundary" as const,
        startedMs: 0,
        endedMs: null,
        status: null,
        hasRecordingPosition: false,
      },
      {
        id: "retry",
        title: "Retry",
        category: "boundary" as const,
        startedMs: 12000,
        endedMs: 20000,
        status: "passed" as const,
      },
    ];
    for (const [sec, id] of [
      [0, "save"],
      [5, "empty"],
      [11.9, "empty"],
      [12, "retry"],
      [20, "retry"],
    ] as const)
      expect(scenarioAt(chapters, sec)?.id).toBe(id);
    expect(scenarioAt([], 5)).toBeUndefined();
    for (const [sec, dir, id] of [
      [0, 1, "empty"],
      [5, 1, "retry"],
      [6, -1, "empty"],
      [5, -1, "save"],
      [12, 1, undefined],
      [0, -1, undefined],
    ] as const)
      expect(adjacentScenario(chapters, sec, dir)?.id).toBe(id);

    const withSource = [
      ...chapters,
      {
        id: "checks",
        title: "Protected checks",
        category: "normal" as const,
        observationKind: "source" as const,
        startedMs: 8000,
        endedMs: 10000,
        status: "passed" as const,
      },
    ];
    expect(scenarioAt(withSource, 9)?.id).toBe("empty");
    expect(adjacentScenario(withSource, 5, 1)?.id).toBe("retry");

    for (const [val, sub, expected] of [
      [Number.NaN, false, "0:00"],
      [-5, false, "0:00"],
      [42.9, false, "0:42"],
      [94, false, "1:34"],
      [3661, false, "1:01:01"],
      [0.8, true, "0:00.8"],
    ] as const)
      expect(reviewTime(val, sub)).toBe(expected);

    for (const [path, kind] of [
      ["apps/kabiro/src/app/desktop/top-dock.tsx", "core"],
      ["apps/kabiro/src/app/desktop/desktop.test.ts", "test"],
      ["test/browser/orchestrator-ux.spec.ts", "test"],
      ["packages/zero-schema/src/schema.generated.ts", "generated"],
      ["packages/db/migrations/0001_baseline.sql", "generated"],
      ["bun.lock", "generated"],
    ] as const)
      expect(classifyReviewPath(path)).toBe(kind);

    expect(
      buildCriteriaMatrix(
        ["Users can upload an avatar", "State persists across reload"],
        [
          {
            criterion: 1,
            status: "passed",
            evidence: "Verified in profile.test.ts and browser E2E.",
          },
        ],
      ),
    ).toEqual([
      {
        index: 1,
        text: "Users can upload an avatar",
        status: "passed",
        evidence: "Verified in profile.test.ts and browser E2E.",
      },
      { index: 2, text: "State persists across reload", status: "unverified", evidence: undefined },
    ]);

    const findings = [
      {
        severity: "blocking" as const,
        title: "Missing auth check",
        explanation: "Route skipped session guard.",
        path: "apps/kabiro/src/platform/server/application.ts",
        line: 42,
        reproduction: "Send unauthenticated POST.",
      },
      {
        severity: "advisory" as const,
        title: "Test fixture repetition",
        explanation: "Can extract helper.",
        path: "test/browser/orchestrator-ux.spec.ts",
        reproduction: "Inspect test file.",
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
    expect(filterReviewFindings(findings, "blocking")).toHaveLength(1);
    expect(filterReviewFindings(findings, "advisory")).toHaveLength(1);
    expect(filterReviewFindings(findings, "core")).toHaveLength(1);
  });
});
