import { describe, expect, test } from "bun:test";
import type { ReviewCue } from "#domain/review";
import {
  ensureI18nNamespaces,
  loadLocaleDictionary,
  setLocalePreference,
  t,
} from "../../app/i18n/client";
import {
  evaluateCameraAt,
  nextPlaybackSpeed,
  planCameraShots,
  resolveInitialPlayheadSeconds,
  unprojectCameraPoint,
} from "./camera";
import { jpegDimensions } from "./media";
import { createReviewMediaRoutes } from "./media-routes";
import {
  adjacentScenario,
  buildCriteriaMatrix,
  buildFeedbackAnnotation,
  buildPreviewPins,
  classifyReviewPath,
  createPreviewCapture,
  createReviewSessionTracker,
  defaultReviewStageTab,
  filterReviewFindings,
  isFeedbackSeekable,
  type PanelReviewCapture,
  parsePreviewBridgeMessage,
  resolveRecordingNotice,
  resolveReviewStagePresentation,
  reviewTime,
  scenarioAt,
  summarizeFindingsScope,
} from "./panel-state";
import { createBridgeSession, previewBridge } from "./preview-bridge";

const sha = "a".repeat(40);

describe("panel machine and stage presentation", () => {
  test("session tracker epoch and single-flight transitions", () => {
    const tracker = createReviewSessionTracker();
    const epoch = tracker.advanceScope();
    expect(tracker.isCurrent(epoch)).toBe(true);
    expect(tracker.beginFlight()).toBe(true);
    expect(tracker.beginFlight()).toBe(false);
    tracker.endFlight(epoch);
    expect(tracker.isInFlight()).toBe(false);
    tracker.invalidateScope();
    expect(tracker.isCurrent(epoch)).toBe(false);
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

  test.each([
    ["none", undefined, undefined],
    ["complete", mkRec({ state: "complete" }), undefined],
    ["deleted", mkRec({ state: "deleted" }), "workspace.recordingEmptyDeleted"],
    ["recording", mkRec({ state: "recording" }), "workspace.recordingEmptyCapturing"],
    ["intended", mkRec({ state: "intended" }), "workspace.recordingEmptyCapturing"],
    [
      "unavailable-standard-en-reason",
      mkRec({
        state: "unavailable",
        reason: "QA recording unavailable. App observations and review results are separate.",
      }),
      "workspace.recordingEmptyUnavailable",
    ],
    [
      "unavailable-interrupted-reason",
      mkRec({
        state: "unavailable",
        reason: "Recording interrupted. App observations and QA results are retained separately.",
      }),
      "workspace.recordingEmptyUnavailable",
    ],
    [
      "unavailable-no-reason",
      mkRec({ state: "unavailable", reason: null }),
      "workspace.recordingEmptyUnavailable",
    ],
    [
      "unavailable-custom-reason",
      mkRec({ state: "unavailable", reason: "Custom storage limit reached." }),
      "Custom storage limit reached.",
    ],
  ] as const)(
    "resolveRecordingNotice localizes standard notices in EN and DE: %s",
    async (_label, recording, expected) => {
      try {
        for (const locale of ["en", "de"] as const) {
          await loadLocaleDictionary(locale);
          await setLocalePreference(locale);
          await ensureI18nNamespaces("workspace");
          const got = resolveRecordingNotice(recording);
          if (expected === undefined) {
            expect(got).toBeUndefined();
          } else if (expected.startsWith("workspace.")) {
            expect(got).toBe(t(expected as Parameters<typeof t>[0]));
            if (locale === "de") {
              expect(got).not.toContain("QA recording unavailable.");
            }
          } else {
            expect(got).toBe(expected);
          }
        }
      } finally {
        await setLocalePreference("en");
      }
    },
  );

  test("recording capture annotation, label, and seekability", () => {
    const recID = crypto.randomUUID();
    const mediaID = crypto.randomUUID();
    const capture: PanelReviewCapture = {
      id: crypto.randomUUID(),
      context: {
        source: "recording",
        recordingId: recID,
        timestampMs: 4200,
      },
      page: "Video · Health check",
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
        {
          id: crypto.randomUUID(),
          kind: "thread",
          state: "open",
          version: 1,
          authorId: "u1",
          author: "Alex",
          commitSha: "b".repeat(40),
          annotation: {
            source: "recording",
            mediaId: mediaID,
            recordingId: recID,
            timestampMs: 4200,
            page: "/health",
          },
          createdAt: new Date().toISOString(),
          messages: [],
        },
        {
          feedback: [],
          recording: {
            id: recID,
            state: "complete",
            format: "video",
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
    expect(session.cancel()).toEqual({ kind: "attached", token: "tok-1" });
    expect(session.isActive()).toBe(false);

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

  test("preview bridge message parsing, capture creation, and pins", () => {
    const docId = "11111111-1111-4111-8111-111111111111";
    const selectionId = "22222222-2222-4222-8222-222222222222";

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
    expect(capture).toMatchObject({ id: selectionId, page: "/app", selector: "#submit" });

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
    const oversizedReq = new Request(
      `https://kabiro.test/api/changes/${crypto.randomUUID()}/review/stills`,
      {
        method: "POST",
        body: new ReadableStream({
          start: (c) => c.enqueue(new Uint8Array(2_162_689)),
          cancel: () => {
            cancelled = true;
          },
        }),
      },
    );
    await expect(bounded(oversizedReq, crypto.randomUUID())).rejects.toThrow("size limit");
    expect(cancelled).toBe(true);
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
      ["packages/db/src/schema.generated.ts", "generated"],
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

  test("focusFeedbackEntry opens resolved collapsible via callback and scrolls/focuses entry", async () => {
    const moduleURL = new URL("./panel-commands.ts", import.meta.url).pathname;
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
        const mod = await import(${JSON.stringify(moduleURL)});
        const run = async (state) => {
          let opened = 0;
          let scrolled = 0;
          let focused = 0;
          const entry = { scrollIntoView: () => { scrolled++; }, focus: () => { focused++; } };
          const surface = { querySelector: (s) => (s === "#review-feedback-fb-1" ? entry : null) };
          await mod.focusFeedbackEntry(
            {
              id: "fb-1",
              kind: "thread",
              state,
              authorId: "u-1",
              author: "Alex",
              commitSha: "a".repeat(40),
              createdAt: "2026-01-01T00:00:00.000Z",
              version: 1,
              messages: [],
            },
            undefined,
            undefined,
            surface,
            () => { opened++; },
          );
          return { opened, scrolled, focused };
        };
        process.stdout.write(JSON.stringify({ resolved: await run("resolved"), open: await run("open") }));
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      resolved: { opened: 1, scrolled: 1, focused: 1 },
      open: { opened: 0, scrolled: 1, focused: 1 },
    });
  });

  test("German workspace preview grammar uses dative 'von der App' and localizes review notices", async () => {
    await loadLocaleDictionary("de");
    await setLocalePreference("de");
    await ensureI18nNamespaces("workspace");
    try {
      expect(
        t("workspace.previewNoAnswer", {
          app: t("workspace.previewAppOnPort", { port: 3000 }),
        }),
      ).toContain("von der App auf Port 3000");
      expect(
        t("workspace.previewNoAnswer", {
          app: t("workspace.previewAppGeneric"),
        }),
      ).toContain("von der App.");
      expect(t("workspace.reviewFeedbackSavedNotice")).toContain("Gespeichert");
      expect(t("workspace.reviewRevisionRequestedNotice")).toContain("Änderungen angefordert");
    } finally {
      await setLocalePreference("en");
    }
  });

  test.each([
    [
      "single click focuses target with moderate scale and click ripple",
      [
        {
          tMs: 1000,
          kind: "click" as const,
          region: { x: 0.1, y: 0.2, width: 0.12, height: 0.06 },
          label: "Save",
        },
      ],
      1050,
      { focusEnabled: true, reducedMotion: false },
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: true },
    ],
    [
      "click followed by remote pixel diff pans to proof region",
      [
        {
          tMs: 1000,
          kind: "click" as const,
          region: { x: 0.05, y: 0.1, width: 0.1, height: 0.05 },
          label: "Save",
        },
        {
          tMs: 1200,
          kind: "diff" as const,
          region: { x: 0.72, y: 0.75, width: 0.22, height: 0.1 },
          changedRatio: 0.04,
        },
      ],
      1900,
      { focusEnabled: true, reducedMotion: false },
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: false },
    ],
    [
      "large navigation diff resets to wide 1x shot",
      [
        { tMs: 1000, kind: "click" as const, region: { x: 0.1, y: 0.1, width: 0.1, height: 0.05 } },
        {
          tMs: 1100,
          kind: "diff" as const,
          region: { x: 0, y: 0, width: 1, height: 1 },
          changedRatio: 0.72,
        },
      ],
      2000,
      { focusEnabled: true, reducedMotion: false },
      { minScale: 1, maxScale: 1.01, hasRegion: false, hasRipple: false },
    ],
    [
      "narrow mobile viewport resize frames app window",
      [
        {
          tMs: 500,
          kind: "viewport" as const,
          region: { x: 0, y: 0.1, width: 0.32, height: 0.88 },
        },
      ],
      1200,
      { focusEnabled: true, reducedMotion: false },
      { minScale: 1.05, maxScale: 2.0, hasRegion: false, hasRipple: false },
    ],
    [
      "reduced motion disables zoom while keeping subtle focus ring",
      [{ tMs: 1000, kind: "click" as const, region: { x: 0.2, y: 0.2, width: 0.1, height: 0.06 } }],
      1050,
      { focusEnabled: true, reducedMotion: true },
      { minScale: 1, maxScale: 1, hasRegion: true, hasRipple: true },
    ],
    [
      "browser click without explicit region pairs with immediate pixel diff and ripple",
      [
        { tMs: 1000, kind: "click" as const, label: "Save" },
        {
          tMs: 1120,
          kind: "diff" as const,
          region: { x: 0.12, y: 0.22, width: 0.14, height: 0.06 },
          changedRatio: 0.015,
        },
      ],
      1050,
      { focusEnabled: true, reducedMotion: false },
      { minScale: 1.35, maxScale: 1.9, hasRegion: true, hasRipple: true },
    ],
    [
      "full mode disables zoom and focus ring",
      [{ tMs: 1000, kind: "click" as const, region: { x: 0.2, y: 0.2, width: 0.1, height: 0.06 } }],
      1050,
      { focusEnabled: false, reducedMotion: false },
      { minScale: 1, maxScale: 1, hasRegion: false, hasRipple: false },
    ],
  ])("focus camera director: %s", (_name, cues: ReviewCue[], timeMs, opts, want) => {
    const shots = planCameraShots(cues, 5000);
    const ev = evaluateCameraAt(shots, cues, timeMs, opts);
    expect(ev.transform.scale).toBeGreaterThanOrEqual(want.minScale);
    expect(ev.transform.scale).toBeLessThanOrEqual(want.maxScale);
    expect(ev.transform.tx).toBeLessThanOrEqual(0);
    expect(ev.transform.tx).toBeGreaterThanOrEqual(1 - ev.transform.scale - 0.0001);
    expect(ev.transform.ty).toBeLessThanOrEqual(0);
    expect(ev.transform.ty).toBeGreaterThanOrEqual(1 - ev.transform.scale - 0.0001);
    expect(Boolean(ev.focusRegion)).toBe(want.hasRegion);
    expect(Boolean(ev.ripple)).toBe(want.hasRipple);
  });

  test("camera unproject math, speed cycle, and smart start playhead", () => {
    // Inverse mapping of a zoomed point returns exact full-frame coordinates.
    const tZoom = { scale: 1.8, tx: -0.4, ty: -0.25 };
    const full = { x: 0.5, y: 0.4 };
    const viewX = full.x * tZoom.scale + tZoom.tx;
    const viewY = full.y * tZoom.scale + tZoom.ty;
    const back = unprojectCameraPoint(viewX, viewY, tZoom);
    expect(back.x).toBeCloseTo(full.x, 5);
    expect(back.y).toBeCloseTo(full.y, 5);

    expect(nextPlaybackSpeed(1)).toBe(1.5);
    expect(nextPlaybackSpeed(1.5)).toBe(2);
    expect(nextPlaybackSpeed(2)).toBe(0.75);
    expect(nextPlaybackSpeed(0.75)).toBe(1);

    const scenarios = [
      {
        id: "s1",
        title: "Open",
        category: "normal" as const,
        startedMs: 2500,
        endedMs: 5000,
        status: "passed" as const,
      },
      {
        id: "s2",
        title: "Submit fails",
        category: "error" as const,
        startedMs: 5000,
        endedMs: 8000,
        status: "failed" as const,
      },
    ];
    expect(resolveInitialPlayheadSeconds(scenarios, true)).toBe(5);
    expect(resolveInitialPlayheadSeconds(scenarios.slice(0, 1), true)).toBe(2.5);
    expect(resolveInitialPlayheadSeconds(scenarios, false)).toBe(0);

    // Camera continuity: no sudden snap at shot endMs -> endMs + 1ms or across contiguous Click->Proof pan.
    const continuityCues: ReviewCue[] = [
      {
        tMs: 1000,
        kind: "click",
        region: { x: 0.08, y: 0.12, width: 0.1, height: 0.05 },
        label: "Save",
      },
      {
        tMs: 1200,
        kind: "diff",
        region: { x: 0.72, y: 0.74, width: 0.2, height: 0.1 },
        changedRatio: 0.04,
      },
    ];
    const continuityShots = planCameraShots(continuityCues, 5000);
    let prevScale = 1;
    for (let tMs = 0; tMs <= 4000; tMs += 10) {
      const { scale } = evaluateCameraAt(continuityShots, continuityCues, tMs, {
        focusEnabled: true,
        reducedMotion: false,
      }).transform;
      expect(Math.abs(scale - prevScale)).toBeLessThan(0.08);
      prevScale = scale;
    }
  });
});
